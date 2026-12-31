const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "reauth_required",
  "resume_available",
]);

const QUEUED_STATUS = "queued";
// 这些阶段本身就是“等待外部输入/上游验证码”的有效工作状态。
// 不能用固定的空闲看门狗把它们提前取消，否则前端收到的会是断线/网络错误，
// 而不是可继续输入的 challenge 或明确的 task_timeout。
const INTERACTIVE_STATUSES = new Set([
  "password",
  "mfa_otp",
  "email_otp",
  "phone",
  "phone_otp",
  "totp_setup_otp",
]);

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(String(status || ""));
}

export function isActiveStatus(status) {
  return !isTerminalStatus(status);
}

export function occupiesActiveSlot(job) {
  return isActiveStatus(job?.status) && job.status !== QUEUED_STATUS;
}

export function isJobIdle(job, timeoutMs, now = Date.now()) {
  // 结果落库不能按验证等待取消，否则可能丢弃已经生成的恢复材料。
  if (
    !job ||
    !occupiesActiveSlot(job) ||
    ["canceling", "finalizing"].includes(job.status) ||
    INTERACTIVE_STATUSES.has(job.status) ||
    job.mailStatus === "baseline" ||
    job.mailPollRunning === true ||
    job.smsStatus === "polling"
  ) return false;
  const progressAt = Date.parse(job.lastProgressAt || "");
  return Number.isFinite(progressAt) && now - progressAt >= timeoutMs;
}

export function transitionStage(job, status, prompt, now = new Date().toISOString()) {
  if (isTerminalStatus(job?.status)) return false;
  const progressed = job.status !== status || job.prompt !== prompt;
  job.status = status;
  job.prompt = prompt;
  job.lastError = null;
  if (progressed) markJobProgress(job, now);
  else touchJob(job, now);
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

export function markJobProgress(job, now = new Date().toISOString()) {
  job.lastProgressAt = now;
  return touchJob(job, now);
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
