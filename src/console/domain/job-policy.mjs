import { isActiveStatus, isTerminalStatus, touchJob } from "./job-state.mjs";
import { redactSensitive } from "../../redact.mjs";

export { isActiveStatus as isActive, isTerminalStatus };

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function normalizeProxyUrl(value) {
  const proxy = String(value || "").trim();
  if (!proxy) return null;
  let url;
  try {
    url = new URL(proxy);
  } catch {
    throw httpError(400, "账号代理必须是完整的 http://、https://、socks5:// 或 socks5h:// 地址");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) || !url.hostname) {
    throw httpError(400, "账号代理只支持 http、https、socks5 和 socks5h 协议");
  }
  return url.toString();
}

export function canForceRelogin(job) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
}

export function canSetupTotp(job) {
  if (job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled) return false;
  return job.status === "completed" && job.resultSaved
    || Boolean(job.loginCheckpointAvailable)
      && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

export function canAddPassword(job) {
  if (job.password || job.hasPasswordCredential) return false;
  return job.status === "completed" && job.resultSaved
    || Boolean(job.loginCheckpointAvailable)
      && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

export function requireStage(job, expected) {
  if (job.status !== expected) {
    throw httpError(409, `The flow is currently at ${job.status}, not ${expected}`);
  }
}

export function sanitizeJob(job, value) {
  if (value === null || value === undefined) return value;
  return redactSensitive(value, { sensitiveValues: [
    job.password, job.totpSecret, job.pendingNewPassword, job.proxyUrl,
  ] });
}

export function appendJobLog(job, text) {
  job.logs = `${job.logs || ""}${sanitizeJob(job, text)}`.slice(-80_000);
}

export function beginAuthorizationAutomationAttempt(job, source) {
  job.authAutomationAttempt = {
    source,
    startedAt: new Date().toISOString(),
    requirements: { password: false, emailOtp: false, mfa: false },
    automatic: { password: false, emailOtp: false, mfa: false },
    manual: { password: false, emailOtp: false, mfa: false },
  };
}

function markAuthorization(job, category, field) {
  const flags = job.authAutomationAttempt?.[category];
  if (flags && Object.hasOwn(flags, field)) flags[field] = true;
}

export const markAuthorizationRequirement = (job, field) => markAuthorization(job, "requirements", field);
export const markAuthorizationAutomatic = (job, field) => markAuthorization(job, "automatic", field);
export const markAuthorizationManual = (job, field) => markAuthorization(job, "manual", field);

export function completeAuthorizationAutomationAttempt(job) {
  const attempt = job.authAutomationAttempt;
  if (!attempt) return;
  const reasons = [];
  for (const [field, label] of [["password", "密码"], ["emailOtp", "邮箱验证码"], ["mfa", "登录 2FA 验证码"]]) {
    if (attempt.manual[field]) reasons.push(`${label}由用户手动输入`);
    else if (attempt.requirements[field] && !attempt.automatic[field]) reasons.push(`${label}未记录为自动完成`);
  }
  if (!attempt.requirements.password && !attempt.requirements.emailOtp && !job.password && !job.mailApiUrl) {
    reasons.push("没有可用于下次自动登录的密码或邮件收码接口");
  }
  job.lastAuthAutomated = reasons.length === 0;
  job.lastAuthAutomationReason = reasons.length ? reasons.join("；") : "上次完整登录未需要人工输入密码、邮箱码或登录 2FA";
  job.lastAuthAutomatedAt = new Date().toISOString();
  job.lastAuthRequirements = { ...attempt.requirements };
  job.authAutomationAttempt = null;
  appendJobLog(job, job.lastAuthAutomated
    ? "[automation] 本次完整登录已记录为可自动修复。\n"
    : `[automation] 本次完整登录不可自动修复：${job.lastAuthAutomationReason}。\n`);
}

export function clearAutoRepairBlock(job) {
  job.autoRepairBlocked = false;
  job.autoRepairBlockedReason = null;
  job.autoRepairBlockedAt = null;
}

export function markAutoRepairBlocked(job, reason) {
  job.autoRepairBlocked = true;
  job.autoRepairBlockedReason = String(reason || "账号已被永久停用").slice(0, 500);
  job.autoRepairBlockedAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  job.autoRepairOperation = null;
  appendJobLog(job, "[monitor] 已确认账号被封禁、删除或永久停用，后续号池巡检将直接跳过。\n");
}

export function isPermanentAccountFailure(message) {
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated|do not have an account because it has been deleted/i.test(String(message || ""));
}

export function newSmsState() {
  return {
    smsProviderId: null, smsProviderName: null, smsServiceLabel: null,
    smsOrderId: null, smsNumber: null, smsClient: null,
    smsStatus: "idle", smsError: null, smsPollToken: null, smsLastSubmittedCode: null,
  };
}

export function restoredSmsState(metadata = {}) {
  const orderId = metadata.sms_order_id || metadata.luban_request_id;
  const number = metadata.sms_number || metadata.luban_number;
  if (!orderId || !number) return newSmsState();
  return {
    ...newSmsState(),
    smsProviderId: metadata.sms_provider_id || "luban",
    smsProviderName: metadata.sms_provider_name || (metadata.sms_provider_id === "smsbower" ? "SMSBower" : "LubanSMS"),
    smsServiceLabel: metadata.sms_service_label || metadata.luban_service_id || null,
    smsOrderId: String(orderId), smsNumber: String(number), smsStatus: "error",
    smsError: "服务重启后已停止自动收短信，可手动输入验证码或换号",
  };
}

export function failJobState(job, message) {
  if (isTerminalStatus(job.status)) return false;
  job.status = "failed";
  job.prompt = "流程失败";
  job.lastError = message;
  if (isPermanentAccountFailure(message)) markAutoRepairBlocked(job, message);
  touchJob(job);
  return true;
}
