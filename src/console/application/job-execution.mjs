import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { createProxyPoolAllocator } from "../../proxy-pool.mjs";
import { resolveAuthorizationProxyPool } from "../../../shared/proxy-pool.mjs";
import {
  createRunOutputPath,
  publishRunOutput,
  removeRunOutput,
  seedRunOutput,
} from "../../job-output.mjs";
import {
  appendJobLog,
  beginAuthorizationAutomationAttempt,
  completeAuthorizationAutomationAttempt,
  failJobState,
  isActive,
  isTerminalStatus,
  sanitizeJob,
} from "../domain/job-policy.mjs";
import { touchJob } from "../domain/job-state.mjs";
import { fileExists, removePrivateFile } from "../infrastructure/files.mjs";
import { readSIWCCallbackOutput } from "../infrastructure/siwc-callback-output.mjs";
import { createProtocolObserver } from "./protocol-observer.mjs";
import { oauthWorkspaceState } from "../../oauth-workspaces.mjs";
import { normalizeAuthorizationProfile } from "../../../shared/authorization-profile.mjs";
import {
  normalizeSIWCCallbackSession,
} from "../../../shared/siwc-contract.mjs";

const MAX_PROXY_RISK_RETRIES = 10;
const MAX_PROXY_CONNECTION_FAILURES = 20;
const DEFAULT_PROXY_RETRY_BASE_MS = 1_000;
const DEFAULT_PROXY_RETRY_MAX_MS = 15_000;

