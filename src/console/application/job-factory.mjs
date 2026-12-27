import crypto from "node:crypto";
import path from "node:path";
import { httpError } from "../domain/job-policy.mjs";
import { assertPrivateIntegrationSource } from "../domain/integration-policy.mjs";
import { normalizeAuthorizationMode } from "../../../shared/authorization-mode.mjs";
import { normalizeAuthorizationProfile } from "../../../shared/authorization-profile.mjs";

export function createJobFactory({
  jobs,
  outputRoot,
  jobRepository,
  fileNames,
  normalizeLoginCredentials,
  persistNewJob,
  removePersistedJob = async () => {},
  newSmsState,
  beginAuthorizationAutomationAttempt,
  scheduleQueuedJobs,
  isClosing = () => false,
  now = () => new Date().toISOString(),
  createId = () => crypto.randomUUID(),
}) {
  if (!(jobs instanceof Map)) throw new TypeError("job service requires a jobs map");
  if (!jobRepository?.ensureJobDirectory || !jobRepository?.removeJobDirectory) {
    throw new TypeError("job service requires a job repository");
  }
  if (typeof persistNewJob !== "function") {
    throw new TypeError("job service requires persistNewJob");
  }

  async function create(email, credentials = {}, proxyUrl = null, principal, mailIntegration = {
    source: "personal", config: { method: "GET", url: null, headers: {} },
  }, options = {}) {
    if (!principal?.scope) throw httpError(401, "请先验证工作区身份");
    assertPrivateIntegrationSource(mailIntegration.source, principal.scope);
    const authorizationMode = normalizeAuthorizationMode(
      options.authorizationMode ?? options.authorization_mode,
    );
    const authorizationProfile = normalizeAuthorizationProfile(
      options.authorizationProfile ?? options.authorization_profile,
    );
    const normalized = normalizeLoginCredentials(credentials, mailIntegration.config);
    const { loginMode, mailApiUrl, mailRequestBody, password, totpSecret } = normalized;
    if (isClosing()) throw httpError(503, "控制台正在关闭");

    const id = createId();
    const outputDir = path.join(outputRoot, id);
    const outputPath = path.join(outputDir, authorizationMode === "web"
      ? "chatgpt-web-session.json"
      : "sub2api-import-oauth.json");
    const checkpointPath = path.join(outputDir, fileNames.loginCheckpoint);
    const totpResultPath = path.join(outputDir, fileNames.totpSetupResult);
    const passwordAddResultPath = path.join(outputDir, fileNames.passwordAddResult);
    const operationId = createId();
    let directoryPreparationAttempted = false;
    let job = null;
    let inserted = false;
    let directoryRemoved = false;

    const cleanup = async () => {
      const errors = [];
      if (job) job.deleted = true;
      if (inserted) {
        try {
          await removePersistedJob(job);
        } catch (error) {
          errors.push(error);
        }
      }
      if (directoryPreparationAttempted) {
        try {
          await jobRepository.removeJobDirectory(id);
          directoryRemoved = true;
        } catch (error) {
          errors.push(error);
        }
      }
      if (inserted && directoryRemoved) jobs.delete(id);
      return errors;
    };

    try {
      directoryPreparationAttempted = true;
      await jobRepository.ensureJobDirectory(id);
      if (isClosing()) throw httpError(503, "控制台正在关闭");

      const createdAt = now();
      job = {
        id,
        scope: principal.scope,
        email,
        authorizationProfile,
        authorizationMode,
        ...(authorizationProfile === "siwc" ? {
          resultMode: "callback",
          siwcSession: options.siwcSession || null,
          siwcCallbackResult: null,
          siwcCallbackOperationId: null,
        } : {}),
        resultAuthorizationMode: null,
        resultOutputPath: null,
        status: "queued",
        prompt: "已加入任务队列",
        pendingCreation: true,
        createdAt,
        updatedAt: createdAt,
        lastOperationAt: createdAt,
        lastOperationType: "initial_authorization",
        completedAt: null,
        outputPath,
        checkpointPath,
        totpResultPath,
        passwordAddResultPath,
        logs: "",
        lastError: null,
        child: null,
        parserTail: "",
        resultSaved: false,
        loginMode,
        password,
        totpSecret,
        hasPasswordCredential: Boolean(password),
        hasTotpCredential: Boolean(totpSecret),
        proxyUrl,
        mailApiUrl,
        mailRequestBody,
        mailIntegration,
        mailSeenCandidateKeys: new Set(),
        mailCandidateCounts: new Map(),
        mailStatus: mailApiUrl ? "baseline" : "manual",
        mailApiError: null,
        mailPollRunning: false,
        mailPollToken: null,
        mailPollAttempts: 0,
        mailPollStartedAt: null,
        mailLastCheckedAt: null,
        mailOtpRequestedAt: null,
        currentPhone: null,
        phoneError: null,
        restartRequired: false,
        attempt: 1,
        operationId,
        runId: null,
        runMode: null,
        runOutputPath: null,
        runOutputSaved: false,
        runOutputSeedHash: null,
        resultOperationId: null,
        queuedMode: "full",
        queuedAt: now(),
        queuedStartPrompt: "正在建立登录会话",
        environmentAttemptId: null,
        environmentProfileId: null,
        environmentProxyTemplate: null,
        fallbackInProgress: false,
        totpSetupSecret: null,
        totpSetupUri: null,
        totpSetupError: null,
        totpSetupResumesAuthorization: false,
        passwordAddError: null,
        passwordAddedAt: null,
        pendingNewPassword: null,
        passwordAddResumesAuthorization: false,
        loginCheckpointAvailable: false,
        requestedWorkspaceId: options.requestedWorkspaceId || null,
        workspaceId: null,
        workspaces: [],
        totpKnownEnabled: false,
        totpSetupAttempt: 0,
        totpResultLoading: false,
        proxyRiskRetryCount: 0,
        proxyConnectionFailureCount: 0,
        proxyRiskRestarting: false,
        queueRunId: null,
        lastAuthAutomated: false,
        lastAuthAutomationReason: "尚未完成可验证的全自动登录",
        lastAuthAutomatedAt: null,
        lastAuthRequirements: null,
        authAutomationAttempt: null,
        autoRepairBlocked: false,
        autoRepairBlockedReason: null,
        autoRepairBlockedAt: null,
        autoRepairLastAttemptAt: null,
        autoRepairLastSuccessAt: null,
        autoRepairLastError: null,
        sub2apiBindings: [],
        autoRepairOperation: null,
        ...newSmsState(),
      };

      beginAuthorizationAutomationAttempt(job, "initial");
      if (isClosing()) throw httpError(503, "控制台正在关闭");
      // 归属、排队状态与加密凭据一起提交，成功前调度器看不到该任务。
      await persistNewJob(
        job,
        { password, totpSecret, proxyUrl, mailApiUrl, mailRequestBody },
        principal.scope,
      );
      inserted = true;
      // 持久化期间可能触发关闭；关闭已经开始时不再把任务交给调度器。
      // 让统一清理路径删除刚提交的数据库行与输出目录，避免产生“已返回成功但任务未运行”的孤儿任务。
      if (isClosing()) throw httpError(503, "控制台正在关闭");
      job.pendingCreation = false;
      jobs.set(id, job);
    } catch (error) {
      const cleanupErrors = await cleanup();
      if (!cleanupErrors.length) throw error;
      const aggregate = new AggregateError([error, ...cleanupErrors], error.message);
      aggregate.status = error.status;
      aggregate.code = error.code;
      aggregate.primaryError = error;
      aggregate.cleanupErrors = cleanupErrors;
      throw aggregate;
    }
    scheduleQueuedJobs();
    return job;
  }

  return Object.freeze({ create });
}
