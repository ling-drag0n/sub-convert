import { canAddPassword, canForceRelogin, canSetupTotp, sanitizeJob } from "./job-policy.mjs";
import { getAutoRepairEligibility } from "./sub2api-config.mjs";

export function selectionJob(job) {
  return {
    id: job.id, email: job.email, status: job.status,
    canDownload: Boolean(job.resultSaved),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job), canSetupTotp: canSetupTotp(job), canAddPassword: canAddPassword(job),
  };
}

export function publicJob(job, queuePosition = 0) {
  const repair = getAutoRepairEligibility(job);
  return {
    ...selectionJob(job),
    prompt: job.status === "queued" ? `排队中，前方还有 ${Math.max(0, queuePosition - 1)} 条任务` : job.prompt,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    lastOperationType: job.lastOperationType || "initial_authorization",
    completedAt: job.completedAt,
    lastError: sanitizeJob(job, job.lastError),
    loginMode: job.loginMode || ((job.mailApiUrl || job.autoEmailOtp) ? "email_otp" : "manual"),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential), autoEmailOtp: Boolean(job.mailApiUrl || job.autoEmailOtp),
    mailStatus: job.mailStatus, mailApiError: sanitizeJob(job, job.mailApiError),
    currentPhone: job.currentPhone, phoneError: sanitizeJob(job, job.phoneError),
    totpSetupError: sanitizeJob(job, job.totpSetupError) || null,
    passwordAddError: sanitizeJob(job, job.passwordAddError) || null,
    passwordAddedAt: job.passwordAddedAt || null,
    smsProviderId: job.smsProviderId, smsProviderName: job.smsProviderName,
    smsServiceLabel: job.smsServiceLabel, smsStatus: job.smsStatus,
    smsError: sanitizeJob(job, job.smsError),
    securityCheckRequired: Boolean(job.securityCheckRequired), canResume: job.status === "resume_available",
    restartRequired: job.restartRequired, proxyConfigured: Boolean(job.proxyUrl || job.proxyConfigured),
    autoRepairEligible: repair.eligible, autoRepairEligibilityReason: repair.reason,
    autoRepairBlocked: Boolean(job.autoRepairBlocked), autoRepairBlockedReason: job.autoRepairBlockedReason || null,
    autoRepairLastAttemptAt: job.autoRepairLastAttemptAt || null, autoRepairLastSuccessAt: job.autoRepairLastSuccessAt || null,
    autoRepairLastError: sanitizeJob(job, job.autoRepairLastError) || null,
    attempt: job.attempt, queuePosition: job.status === "queued" ? queuePosition : 0,
  };
}