export function createJobExecution({
  config = {},
  persistence,
  mail,
  sms,
  auxiliary,
  runner,
  withLock,
  enqueue,
  schedule,
  commands,
  onSuccess = async () => {},
  onFailure = async () => {},
  assertRunAllowed = async () => {},
  selectFingerprintProfile = null,
  getProxyPool = (job) => job.proxyUrl,
  isClosing = () => false,
  now = () => new Date().toISOString(),
} = {}) {
  requireMethod(persistence, "saveMetadata");
  requireMethod(mail, "baseline");
  requireMethod(mail, "stop");
  requireMethod(mail, "poll");
  requireMethod(sms, "release");
  requireMethod(sms, "stop");
  requireMethod(sms, "poll");
  requireMethod(sms, "complete");
  requireMethod(auxiliary, "loadTotp");
  requireMethod(auxiliary, "finishTotp");
  requireMethod(auxiliary, "finishPassword");
  requireMethod(auxiliary, "restoreTotp");
  requireMethod(auxiliary, "restorePassword");
  requireMethod(runner, "start");
  requireMethod(runner, "terminate");
  requireMethod(commands, "fallback");
  requireMethod(commands, "submitLocked");
  requireMethod(commands, "requestCancel");
  requireMethod(commands, "cancel");
  if (typeof withLock !== "function") throw new TypeError("job execution requires withLock");
  if (typeof enqueue !== "function") throw new TypeError("job execution requires enqueue");
  if (typeof schedule !== "function") throw new TypeError("job execution requires schedule");

  const protocolScript = String(config.protocolScript || "");
  const workspaceRoot = String(config.workspaceRoot || process.cwd());
  const retryBaseMs = positiveNumber(config.proxyRetryBaseMs, DEFAULT_PROXY_RETRY_BASE_MS);
  const retryMaxMs = positiveNumber(config.proxyRetryMaxMs, DEFAULT_PROXY_RETRY_MAX_MS);
  const closeGraceMs = positiveNumber(config.closeGraceMs, 3_000);
  const cleanupTimeoutMs = Math.min(60_000, positiveNumber(config.protocolCleanupTimeoutMs, 12_000));
  const closing = typeof isClosing === "function" ? isClosing : () => Boolean(isClosing);
  const pending = new Set();
  const backoffControllers = new Set();
  const runs = new Map();
  const proxyOwners = new Map();
  const excludedEnvironmentProfiles = new WeakMap();
  const proxyPool = createProxyPoolAllocator();
  let closed = false;
  let closePromise;

  function track(promise) {
    const tracked = Promise.resolve(promise);
    pending.add(tracked);
    void tracked.then(
      () => pending.delete(tracked),
      () => pending.delete(tracked),
    );
    return tracked;
  }

  async function waitPending() {
    while (pending.size) {
      await Promise.allSettled([...pending]);
    }
  }

  async function ensureEnvironment(job, queueRunId) {
    if (job.environmentAttemptId && job.environmentProfileId) {
      resolveAuthorizationProxyPool(job.environmentProxyTemplate);
      return;
    }
    if (typeof selectFingerprintProfile !== "function") {
      throw new TypeError("job execution requires selectFingerprintProfile");
    }
    const excludeProfile = excludedEnvironmentProfiles.get(job) || null;
    const profile = await selectFingerprintProfile({ excludeProfile });
    const normalizedProfile = String(profile || "").trim();
    if (!normalizedProfile) throw new Error("没有可用的浏览器指纹，无法创建授权环境");
    if (!currentQueueRun(job, queueRunId)) return;
    const proxyTemplate = proxyPool.select(resolveAuthorizationProxyPool(getProxyPool(job)));
    job.environmentAttemptId = crypto.randomUUID();
    job.environmentProfileId = normalizedProfile;
    job.environmentProxyTemplate = proxyTemplate;
    excludedEnvironmentProfiles.delete(job);
  }

  function clearEnvironment(job) {
    job.environmentAttemptId = null;
    job.environmentProfileId = null;
    job.environmentProxyTemplate = null;
  }

  function currentQueueRun(job, queueRunId) {
    return !closed
      && !closing()
      && !isTerminalStatus(job.status)
      && job.status !== "queued"
      && job.queueRunId === queueRunId;
  }

  function currentRun(job, runId, {
    queueRunId = undefined,
    operationId = undefined,
    allowClosing = false,
  } = {}) {
    return (allowClosing || (!closed && !closing()))
      && job.runId === runId
      && (queueRunId === undefined || job.queueRunId === queueRunId)
      && (operationId === undefined || job.operationId === operationId);
  }

  function createRun(job, child, mode, runId, queueRunId, operationId, outputPath) {
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    return {
      job,
      child,
      mode,
      runId,
      queueRunId,
      operationId,
      outputPath,
      exited: false,
      exitPromise,
      resolveExit,
      cleanupPromise: null,
      cleanupError: null,
      cleanupResult: null,
      terminationPromiseBySignal: new Map(),
      terminationIntent: null,
      stderrTail: "",
    };
  }

  function prepare(job, mode, queueRunId) {
    return track(prepareInternal(job, mode, queueRunId));
  }

  async function prepareInternal(job, mode, queueRunId) {
    try {
      assertSupportedAuthorizationProfile(job);
      if (isSIWCJob(job) && mode !== "full") {
        throw Object.assign(new Error("SIWC 仅支持完整 callback 授权"), {
          code: "siwc_mode_unsupported",
          retryable: false,
        });
      }
      await assertRunAllowed(job, mode);
      const hasMailbox = typeof mail.hasMailbox === "function"
        ? mail.hasMailbox(job)
        : Boolean(job.mailApiUrl || job.mailIntegration?.config?.url);
      if (["full", "totp_setup", "password_add"].includes(mode) && hasMailbox) {
        // baseline 在协议子进程启动前执行；先让任务状态和日志落库，
        // 避免收件箱接口慢时页面长时间停留在“启动中”而没有任何进展。
        job.mailStatus = "baseline";
        job.mailApiError = null;
        job.prompt = "正在检查收件箱旧验证码";
        touchJob(job);
        appendJobLog(job, "[mail] 开始检查收件箱并记录旧验证码，完成后启动授权协议。\n");
        const baseline = mail.baseline(job);
        try {
          await persistence.saveMetadata(job);
        } finally {
          // 即使首次状态落库失败，也要等待收件箱请求结束，避免后台
          // 基线请求在任务失败后继续改写同一条任务记录。
          await baseline;
        }
        if (currentQueueRun(job, queueRunId)) {
          job.prompt = "正在建立登录会话";
          touchJob(job);
          await persistence.saveMetadata(job);
        }
      }
      if (
        !isActive(job.status)
        || job.status === "queued"
        || job.queueRunId !== queueRunId
        || closing()
        || closed
      ) return;
      await launch(job, mode, queueRunId);
    } catch (error) {
      if (!currentQueueRun(job, queueRunId)) return;
      const message = `准备${mode === "totp_setup" ? " 2FA 设置" : mode === "password_add" ? "添加密码" : "登录任务"}失败：${error.message}`;
      try {
        if (mode === "totp_setup") auxiliary.restoreTotp(job, message);
        else if (mode === "password_add") auxiliary.restorePassword(job, message);
        else await fail(job, message, { queueRunId });
      } finally {
        // 失败已释放槽位，不能再以“任务仍活跃”作为推进队列的条件。
        if (!closed && !closing()) schedule();
      }
    }
  }

  async function launch(job, mode, queueRunId) {
    if (!protocolScript) throw new Error("protocol script path is required");
    if (!currentQueueRun(job, queueRunId)) return;
    await assertRunAllowed(job, mode);
    if (!currentQueueRun(job, queueRunId)) return;
    if (mode === "full" && !isSIWCJob(job) && !job.authAutomationAttempt) {
      beginAuthorizationAutomationAttempt(job, "login");
    }
    if (usesFingerprintEnvironment(job, mode)) await ensureEnvironment(job, queueRunId);
    if (!currentQueueRun(job, queueRunId)) return;
    const runId = crypto.randomUUID();
    job.runId = runId;
    job.runMode = mode;
    const runOutputPath = createRunOutputPath(job.outputPath, runId);
    job.runOutputPath = runOutputPath;
    job.runOutputSaved = false;
    job.runOutputSeedHash = null;
    await removeRunOutput(runOutputPath);
    if (!currentRun(job, runId, { queueRunId })) return;
    if (mode === "full" && job.resultSaved && await fileExists(job.outputPath)) {
      if (!currentRun(job, runId, { queueRunId })) return;
      const seedHash = await seedRunOutput({
        outputPath: job.outputPath,
        tempPath: runOutputPath,
        isCurrent: () => currentRun(job, runId, { queueRunId }),
      });
      if (!currentRun(job, runId, { queueRunId })) return;
      job.runOutputSeedHash = seedHash;
    }
    if (!currentRun(job, runId, { queueRunId })) return;
    job.mailOtpRequestedAt = null;
    job.emailOtpRejected = false;
    // 先持久化执行身份；崩溃恢复只认已登记运行的不可变结果，不扫描未知文件。
    await persistence.saveMetadata(job);
    if (!currentRun(job, runId, { queueRunId })) return;

    const args = buildArguments(job, mode);
    const child = runner.start(args[0], args.slice(1), {
      cwd: workspaceRoot,
      env: {
        ...protocolEnvironment(process.env),
        CHATGPT_LOGIN_PASSWORD: job.password || "",
        CHATGPT_TOTP_SECRET: job.totpSecret || "",
        CHATGPT_NEW_PASSWORD: mode === "password_add" ? job.pendingNewPassword || "" : "",
        CHATGPT_PROXY_URL: job.environmentProxyTemplate || "",
        SUB_CONVERT_OPERATION_ID: job.operationId,
        SUB_CONVERT_JOB_SCOPE: job.scope,
        SUB_CONVERT_OAUTH_PROFILE: normalizeAuthorizationProfile(job.authorizationProfile),
        SUB_CONVERT_RESULT_MODE: isSIWCJob(job) ? "callback" : "token",
        SUB_CONVERT_SIWC_SESSION: isSIWCJob(job) ? JSON.stringify(getSIWCSession(job)) : "",
        TOSUB2_TLS_PROFILE: job.environmentProfileId || "",
        SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID: job.environmentAttemptId || "",
        SUB_CONVERT_ENVIRONMENT_PROFILE_ID: job.environmentProfileId || "",
      },
    });
    job.child = child;
    const run = createRun(
      job,
      child,
      mode,
      runId,
      queueRunId,
      job.operationId,
      job.runOutputPath,
    );
    runs.set(runId, run);
    observeChild(job, run);
  }

  function observeChild(job, run) {
    const { child, mode, runId } = run;
    const observer = createProtocolObserver({
      persistence,
      mail,
      sms,
      auxiliary,
      onProxyRisk: (currentJob, options) => {
        const context = {
          runId: currentJob.runId,
          queueRunId: currentJob.queueRunId,
          operationId: currentJob.operationId,
        };
        return track(restartAfterProxyRisk(currentJob, options, context).catch((error) => {
          if (currentRun(currentJob, context.runId, context)) {
            return fail(currentJob, `代理重试失败：${error.message}`, context);
          }
          return undefined;
        }));
      },
      onRefreshInvalid: (currentJob) => {
        const context = {
          runId: currentJob.runId,
          queueRunId: currentJob.queueRunId,
          operationId: currentJob.operationId,
        };
        return track(Promise.resolve()
          .then(() => withLock(currentJob.email, () => {
            if (!currentRun(currentJob, context.runId, context)) return;
            return commands.fallback(currentJob);
          }))
          .catch((error) => {
            if (currentRun(currentJob, context.runId, context)) {
              return fail(currentJob, `刷新令牌回退失败：${error.message}`, context);
            }
            return undefined;
          }));
      },
      onSubmit: (currentJob, body, options) => track(Promise.resolve()
        .then(() => withLock(
          currentJob.email,
          () => commands.submitLocked(currentJob, body, options),
        ))),
      onTerminate: (currentJob) => terminateObservedRun(currentJob),
    });
    child.stdout?.on("data", (chunk) => {
      if (job.runId === runId) observer.consume(job, chunk.toString("utf8"), "stdout");
    });
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      run.stderrTail = `${run.stderrTail}${text}`.slice(-4_000);
      if (job.runId === runId) {
        observer.consume(job, sanitizeDiagnosticText(job, text, Math.max(4_000, text.length)), "stderr");
      }
    });
    child.on("error", (error) => {
      track(Promise.resolve()
        .then(() => withLock(job.email, async () => {
          if (!currentRun(job, runId, {
            queueRunId: run.queueRunId,
            operationId: run.operationId,
            allowClosing: true,
          })) return;
          if (closed || closing()) return;
          try {
            if (mode === "totp_setup") auxiliary.restoreTotp(job, `无法启动 2FA 设置进程：${error.message}`);
            else if (mode === "password_add") auxiliary.restorePassword(job, `无法启动添加密码进程：${error.message}`);
            else await fail(job, `无法启动登录进程：${error.message}`, { runId });
          } finally {
            if (!closed && !closing()) schedule();
          }
        }))
        .catch(() => {}));
    });
    child.on("close", (code, signal) => {
      run.exited = true;
      run.resolveExit({ code, signal });
      if (job.runId === runId) observer.flush(job);
      track((async () => {
        try {
          run.cleanupResult = await waitForRunCleanup(run);
        } catch (error) {
          run.cleanupError = error;
        }
        return withLock(job.email, () => finishChild(job, {
          run,
          code,
          signal,
          mode,
          runId,
          queueRunId: run.queueRunId,
          operationId: run.operationId,
          outputPath: run.outputPath,
          cleanupError: run.cleanupError,
          cleanupResult: run.cleanupResult,
          terminationIntent: run.terminationIntent,
          stderrTail: run.stderrTail,
        }));
      })()
        .catch((error) => finishChildError(job, mode, runId, error, {
          queueRunId: run.queueRunId,
          operationId: run.operationId,
          outputPath: run.outputPath,
        }))
        .finally(async () => {
          // SIWC 元数据保存失败时，候选文件必须跨进程保留，供重启恢复。
          // 取消或新操作改写代次后，迟到退出仍清理旧文件。
          const preserveSIWCCandidate = run.preserveSIWCCandidate === true
            && job.authorizationProfile === "siwc"
            && job.status === "finalizing"
            && job.runOutputSaved === true
            && job.runId === run.runId
            && job.queueRunId === run.queueRunId
            && job.operationId === run.operationId
            && job.runOutputPath === run.outputPath
            && job.siwcCallbackOperationId === run.operationId
            && job.siwcStatus === "callback_ready";
          if (!preserveSIWCCandidate) await removeRunOutput(run.outputPath).catch(() => {});
          runs.delete(runId);
        }));
    });
  }

  async function finishChild(job, {
    run = null,
    code,
    signal,
    mode,
    runId,
    queueRunId,
    operationId,
    outputPath,
    cleanupError = null,
    cleanupResult = null,
    terminationIntent = null,
    stderrTail = "",
  }) {
    const drainSIWCCallback = isDrainingSIWCCallback(job, run, {
      mode, runId, queueRunId, operationId,
    });
    if ((!drainSIWCCallback && (closed || closing()))
      || !currentRun(job, runId, { queueRunId, operationId, allowClosing: drainSIWCCallback })) {
      if (outputPath) {
        await removeRunOutput(outputPath).catch(() => {});
      }
      return;
    }
    // 风控重建已经接管本轮收尾；旧进程 close 只负责释放 run，
    // 不能抢先把任务写成普通退出失败。
    if (job.proxyRiskRestarting) return;
    if (cleanupResult?.cleanupVerified === false) {
      appendJobLog(job, "[process-cleanup] cleanupVerified=false descendantsVerified=false；根进程已退出，后代清理状态未验证。\n");
    }
    if (cleanupError) {
      const cleanupMessage = sanitizeDiagnosticText(
        job,
        cleanupError.message || cleanupError,
        1_000,
      );
      appendProcessExitDiagnostic(job, {
        code,
        signal,
        mode,
        stage: job.status,
        terminationIntent,
        stderrTail,
        cleanupError,
      });
      await fail(job, `协议进程树清理失败：${cleanupMessage}`, {
        runId,
        queueRunId,
        operationId,
      });
      return;
    }
    if (isAbnormalProcessExit(signal)) {
      appendProcessExitDiagnostic(job, {
        code,
        signal,
        mode,
        stage: job.status,
        terminationIntent,
        stderrTail,
      });
    }
    mail.stop(job);
    job.child = null;
    // 密码和 2FA 可能已经在上游生效，收尾只保存恢复材料，不再发起新的上游操作。
    if (mode === "totp_setup") {
      await auxiliary.finishTotp(job, code, signal);
      if (isTerminalStatus(job.status) && job.status !== "resume_available"
        && (job.environmentAttemptId || job.environmentProfileId)) {
        clearEnvironment(job);
        await persistence.saveMetadata(job);
      }
      schedule();
      return;
    }
    if (mode === "password_add") {
      await auxiliary.finishPassword(job, code, signal);
      if (isTerminalStatus(job.status) && job.status !== "resume_available"
        && (job.environmentAttemptId || job.environmentProfileId)) {
        clearEnvironment(job);
        await persistence.saveMetadata(job);
      }
      schedule();
      return;
    }
    // SIWC 只把 loopback callback 交给授权服务；不能走通用 sub2api
    // 输出发布器，也不能调用 onSuccess，否则会把 callback 当成 Codex
    // 导入文件上传。callback 会在加密任务快照中短暂保存，供上游换票。
    if (isSIWCJob(job)) {
      if (job.verificationFailure || ["canceled", "reauth_required"].includes(job.status)) {
        if (outputPath) await removeRunOutput(outputPath).catch(() => {});
        clearEnvironment(job);
        await persistence.saveMetadata(job);
        schedule();
        return;
      }
      const finishResult = await finishSIWCCallback(job, {
        run,
        code,
        signal,
        runId,
        queueRunId,
        operationId,
      });
      if (finishResult?.preserveSIWCCandidate && run) run.preserveSIWCCandidate = true;
      return;
    }
    // 验证中止标记优先于退出码，避免迟到的成功退出发布未确认的结果。
    if (job.verificationFailure || ["canceled", "reauth_required"].includes(job.status)) {
      clearEnvironment(job);
      await persistence.saveMetadata(job);
      await onFailure(job);
      schedule();
      return;
    }

    let published = null;
    let completionError = null;
    if (code === 0 && job.runOutputPath) {
      try {
        await assertRunAllowed(job, mode);
        if (!currentRun(job, runId, { queueRunId, operationId })) return;
        published = await publishRunOutput({
          tempPath: job.runOutputPath,
          outputPath: job.outputPath,
          runId,
          expectedEmail: job.email,
          expectedAccountId: job.requestedWorkspaceId || "",
          authorizationMode: job.authorizationMode || "oauth",
          seedHash: job.runOutputSeedHash,
          isCurrent: () => currentRun(job, runId, { queueRunId, operationId }),
        });
      } catch (error) {
        job.runOutputSaved = false;
        completionError = `授权结果校验失败：${error.message}`;
        job.lastError = completionError;
      }
    }
    if (closed || closing() || !currentRun(job, runId, { queueRunId, operationId })) {
      if (published) await removeRunOutput(published.outputPath).catch(() => {});
      return;
    }
    if (code === 0 && published) {
      // 完成快照先入库，运行对象继续持有旧结果与运行身份，直到提交确认。
      const completed = {
        ...job, outputPath: published.outputPath, runOutputSaved: true,
        resultSaved: true, resultOperationId: operationId, loginCheckpointAvailable: false,
        resultAuthorizationMode: job.authorizationMode || "oauth",
        resultOutputPath: null,
        status: "completed", prompt: job.authorizationMode === "web"
          ? "Web 会话授权完成，可以下载完整 Session" : "授权完成，可以下载导入文件",
        completedAt: now(), runMode: null, runId: null,
        environmentAttemptId: null, environmentProfileId: null, environmentProxyTemplate: null,
        ...oauthWorkspaceState(published.account, published.credentials),
      };
      if (mode === "full") completeAuthorizationAutomationAttempt(completed);
      touchJob(completed, now());
      let saveError = null;
      try {
        await persistence.saveMetadata(completed);
      } catch (error) {
        saveError = error;
      }
      if (!currentRun(job, runId, { queueRunId, operationId })) {
        // 无论提交成功还是报错，取消都先写回旧权威引用，再清理未接纳的版本。
        // 写回失败时保留文件，避免数据库已提交的引用悬空。
        await persistence.saveMetadata(job);
        await removeRunOutput(published.outputPath);
        return;
      }
      if (saveError) {
        // 客户端报错不等于服务端未提交。保留候选，重启按已登记 run 恢复。
        job.status = "finalizing";
        job.runOutputSaved = true;
        job.prompt = "授权结果保存未确认，结果已保留，请重启服务恢复";
        job.lastError = `授权结果保存失败：${saveError.message}`;
        touchJob(job, now());
        return;
      }
      // 提交确认与接纳结果之间不再 await，取消只会看到旧结果或完整的新结果。
      Object.assign(job, completed);
      const currentCompletion = () => !closed && !closing() && !job.deleted
        && job.queueRunId === queueRunId && job.operationId === operationId
        && job.status === "completed" && job.runId === null;
      if (!currentCompletion()) return;
      try {
        await assertRunAllowed(job, mode);
      } catch {
        if (currentCompletion()) {
          await commands.cancel(job, commands.requestCancel(job));
          schedule();
        }
        return;
      }
      if (!currentCompletion()) return;
      await onSuccess(job);
      schedule();
      return;
    }

    if (job.runOutputPath) await removeRunOutput(job.runOutputPath).catch(() => {});
    if (closed || closing() || !currentRun(job, runId, { queueRunId, operationId })) return;
    const failureMessage = completionError || job.lastError || "";
    const explicitFingerprintFailure = usesFingerprintEnvironment(job, mode)
      && isExplicitFingerprintFailure(failureMessage);
    if (explicitFingerprintFailure) {
      job.loginCheckpointAvailable = false;
      if (mode === "full") {
        await removePrivateFile(job.checkpointPath);
      }
    }
    let failureNotified = false;
    if (job.status !== "failed") {
      if (!explicitFingerprintFailure && await fileExists(job.checkpointPath)) {
        if (closed || closing() || !currentRun(job, runId, { queueRunId, operationId })) return;
        job.status = "resume_available";
        job.prompt = signal ? `登录进程被 ${signal} 终止，可继续授权` : "登录流程中断，可继续授权";
        job.lastError = "ChatGPT 登录状态已保留，点击继续流程即可恢复授权";
        job.loginCheckpointAvailable = true;
        touchJob(job, now());
        await persistence.saveMetadata(job);
      } else {
        await fail(
          job,
          completionError
            || (signal ? `登录进程被 ${signal} 终止` : `登录进程退出，代码 ${code ?? "未知"}`),
          { runId, queueRunId, operationId },
        );
        failureNotified = true;
      }
    }
    if (!failureNotified) {
      if (job.status !== "resume_available") {
        clearEnvironment(job);
        await persistence.saveMetadata(job);
      }
      await onFailure(job);
    }
    schedule();
  }

  async function finishSIWCCallback(job, {
    run = null,
    code,
    signal,
    runId,
    queueRunId,
    operationId,
  }) {
    let callback = null;
    let completionError = null;
    const callbackPath = job.runOutputPath;
    if (code === 0 && callbackPath) {
      try {
        callback = await readSIWCCallbackOutput(callbackPath, getSIWCSession(job));
      } catch (error) {
        // 不把 callback_url 或原始 JSON 写进普通任务日志；错误码足以供
        // 管理端识别并决定是否重新发起授权。
        completionError = `SIWC 回调校验失败：${safeSIWCErrorCode(error)}`;
        await removeRunOutput(callbackPath).catch(() => {});
      }
    } else {
      completionError = signal
        ? `SIWC 授权进程被 ${signal} 终止`
        : `SIWC 授权进程退出，代码 ${code ?? "未知"}`;
    }
    const drainSIWCCallback = isDrainingSIWCCallback(job, run, {
      mode: "full", runId, queueRunId, operationId,
    });
    if ((!drainSIWCCallback && (closed || closing()))
      || !currentRun(job, runId, { queueRunId, operationId, allowClosing: drainSIWCCallback })) return;
    if (!callback) {
      await fail(job, completionError, { runId, queueRunId, operationId });
      schedule();
      return;
    }
    if (callbackPath !== createRunOutputPath(job.outputPath, runId)) {
      await removeRunOutput(callbackPath).catch(() => {});
      await fail(job, "SIWC 回调候选不属于当前运行", { runId, queueRunId, operationId });
      schedule();
      return;
    }

    const completed = {
      ...job,
      // 该字段由 persistence 加密写入 payload，publicJob 不得暴露。
      siwcCallbackResult: callback,
      siwcCallbackOperationId: operationId,
      siwcCallbackReadyAt: now(),
      siwcStatus: "callback_ready",
      resultMode: "callback",
      outputPath: job.outputPath,
      runOutputPath: null,
      runOutputSaved: false,
      runOutputSeedHash: null,
      resultSaved: false,
      resultOperationId: null,
      resultAuthorizationMode: null,
      resultOutputPath: null,
      loginCheckpointAvailable: false,
      status: "completed",
      prompt: "SIWC 回调已就绪，正在由授权服务兑换并验证",
      completedAt: now(),
      runMode: null,
      runId: null,
      environmentAttemptId: null,
      environmentProfileId: null,
      environmentProxyTemplate: null,
    };
    touchJob(completed, now());
    let saveError = null;
    try {
      await persistence.saveMetadata(completed);
    } catch (error) {
      saveError = error;
    }
    if (!currentRun(job, runId, {
      queueRunId, operationId, allowClosing: drainSIWCCallback,
    })) {
      // 取消/新操作是权威状态；即使完成写入已提交，也不得留下可复活的旧回调。
      await persistence.saveMetadata(job);
      await removeRunOutput(callbackPath).catch(() => {});
      return;
    }
    if (saveError) {
      job.status = "finalizing";
      // 保存结果不明时保留已登记的 0600 候选文件，重启只恢复此 run，
      // 不能先删文件再宣称可以恢复。
      job.runOutputPath = callbackPath;
      job.runOutputSaved = true;
      job.siwcCallbackResult = callback;
      job.siwcCallbackOperationId = operationId;
      job.siwcStatus = "callback_ready";
      job.prompt = "SIWC 回调已取得，但结果保存未确认，请重启服务恢复";
      job.lastError = `SIWC 回调保存失败：${safeSIWCErrorCode(saveError)}`;
      touchJob(job, now());
      return { preserveSIWCCandidate: true };
    }
    Object.assign(job, completed);
    await removeRunOutput(callbackPath).catch(() => {});
    // SIWC 的 callback_ready 不是最终 completed：不发布文件、不上传
    // Codex、也不触发 onSuccess；上游兑换/验证完成后才建立最终 grant。
    schedule();
  }

  async function finishChildError(job, mode, runId, error, {
    queueRunId,
    operationId,
    outputPath,
  } = {}) {
    const current = !closed
      && !closing()
      && (
        currentRun(job, runId, { queueRunId, operationId })
        || (
          ["totp_setup", "password_add"].includes(mode)
          && job.runId === null
          && job.queueRunId === queueRunId
          && job.operationId === operationId
        )
      );
    if (!current) {
      if (outputPath) {
        await removeRunOutput(outputPath).catch(() => {});
      }
      return;
    }
    const message = `收尾处理失败：${error.message}`;
    if (["totp_setup", "password_add"].includes(mode)) {
      // 上游可能已提交变更；存储失败不是准备失败，不能清除恢复文件和待保存密码。
      job.status = "finalizing";
      job.runMode = mode;
      job.prompt = "账号设置结果保存失败，恢复材料已保留，请重启服务恢复";
      job.lastError = message;
      job[mode === "totp_setup" ? "totpSetupError" : "passwordAddError"] = message;
      touchJob(job, now());
    } else await fail(job, message, { runId });
    if (!closed && !closing()) schedule();
  }

  async function restartAfterProxyRisk(job, options = {}, source = {}) {
    if (
      job.proxyRiskRestarting
      || isTerminalStatus(job.status)
      || closing()
      || closed
      || !currentRun(job, source.runId, source)
    ) return;
    const owner = crypto.randomUUID();
    proxyOwners.set(job, owner);
    const previousProfile = job.environmentProfileId;
    job.proxyRiskRestarting = true;
    const mode = job.runMode || job.queuedMode || "full";
    const sourceCurrent = () => currentRun(job, source.runId, source);
    const restartCurrent = (restartRunId) => currentRun(job, restartRunId, {
      queueRunId: null,
      operationId: source.operationId,
    }) && proxyOwners.get(job) === owner;
    try {
      // 先离开旧交互态，再等待进程退出，避免外部轮询返回已失效的 challenge。
      job.status = "starting";
      job.prompt = "正在重新准备授权任务";
      touchJob(job, now());
      if (!options.connectionFailure
        && !proxyPool.canRotate(getProxyPool(job), job.environmentProxyTemplate)) {
        await finishProxyRiskRetries(
          job,
          "当前只有一条固定代理，且未配置 {sid} 会话模板；请调整代理池后重试",
          source,
          owner,
        );
        return;
      }
      if (!sourceCurrent()) return;
      if (!options.connectionFailure && previousProfile) {
        excludedEnvironmentProfiles.set(job, previousProfile);
      }
      if (!options.connectionFailure) {
        if ((job.proxyRiskRetryCount || 0) >= MAX_PROXY_RISK_RETRIES) {
          await finishProxyRiskRetries(
            job,
            `授权环境已自动重建 ${MAX_PROXY_RISK_RETRIES} 次，仍然触发安全校验`,
            source,
            owner,
          );
          return;
        }
        job.proxyRiskRetryCount = (job.proxyRiskRetryCount || 0) + 1;
        if (usesFingerprintEnvironment(job, mode)) clearEnvironment(job);
      }
      if (options.connectionFailure) {
        job.proxyConnectionFailureCount = (job.proxyConnectionFailureCount || 0) + 1;
        if (!sourceCurrent()) return;
        if (job.proxyConnectionFailureCount >= MAX_PROXY_CONNECTION_FAILURES) {
          await finishProxyRiskRetries(
            job,
            `代理连接连续失败 ${MAX_PROXY_CONNECTION_FAILURES} 次，已停止自动重试`,
            source,
            owner,
          );
          return;
        }
      }
      mail.stop(job);
      sms.stop(job);
      sms.release(job, "idle");
      job.queueRunId = null;
      job.runId = crypto.randomUUID();
      const restartRunId = job.runId;
      await stopForTransition(job, restartRunId, { queueRunId: null, operationId: source.operationId });
      job.child = null;
      if (mode === "full" && !options.connectionFailure) {
        await removePrivateFile(job.checkpointPath);
        job.loginCheckpointAvailable = false;
      }
      if (!restartCurrent(restartRunId)) return;
      job.parserTail = "";
      job.lastError = null;
      job.currentPhone = null;
      job.phoneError = null;
      job.verificationFailure = null;
      job.securityCheckRequired = false;
      job.restartRequired = false;
      appendJobLog(job, options.connectionFailure
        ? `[proxy] 代理连接失败，保留原环境；环境重建 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}；连接失败 ${job.proxyConnectionFailureCount}/${MAX_PROXY_CONNECTION_FAILURES}。\n`
        : `[proxy] 登录阶段触发安全校验，正在建立第 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个新环境并重新分配代理。\n`);

      if (options.connectionFailure) {
        const retryDelay = Math.min(
          retryMaxMs,
          retryBaseMs * (2 ** Math.min(job.proxyConnectionFailureCount - 1, 4)),
        );
        job.status = "starting";
        job.prompt = `代理连接失败，${Math.ceil(retryDelay / 1_000)} 秒后使用原代理和 SID 重试`;
        touchJob(job, now());
        await persistence.saveMetadata(job);
        if (!restartCurrent(restartRunId) || closed || closing()) return;
        const controller = new AbortController();
        backoffControllers.add(controller);
        try {
          await delay(retryDelay, undefined, { signal: controller.signal });
        } catch (error) {
          if (error?.name !== "AbortError") throw error;
          return;
        } finally {
          backoffControllers.delete(controller);
        }
        if (!restartCurrent(restartRunId) || closed || closing() || isTerminalStatus(job.status)) return;
      }
      if (!restartCurrent(restartRunId)) return;
      enqueue(
        job,
        mode,
        options.connectionFailure
          ? `代理连接失败，正在使用原环境重试；环境重建次数 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}`
          : `代理触发安全校验，正在重建环境（${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}）`,
      );
    } finally {
      if (proxyOwners.get(job) === owner) {
        proxyOwners.delete(job);
        job.proxyRiskRestarting = false;
      }
    }
  }

  async function finishProxyRiskRetries(job, message, source, owner) {
    if (proxyOwners.get(job) !== owner || !currentRun(job, source.runId, source)) return;
    const mode = job.runMode || job.queuedMode;
    const terminationRunId = crypto.randomUUID();
    job.runId = terminationRunId;
    job.queueRunId = null;
    mail.stop(job);
    sms.stop(job);
    sms.release(job, "idle");
    const termination = { queueRunId: null, operationId: source.operationId };
    await stopForTransition(job, terminationRunId, termination);
    if (proxyOwners.get(job) !== owner || !currentRun(job, terminationRunId, termination)) return;
    job.proxyRiskRestarting = false;
    proxyOwners.delete(job);
    job.child = null;
    if (mode === "totp_setup") {
      auxiliary.restoreTotp(job, message);
      return;
    }
    if (mode === "password_add") {
      auxiliary.restorePassword(job, message);
      schedule();
      return;
    }
    if (job.runOutputSaved) {
      job.status = "completed";
      job.prompt = "原授权文件仍然可用，自动更换代理未能完成本次操作";
      job.lastError = message;
      job.runMode = null;
      job.runId = null;
      job.child = null;
      clearEnvironment(job);
      touchJob(job, now());
      void persistence.saveMetadata(job).catch(() => {});
      schedule();
      return;
    }
    await fail(job, message, { runId: terminationRunId, ...termination });
    schedule();
  }

  async function fail(job, message, guard = {}) {
    if (closed || closing() || isTerminalStatus(job.status)) return false;
    if (
      guard.runId !== undefined
      && !currentRun(job, guard.runId, {
        queueRunId: guard.queueRunId,
        operationId: guard.operationId,
      })
    ) return false;
    if (!failJobState(job, message)) return false;
    clearEnvironment(job);
    job.runMode = null;
    job.runId = null;
    touchJob(job, now());
    await persistence.saveMetadata(job);
    await onFailure(job);
    return true;
  }

  async function stopForTransition(job, runId, context) {
    try {
      await stop(job, { reason: "run_transition" });
    } catch (error) {
      if (currentRun(job, runId, context)) {
        await fail(job, `协议进程终止失败：${error.message}`, { runId, ...context });
      }
      throw error;
    }
  }

  function terminateObservedRun(job) {
    const runId = job.runId;
    return track(stop(job, { reason: "protocol_observer_interrupt" }).catch(async (error) => {
      if (job.runId !== runId) return;
      const message = `协议进程终止失败：${error.message}`;
      appendJobLog(job, `[process] ${message}\n`);
      job.lastError = job.lastError ? `${job.lastError}；${message}` : message;
      touchJob(job, now());
      await persistence.saveMetadata(job).catch(() => {});
    }));
  }

  function terminateRun(run, signal, reason) {
    if (run.terminationPromiseBySignal.has(signal)) {
      return run.terminationPromiseBySignal.get(signal);
    }
    if (!run.terminationIntent) {
      run.terminationIntent = {
        signal,
        reason: String(reason || "unspecified"),
        requestedAt: now(),
      };
    } else {
      run.terminationIntent.lastSignal = signal;
      run.terminationIntent.lastReason = String(reason || "unspecified");
      run.terminationIntent.lastRequestedAt = now();
    }
    const operation = Promise.resolve()
      .then(() => withCleanupDeadline(
        runner.terminate(run.child, signal), cleanupTimeoutMs, "ERR_PROTOCOL_TERMINATE_TIMEOUT",
      ));
    run.terminationPromiseBySignal.set(signal, operation);
    return operation;
  }

  async function terminateRuns(runList, signal, reason) {
    const errors = [];
    await Promise.all(runList.filter((run) => !run.exited).map(async (run) => {
      try {
        await terminateRun(run, signal, reason);
      } catch (error) {
        errors.push(error);
      }
    }));
    return errors;
  }

  function waitForRunCleanup(run) {
    if (run.cleanupPromise) return run.cleanupPromise;
    if (typeof runner.waitForCleanup !== "function") {
      run.cleanupPromise = Promise.resolve();
      return run.cleanupPromise;
    }
    try {
      run.cleanupPromise = withCleanupDeadline(
        runner.waitForCleanup(run.child), cleanupTimeoutMs, "ERR_PROTOCOL_CLEANUP_TIMEOUT",
      );
    } catch (error) {
      run.cleanupPromise = Promise.reject(error);
    }
    return run.cleanupPromise;
  }

  async function waitForRunExit(runList, timeoutMs, terminationErrors = []) {
    if (!runList.length) return;
    const controller = new AbortController();
    const timeout = delay(timeoutMs, undefined, { signal: controller.signal })
      .then(() => false, () => false);
    try {
      await Promise.race([
        Promise.all(runList.map((run) => run.exitPromise)).then(() => true),
        timeout,
      ]);
    } finally {
      controller.abort();
    }
    const remaining = runList.filter((run) => !run.exited);
    const forceErrors = await terminateRuns(remaining, "SIGKILL", "forced_stop");
    if (remaining.length) {
      const killController = new AbortController();
      const killTimeout = delay(250, undefined, { signal: killController.signal })
        .then(() => false, () => false);
      try {
        await Promise.race([
          Promise.all(remaining.map((run) => run.exitPromise)).then(() => true),
          killTimeout,
        ]);
      } finally {
        killController.abort();
      }
    }
    if (remaining.some((run) => !run.exited)) {
      throw Object.assign(new Error("协议进程在终止后未确认退出"), {
        code: "ERR_PROTOCOL_STOP_TIMEOUT",
        cause: forceErrors[0] || terminationErrors[0],
      });
    }
    const cleanupErrors = [];
    await Promise.all(runList.map(async (run) => {
      try {
        await waitForRunCleanup(run);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }));
    const firstError = terminationErrors[0] || cleanupErrors[0] || forceErrors[0];
    if (firstError) {
      throw Object.assign(
        new Error(`协议进程终止或清理失败：${firstError.message}`),
        { code: firstError.code || "ERR_PROTOCOL_CLEANUP_FAILED", cause: firstError },
      );
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      for (const controller of backoffControllers) controller.abort();
      const activeRuns = [...runs.values()];
      for (const { job } of activeRuns.filter((run) => !run.exited)) {
        mail.stop(job);
        sms.stop(job);
      }
      const terminationErrors = await terminateRuns(activeRuns, "SIGTERM", "execution_close");
      try { await waitForRunExit(activeRuns, closeGraceMs, terminationErrors); }
      finally { await waitPending(); }
    })();
    return closePromise;
  }

  async function stop(job, { reason = "manual_stop" } = {}) {
    const activeRuns = [...runs.values()]
      .filter((run) => run.job === job);
    const terminationErrors = await terminateRuns(activeRuns, "SIGTERM", reason);
    await waitForRunExit(activeRuns, closeGraceMs, terminationErrors);
  }

  async function discardRunOutput(job) {
    if (job?.runOutputPath) await removeRunOutput(job.runOutputPath).catch(() => {});
  }

  function buildArguments(job, mode) {
    if (mode === "full" && isSIWCJob(job)) {
      // SIWC 子进程只负责账密/2FA 交互和截获 loopback callback；不传
      // checkpoint，不换票，不生成可下载的 sub2api 凭据文件。
      return [
        protocolScript,
        "--email",
        job.email,
        "--oauth-profile",
        "siwc",
        "--result-mode",
        "callback",
        "--output-mode",
        "sub2api",
        "--sub2api-out",
        job.runOutputPath,
        "--verbose",
      ];
    }
    if (mode === "refresh") {
      return [
        protocolScript,
        "--refresh-sub2api",
        job.outputPath,
        "--sub2api-out",
        job.runOutputPath,
        "--verbose",
      ];
    }
    if (mode === "totp_setup") {
      return [
        protocolScript,
        "--email",
        job.email,
        "--setup-totp",
        "--totp-result",
        job.totpResultPath,
        ...(job.totpSetupResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
        "--verbose",
      ];
    }
    if (mode === "password_add") {
      return [
        protocolScript,
        "--email",
        job.email,
        "--add-password",
        "--password-add-result",
        job.passwordAddResultPath,
        ...(job.passwordAddResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
        "--verbose",
      ];
    }
    return [
      protocolScript,
      "--email",
      job.email,
      ...(job.authorizationMode === "web" ? ["--authorization-mode", "web"] : []),
      "--output-mode",
      "sub2api",
      "--sub2api-out",
      job.runOutputPath,
      "--checkpoint",
      job.checkpointPath,
      "--resume-checkpoint",
      job.checkpointPath,
      ...(job.requestedWorkspaceId ? ["--workspace-id", job.requestedWorkspaceId] : []),
      "--verbose",
    ];
  }

  return Object.freeze({
    prepare, stop, discardRunOutput, close,
    hasRun: (job) => [...runs.values()].some((run) => run.job === job),
  });
}

function isSIWCJob(job) {
  return normalizeAuthorizationProfile(job?.authorizationProfile) === "siwc";
}

function isDrainingSIWCCallback(job, run, {
  mode, runId, queueRunId, operationId,
} = {}) {
  return run?.exited === true
    && mode === "full"
    && isSIWCJob(job)
    && job?.runId === runId
    && job?.queueRunId === queueRunId
    && job?.operationId === operationId;
}

function getSIWCSession(job) {
  const session = job?.siwcSession;
  if (!session) {
    throw Object.assign(new Error("SIWC_SESSION_REQUIRED"), {
      code: "SIWC_SESSION_REQUIRED",
    });
  }
  return normalizeSIWCCallbackSession(session);
}

function safeSIWCErrorCode(error) {
  const code = String(error?.code || "SIWC_CALLBACK_INVALID").trim();
  return /^[A-Z0-9_:-]{3,120}$/.test(code) ? code : "SIWC_CALLBACK_INVALID";
}

function requireMethod(value, method) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`job execution requires ${method}`);
  }
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

