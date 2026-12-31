import crypto from "node:crypto";
import { removeRunOutput } from "../../job-output.mjs";
import { fileExists, removePrivateFile } from "../infrastructure/files.mjs";
import {
  appendJobLog, beginAuthorizationAutomationAttempt, canForceRelogin, clearAutoRepairBlock,
  httpError, isActive, markAuthorizationAutomatic, markAuthorizationManual,
  markAuthorizationRequirement, normalizeProxyUrl, requireStage,
} from "../domain/job-policy.mjs";
import { markJobProgress, recordOperation, touchJob, transitionStage } from "../domain/job-state.mjs";
import { updateJobMailIntegration } from "./integration-settings.mjs";
import { selectOAuthWorkspace } from "../../oauth-workspaces.mjs";

// 命令只接收工厂创建或持久层完整水合的任务；执行器回调共用该实体和邮箱锁。
export function createJobCommands({ persistence, input, mail, sms, auxiliary, enqueue, withLock, stopExecution, assertAuthorization }) {
  if (typeof stopExecution !== "function") throw new TypeError("job commands require stopExecution");

  async function resetRun(job, { preserveEnvironment = false } = {}) {
    job.autoRepairOperation = null;
    mail.stop(job);
    sms.release(job, "idle");
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    await stopExecution(job);
    job.child = null;
    await removeRunOutput(job.runOutputPath).catch(() => {});
    job.runOutputSaved = false;
    job.runOutputSeedHash = null;
    Object.assign(job, {
      currentPhone: null, phoneError: null, lastError: null, parserTail: "",
      securityCheckRequired: false, verificationFailure: null, restartRequired: false,
      proxyRiskRetryCount: 0, proxyConnectionFailureCount: 0,
      proxyRiskRestarting: false,
      runMode: null, queuedMode: null, queuedStartPrompt: null,
    });
    if (!preserveEnvironment) {
      await removePrivateFile(job.checkpointPath);
      Object.assign(job, {
        environmentAttemptId: null,
        environmentProfileId: null,
        environmentProxyTemplate: null,
        loginCheckpointAvailable: false,
      });
    }
  }

  async function updateProxy(job, proxyUrl) {
    if (job.proxyUrl === proxyUrl) return;
    job.proxyUrl = proxyUrl;
    await persistence.saveCredentials(job.email, job, job.scope, job.authorizationProfile);
    recordOperation(job, "proxy_update");
    appendJobLog(job, "[proxy] 账号代理配置已更新。\n");
    await configurationChanged(job, { proxyChanged: true });
  }

  async function updateCredentials(job, credentials, options = {}) {
    // 任务已保存的邮件配置属于任务级事务快照。即使 Studio/管理端随重登请求
    // 带来了另一份默认集成，也不能替换当前任务的取件地址或请求体。
    const mailIntegration = options.preserveMailIntegration
      ? job.mailIntegration
      : options.mailIntegration || job.mailIntegration;
    const mailChanged = JSON.stringify(mailIntegration) !== JSON.stringify(job.mailIntegration);
    const values = credentials.preserveExistingCredentials
      ? { password: job.password, mailApiUrl: job.mailApiUrl, mailRequestBody: job.mailRequestBody, totpSecret: job.totpSecret }
      : {
        password: Object.hasOwn(credentials, "password") ? credentials.password : job.password,
        totpSecret: Object.hasOwn(credentials, "totpSecret") ? credentials.totpSecret : job.totpSecret,
        mailApiUrl: Object.hasOwn(credentials, "mailApiUrl") ? credentials.mailApiUrl : job.mailApiUrl,
        mailRequestBody: Object.hasOwn(credentials, "mailRequestBody") ? credentials.mailRequestBody : job.mailRequestBody,
      };
    if (mailChanged && values.mailApiUrl === job.mailIntegration?.config.url) values.mailApiUrl = null;
    const normalized = input.normalizeLoginCredentials(values, mailIntegration?.config);
    const proxyUrl = options.hasProxyUpdate ? normalizeProxyUrl(options.proxyUrl) : job.proxyUrl;
    await persistence.saveCredentials(job.email, { ...normalized, proxyUrl }, job.scope, job.authorizationProfile);
    const proxyChanged = job.proxyUrl !== proxyUrl;
    const changed = Object.entries(normalized).some(([key, value]) => job[key] !== value) || proxyChanged || mailChanged;
    if (!changed) return;
    mail.stop(job);
    Object.assign(job, normalized, {
      proxyUrl, mailIntegration, hasPasswordCredential: Boolean(normalized.password),
      hasTotpCredential: Boolean(normalized.totpSecret),
      autoEmailOtp: Boolean(normalized.mailApiUrl || mailIntegration?.config?.url),
      mailStatus: normalized.mailApiUrl || mailIntegration?.config?.url ? "baseline" : "manual",
      mailApiError: null,
    });
    job.mailSeenCandidateKeys.clear();
    job.mailCandidateCounts.clear();
    recordOperation(job, "account_update");
    appendJobLog(job, "[account] 登录方式与验证资料已按邮箱唯一键更新，敏感字段未写入日志。\n");
    await configurationChanged(job, { proxyChanged, mailChanged });
  }

  async function configurationChanged(job, { proxyChanged = false, mailChanged = false } = {}) {
    if (isActive(job.status) && job.status !== "queued") {
      await resetRun(job);
      job.attempt += 1;
      job.operationId = crypto.randomUUID();
      beginAuthorizationAutomationAttempt(job, "configuration_update");
      appendJobLog(job, "[account] 已停止使用旧配置的登录进程，并使用新配置重新排队。\n");
      enqueue(job, "full", "账号资料已更新，正在重新建立登录会话");
    } else {
      if (proxyChanged || mailChanged) {
        await removePrivateFile(job.checkpointPath);
        Object.assign(job, {
          environmentAttemptId: null, environmentProfileId: null, environmentProxyTemplate: null,
          loginCheckpointAvailable: false,
        });
        if (job.status === "resume_available") {
          job.status = "reauth_required";
          job.prompt = "授权配置已更新，请重新授权以建立新环境";
        }
      }
      touchJob(job);
      await persistence.saveMetadata(job);
    }
  }

  async function applyProxy(job, options) {
    if (!Object.hasOwn(options, "proxyUrl")) return false;
    const proxyUrl = normalizeProxyUrl(options.proxyUrl);
    if (job.proxyUrl === proxyUrl) return false;
    job.proxyUrl = proxyUrl;
    await persistence.saveCredentials(job.email, job, job.scope, job.authorizationProfile);
    return true;
  }

  async function retry(job, options = {}) {
    if (!["failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) {
      throw httpError(409, "当前任务不需要重新授权");
    }
    const proxyChanged = await applyProxy(job, options);
    const securityRetry = Boolean(job.securityCheckRequired);
    const resume = !proxyChanged && (job.status === "resume_available" || securityRetry && await fileExists(job.checkpointPath));
    const phone = resume ? job.currentPhone || job.smsNumber : null;
    // 恢复检查点时保留平台订单；旧进程与输出代次仍全部失效。
    if (resume) {
      mail.stop(job);
      sms.stop(job);
      if (job.smsClient && job.smsOrderId) {
        job.smsStatus = "number_acquired";
        job.smsError = null;
      }
      job.runId = crypto.randomUUID();
      job.queueRunId = null;
      await stopExecution(job);
      job.child = null;
      await removeRunOutput(job.runOutputPath).catch(() => {});
      job.runOutputSaved = false;
      job.runOutputSeedHash = null;
    } else {
      await updateJobMailIntegration(job, options.mailIntegration, {
        input, persistence, preserveMailIntegration: options.preserveMailIntegration,
      });
      await resetRun(job);
    }
    Object.assign(job, {
      lastError: null, parserTail: "", completedAt: null, currentPhone: phone,
      phoneError: null, securityCheckRequired: false, verificationFailure: null, restartRequired: false,
      proxyRiskRetryCount: 0, proxyConnectionFailureCount: 0,
      proxyRiskRestarting: false,
    });
    job.mailCandidateCounts.clear();
    job.attempt += 1;
    job.operationId = crypto.randomUUID();
    clearAutoRepairBlock(job);
    job.autoRepairOperation = null;
    beginAuthorizationAutomationAttempt(job, "manual_retry");
    recordOperation(job, resume ? "resume" : "reauthorize");
    appendJobLog(job, securityRetry
      ? `\n[retry] 开始第 ${job.attempt} 次手动重试；优先复用已有登录检查点。\n`
      : `\n[retry] 开始第 ${job.attempt} 次授权登录。\n`);
    enqueue(job, "full", securityRetry && resume ? "正在使用已有登录状态重试手机号绑定" : "正在重新建立登录会话");
  }

  async function regenerate(job, options = {}) {
    if (job.authorizationMode === "web" || job.resultAuthorizationMode === "web") {
      throw httpError(409, "Web 授权结果不支持令牌刷新，请重新执行 Web 登录");
    }
    if (job.status !== "completed" || !job.resultSaved) throw httpError(409, "只能为已经完成的任务重新生成授权");
    await applyProxy(job, options);
    await updateJobMailIntegration(job, options.mailIntegration, {
      input, persistence, preserveMailIntegration: options.preserveMailIntegration,
    });
    await resetRun(job);
    // 刷新属于当前有效结果，不继承上次失败切换的待授权目标。
    job.requestedWorkspaceId = job.workspaceId || null;
    job.completedAt = null;
    job.attempt += 1;
    job.operationId = crypto.randomUUID();
    recordOperation(job, "reauthorize");
    appendJobLog(job, `\n[refresh] 第 ${job.attempt} 次生成：优先使用已有刷新令牌。\n`);
    enqueue(job, "refresh", "正在使用已有刷新令牌直接生成新授权");
  }

  async function relogin(job, options = {}, context = {}) {
    if (!canForceRelogin(job)) throw httpError(409, "当前任务正在进行中，不能重新登录");
    if (Object.hasOwn(options, "workspaceId") && options.workspaceId !== undefined) {
      const workspaceId = String(options.workspaceId || "").trim();
      if (!workspaceId) throw httpError(400, "workspaceId 不能为空");
      selectOAuthWorkspace(job.workspaces, workspaceId);
      job.requestedWorkspaceId = workspaceId;
    }
    await applyProxy(job, options);
    await updateJobMailIntegration(job, options.mailIntegration, {
      input, persistence, preserveMailIntegration: options.preserveMailIntegration,
    });
    await resetRun(job);
    await Promise.all([removePrivateFile(job.checkpointPath), removePrivateFile(job.totpResultPath)]);
    Object.assign(job, {
      loginCheckpointAvailable: false, completedAt: null, totpSetupSecret: null,
      totpSetupUri: null, totpSetupError: null,
    });
    job.mailCandidateCounts.clear();
    job.attempt += 1;
    job.operationId = crypto.randomUUID();
    if (!context.autoRepair) {
      clearAutoRepairBlock(job);
    }
    job.autoRepairOperation = context.autoRepair || null;
    if (context.autoRepair) {
      job.autoRepairOperation.jobOperationId = job.operationId;
      job.autoRepairLastAttemptAt = new Date().toISOString();
      job.autoRepairLastError = null;
    }
    beginAuthorizationAutomationAttempt(job, context.autoRepair ? "sub2api_monitor" : "manual_relogin");
    recordOperation(job, context.autoRepair ? "automatic_relogin" : "relogin");
    appendJobLog(job, `\n[relogin] 第 ${job.attempt} 次授权：跳过刷新令牌并强制重新登录。${
      job.requestedWorkspaceId ? `目标空间：${job.requestedWorkspaceId}。` : ""
    }\n`);
    if (job.hasTotpCredential && !job.totpSecret) {
      appendJobLog(job, "[mfa] 本地未能读取已记录的 2FA 密钥，遇到 2FA 时需要手动输入验证码。\n");
    }
    enqueue(job, "full", "正在强制重新登录并完成授权");
  }

  async function fallback(job) {
    if (job.runMode !== "refresh" || job.fallbackInProgress) return;
    const operationId = job.operationId;
    const runId = job.runId;
    // refresh 权限不隐含完整登录权限，自动回退也要通过同一策略。
    await assertAuthorization(job);
    if (job.operationId !== operationId || job.runId !== runId || job.runMode !== "refresh") return;
    job.fallbackInProgress = true;
    try {
      await resetRun(job);
      const runId = job.runId;
      if (job.status === "canceled" || job.operationId !== operationId || job.runId !== runId) return;
      job.status = "starting";
      job.prompt = "已有授权状态已过期，正在按已保存的账号资料重新登录";
      beginAuthorizationAutomationAttempt(job, "refresh_fallback");
      appendJobLog(job, "[refresh] 刷新令牌已失效，回退完整登录；有密码时优先使用密码，再遵循上游验证要求。\n");
      enqueue(job, "full", "刷新令牌已失效，正在重新登录并授权");
      touchJob(job);
    } finally {
      job.fallbackInProgress = false;
    }
  }

  async function submitLocked(job, body, options = {}) {
    if (!job.child || !isActive(job.status)) throw httpError(409, "This login flow is not waiting for input");
    const submission = {
      runId: job.runId,
      operationId: job.operationId,
      child: job.child,
    };
    const isCurrentSubmission = () => job.runId === submission.runId
      && job.operationId === submission.operationId
      && job.child === submission.child;
    const action = String(body.action || "");
    const raw = String(body.value || "");
    const value = raw.trim();
    let line;
    let prompt;
    if (action === "password") {
      requireStage(job, "password");
      if (!raw) throw httpError(400, "密码不能为空");
      await persistence.saveCredentials(job.email, { ...job, password: raw }, job.scope, job.authorizationProfile);
      if (!isCurrentSubmission()) return;
      Object.assign(job, { loginMode: "password", password: raw, hasPasswordCredential: true });
      markAuthorizationManual(job, "password");
      await persistence.saveMetadata(job);
      if (!isCurrentSubmission()) return;
      line = raw;
      prompt = "正在验证账号密码";
    } else if (["mfa_otp", "totp_setup_otp", "email_otp"].includes(action)) {
      requireStage(job, action);
      if (!/^\d{6}$/.test(value)) throw httpError(400, action === "email_otp" ? "Email code must be 6 digits" : "2FA 验证码必须是 6 位数字");
      if (action === "email_otp") mail.stop(job);
      if (action !== "totp_setup_otp") {
        const field = action === "email_otp" ? "emailOtp" : "mfa";
        if (options.source === "mail-api") markAuthorizationAutomatic(job, field);
        else markAuthorizationManual(job, field);
      }
      line = value;
      prompt = action === "email_otp" ? "正在验证邮箱验证码" : action === "mfa_otp" ? "正在验证 2FA 验证码" : "正在激活新的 2FA";
    } else if (action === "resend_email") {
      requireStage(job, "email_otp");
      mail.stop(job);
      line = "r";
      prompt = "正在重新发送邮箱验证码";
    } else if (action === "phone") {
      requireStage(job, "phone");
      if (!/^\+[1-9]\d{6,14}$/.test(value)) throw httpError(400, "Phone number must use E.164 format, for example +60123456789");
      const channel = String(body.phoneChannel || "sms").toLowerCase();
      if (!["sms", "whatsapp"].includes(channel)) throw httpError(400, "Phone verification channel must be sms or whatsapp");
      if (options.source !== "sms-provider") sms.release(job, "idle");
      job.currentPhone = value;
      job.phoneError = null;
      line = channel === "sms" ? value : `${value}\t${channel}`;
      prompt = `正在向 ${value} 发送手机验证码`;
    } else if (action === "phone_otp") {
      requireStage(job, "phone_otp");
      if (!/^\d{4,8}$/.test(value)) throw httpError(400, "Phone code must be 4 to 8 digits");
      sms.stop(job);
      if (job.smsOrderId) job.smsStatus = options.source === "sms-provider" ? "submitted" : "manual_submitted";
      job.phoneError = null;
      line = value;
      prompt = "正在验证手机验证码";
    } else if (action === "resend_phone") {
      requireStage(job, "phone_otp");
      sms.stop(job);
      if (job.smsOrderId) {
        // SMSBower 等支持供应商级重发的适配器先请求 status=3，
        // 再让协议层发送 r；不支持该能力的供应商沿用原流程。
        const requestedAnother = await sms.requestAnother?.(job);
        if (!requestedAnother && job.smsCanGetAnotherSms === false) {
          throw httpError(409, "当前 SMSBower 订单不允许再次收码，请更换手机号");
        }
        if (!requestedAnother) job.smsStatus = "number_acquired";
      }
      job.phoneError = null;
      line = "r";
      prompt = job.currentPhone ? `正在向 ${job.currentPhone} 重新发送验证码` : "正在重新发送手机验证码";
    } else if (action === "change_phone") {
      requireStage(job, "phone_otp");
      const error = options.preservePhoneError ? job.phoneError : null;
      sms.release(job, options.preservePhoneError ? "error" : "idle", error);
      job.currentPhone = null;
      job.phoneError = error;
      line = "p";
      prompt = options.preservePhoneError ? "当前手机号不可用，正在返回换号步骤" : "正在返回手机号输入";
    } else {
      throw httpError(400, "Unsupported input action");
    }
    if (!isCurrentSubmission()) return;
    transitionStage(job, "working", prompt);
    job.parserTail = "";
    submission.child.stdin.write(`${line}\n`);
    markJobProgress(job);
  }

  async function submitMail(job, fresh, token) {
    return withLock(job.email, async () => {
      if (job.mailPollToken !== token || job.status !== "email_otp" || !job.child) return;
      job.mailSeenCandidateKeys.add(fresh.key);
      job.mailCandidateCounts.delete(fresh.key);
      job.mailStatus = "found";
      markAuthorizationRequirement(job, "emailOtp");
      appendJobLog(job, "[mail] 已从收码接口自动取得新验证码并提交。\n");
      await submitLocked(job, { action: "email_otp", value: fresh.code }, { source: "mail-api" });
    });
  }

  function requestCancel(job, { reason, message } = {}) {
    const mode = job.status === "queued" ? job.queuedMode : job.runMode || job.queuedMode;
    mail.stop(job);
    sms.stop(job);
    job.autoRepairOperation = null;
    job.runId = crypto.randomUUID();
    job.queueRunId = null;
    job.status = "canceling";
    job.prompt = reason === "idle_timeout" ? "等待超时，正在中断流程" : "正在取消流程";
    return {
      mode,
      ...(reason ? { reason, message, runId: job.runId, operationId: job.operationId } : {}),
    };
  }

  async function cancel(job, requested = null) {
    if (!requested && !isActive(job.status)) return;
    const cancellation = requested || requestCancel(job);
    const { mode, reason, message } = cancellation;
    await stopExecution(job);
    if (reason === "idle_timeout" && (job.runId !== cancellation.runId
      || job.operationId !== cancellation.operationId)) return;
    job.child = null;
    // 上游已生效的密码/2FA 必须保留；若收尾已经落库，不再重复消费结果文件。
    const setupFinished = job.runMode === null
      && ["completed", "resume_available"].includes(job.status);
    if (mode === "totp_setup" && !setupFinished) {
      await auxiliary.finishTotp(job, 1, "SIGTERM");
      if (!job.totpKnownEnabled) {
        job.prompt = job.resultSaved ? "授权文件仍然可用，2FA 设置已取消" : "2FA 设置已取消，原登录检查点仍可继续";
        job.totpSetupError = "用户取消了本次 2FA 设置";
      }
    } else if (mode === "password_add" && !setupFinished) {
      await auxiliary.finishPassword(job, 1, "SIGTERM");
      if (job.passwordAddError) {
        job.prompt = "原授权文件仍可使用，添加密码已取消";
        job.passwordAddError = "用户取消了本次添加密码";
      }
    } else if (!["totp_setup", "password_add"].includes(mode)) {
      sms.release(job, "idle");
      job.status = "canceled";
      job.prompt = "流程已取消";
    }
    if (reason === "idle_timeout") {
      const setupResult = job.accountSetupResult?.operationId === job.operationId
        ? job.accountSetupResult : null;
      const setupSaved = mode === "totp_setup" ? Boolean(setupResult?.totpSecret)
        : mode === "password_add" && Boolean(setupResult?.password);
      // 清理时确认已生效的账号设置仍是成功结果，超时经过只留在日志中。
      if (!setupSaved) job.lastError = message;
      if (mode === "totp_setup") {
        if (!job.totpKnownEnabled) job.totpSetupError = message;
      } else if (mode === "password_add") {
        if (job.passwordAddError) job.passwordAddError = message;
      } else {
        job.prompt = "等待超时，流程已自动中断，可以重新授权";
        job.runMode = null;
        job.runId = null;
      }
    }
    if (job.status !== "resume_available") {
      job.environmentAttemptId = null;
      job.environmentProfileId = null;
      job.environmentProxyTemplate = null;
    }
    touchJob(job);
    await persistence.saveMetadata(job);
  }

  return { resetRun, updateProxy, updateCredentials, retry, regenerate, relogin, fallback, submitLocked, submitMail, requestCancel, cancel };
}
