import { canAddPassword, canForceRelogin, canSetupTotp, sanitizeJob } from "./job-policy.mjs";
import { getAutoRepairEligibility } from "./sub2api-config.mjs";
import { normalizeOAuthWorkspaces } from "../../oauth-workspaces.mjs";
import { canCheckPromotions, promotionForJob } from "../../../shared/promotion-contract.mjs";

export function selectionJob(job) {
  return {
    id: job.id, email: job.email, status: job.status,
    authorizationMode: job.authorizationMode || "oauth",
    authorizationProfile: job.authorizationProfile || "codex",
    ...(job.authorizationProfile === "siwc" ? { siwcStatus: job.siwcStatus || null } : {}),
    resultAuthorizationMode: job.resultAuthorizationMode || null,
    canDownload: Boolean(job.resultSaved),
    canCheckPromotions: canCheckPromotions(job),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canRegenerate: job.authorizationMode !== "web" && job.resultAuthorizationMode !== "web"
      && job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job), canSetupTotp: canSetupTotp(job), canAddPassword: canAddPassword(job),
    requestedWorkspaceId: job.requestedWorkspaceId || null,
    workspaceId: job.workspaceId || null,
    workspaces: normalizeOAuthWorkspaces(job.workspaces),
  };
}

export function publicJob(job, queuePosition = 0) {
  const repair = getAutoRepairEligibility(job);
  const promotion = promotionForJob(job);
  const autoEmailOtp = Boolean(job.mailApiUrl || job.autoEmailOtp || job.mailIntegration?.config?.url);
  return {
    ...selectionJob(job),
    promotion,
    scope: job.scope,
    prompt: job.status === "queued" ? `排队中，前方还有 ${Math.max(0, queuePosition - 1)} 条任务` : job.prompt,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    lastOperationType: job.lastOperationType || "initial_authorization",
    completedAt: job.completedAt,
    lastError: sanitizeJob(job, job.lastError),
    loginMode: job.loginMode || (autoEmailOtp ? "email_otp" : "manual"),
    hasPassword: Boolean(job.password || job.hasPasswordCredential),
    hasMailRequestBody: Boolean(job.mailRequestBody),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential), autoEmailOtp,
    mailStatus: job.mailStatus, mailApiError: sanitizeJob(job, job.mailApiError),
    mailPollAttempts: Number.isInteger(job.mailPollAttempts) ? job.mailPollAttempts : 0,
    mailPollStartedAt: job.mailPollStartedAt || null,
    mailLastCheckedAt: job.mailLastCheckedAt || null,
    currentPhone: job.currentPhone, phoneError: sanitizeJob(job, job.phoneError),
    totpSetupError: sanitizeJob(job, job.totpSetupError) || null,
    passwordAddError: sanitizeJob(job, job.passwordAddError) || null,
    passwordAddedAt: job.passwordAddedAt || null,
    smsProviderId: job.smsProviderId, smsProviderName: job.smsProviderName,
    smsServiceLabel: job.smsServiceLabel, smsStatus: job.smsStatus,
    smsCountry: job.smsCountry || null, smsActualCost: job.smsActualCost || null,
    smsCanGetAnotherSms: job.smsCanGetAnotherSms == null ? null : Boolean(job.smsCanGetAnotherSms),
    smsError: sanitizeJob(job, job.smsError),
    securityCheckRequired: Boolean(job.securityCheckRequired || job.verificationFailure), canResume: job.status === "resume_available",
    restartRequired: job.restartRequired,
    proxyConfigured: Boolean(job.environmentProxyTemplate || job.proxyUrl || job.proxyConfigured),
    autoRepairEligible: repair.eligible, autoRepairEligibilityReason: repair.reason,
    autoRepairBlocked: Boolean(job.autoRepairBlocked), autoRepairBlockedReason: job.autoRepairBlockedReason || null,
    autoRepairLastAttemptAt: job.autoRepairLastAttemptAt || null, autoRepairLastSuccessAt: job.autoRepairLastSuccessAt || null,
    autoRepairLastError: sanitizeJob(job, job.autoRepairLastError) || null,
    attempt: job.attempt, queuePosition: job.status === "queued" ? queuePosition : 0,
  };
}