async function withCleanupDeadline(operation, timeoutMs, code) {
  const controller = new AbortController();
  const timeout = delay(timeoutMs, undefined, { signal: controller.signal }).then(() => {
    throw Object.assign(new Error(`协议进程清理超过 ${timeoutMs}ms`), { code });
  }, () => undefined);
  try {
    return await Promise.race([Promise.resolve(operation), timeout]);
  } finally {
    controller.abort();
  }
}

function usesFingerprintEnvironment(job, mode) {
  return ["full", "refresh", "totp_setup", "password_add"].includes(mode);
}

function assertSupportedAuthorizationProfile(job) {
  const profile = normalizeAuthorizationProfile(job?.authorizationProfile);
  if (profile === "siwc") {
    // 由 launch() 再次规范化并注入环境；这里仅在进入队列前做
    // fail-closed 检查，避免启动一个没有绑定授权事务的子进程。
    getSIWCSession(job);
  }
}

function isExplicitFingerprintFailure(message) {
  return /TLS_PROFILE_(?:REQUIRED|UNSUPPORTED|MISMATCH)|TLS profile .* is not supported|TLS profile must be explicitly selected|TLS worker (?:selected|identity profile)|SENTINEL_ENVIRONMENT_FAILED|Sentinel security token|动态 Sentinel 令牌需要启用|TLS session must be configured before generating Sentinel/i
    .test(String(message || ""));
}

