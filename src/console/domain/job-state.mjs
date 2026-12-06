const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "reauth_required",
  "resume_available",
]);

const QUEUED_STATUS = "queued";

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(String(status || ""));
}

export function isActiveStatus(status) {
  return !isTerminalStatus(status);
}

export function occupiesActiveSlot(job) {
  return isActiveStatus(job?.status) && job.status !== QUEUED_STATUS;
}

export function transitionStage(job, status, prompt, now = new Date().toISOString()) {
  if (isTerminalStatus(job?.status)) return false;
  job.status = status;
  job.prompt = prompt;
  job.lastError = null;
  touchJob(job, now);
  return true;
}

export function failStage(job, message, now = new Date().toISOString()) {
  if (isTerminalStatus(job?.status)) return false;
  job.status = "failed";
  job.prompt = "流程失败";
  job.lastError = message;
  touchJob(job, now);
  return true;
}

export function touchJob(job, now = new Date().toISOString()) {
  job.updatedAt = now;
  return now;
}

export function recordOperation(job, type, at = new Date().toISOString()) {
  job.lastOperationAt = at;
  job.lastOperationType = type;
  return at;
}

export function canForceReloginStatus(status) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(status);
}

export function canRetryStatus(status) {
  return ["failed", "canceled", "reauth_required", "resume_available"].includes(status);
}

export function canRegenerateStatus(status) {
  return status === "completed";
}

export const terminalStatuses = Object.freeze([...TERMINAL_STATUSES]);