function isAbnormalProcessExit(signal) {
  return ["SIGABRT", "SIGBUS", "SIGILL", "SIGSEGV"].includes(String(signal || "").toUpperCase());
}

function appendProcessExitDiagnostic(job, {
  code,
  signal,
  mode,
  stage,
  terminationIntent = null,
  stderrTail = "",
  cleanupError = null,
} = {}) {
  const safe = (value, limit = 500) => sanitizeDiagnosticText(job, value, limit);
  const fields = [
    `mode=${safe(mode) || "unknown"}`,
    `stage=${safe(stage) || "unknown"}`,
    `signal=${safe(signal) || "none"}`,
    `code=${safe(code) || "unknown"}`,
  ];
  if (terminationIntent) {
    fields.push(`terminationReason=${safe(terminationIntent.reason) || "unknown"}`);
    fields.push(`terminationAt=${safe(terminationIntent.requestedAt) || "unknown"}`);
    if (terminationIntent.lastReason) {
      fields.push(`lastTerminationReason=${safe(terminationIntent.lastReason)}`);
    }
    if (terminationIntent.lastRequestedAt) {
      fields.push(`lastTerminationAt=${safe(terminationIntent.lastRequestedAt)}`);
    }
  }
  if (cleanupError) {
    fields.push(`cleanupError=${safe(cleanupError.message || cleanupError)}`);
  }
  const tail = safe(stderrTail, 4_000);
  appendJobLog(
    job,
    `[process-diagnostic] ${fields.join(" ")}${tail ? `\nstderrTail=${tail}` : ""}\n`,
  );
}

function sanitizeDiagnosticText(job, value, limit = 4_000) {
  let text = sanitizeJob(job, String(value ?? ""));
  text = text
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(/([?&](?:password|passwd|token|secret|authorization|sid|api[_-]?key|access_token|refresh_token|id_token)=)[^&#\s]*/gi, "$1[REDACTED]")
    .replace(/((?:password|passwd|token|secret|authorization|sid|api[_-]?key|access_token|refresh_token|id_token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(-limit);
}

// 协议进程只继承运行依赖；数据库、会话和管理员秘密不进入子进程。
function protocolEnvironment(env) {
  const names = [
    "PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC",
    "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
    "LANG", "LC_ALL", "PYTHON", "PYTHON_PATH", "PYTHONIOENCODING", "PYTHONUTF8",
    "PYTHONUNBUFFERED", "TOSUB2_PYTHON", "TOSUB2_TLS_RUNTIME", "TOSUB2_JS_RUNTIME",
    "TOSUB2_JS_RUNTIME_PATH", "TOSUB2_TLS_PROFILE", "TOSUB2_HTTP_TIMEOUT",
    "CHATGPT_BASE", "AUTH_BASE", "CHATGPT_CLIENT_ID", "CHATGPT_REDIRECT_URI",
    "CHATGPT_SAME_PROXY_RISK_RETRY_DELAY_MS",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  ];
  return Object.fromEntries(names.filter((name) => typeof env[name] === "string").map((name) => [name, env[name]]));
}
