import {
  canCheckPromotions,
  promotionForJob as projectPromotion,
  promotionStatusLabel,
} from "../../../../shared/promotion-contract.mjs";

export { canCheckPromotions, promotionStatusLabel };

export function promotionForJob(job) {
  // API 已按授权版本投影并移除内部 resultKey，前端直接展示公开事实。
  return job?.promotion || projectPromotion(job);
}

export const TERMINAL_JOB_STATUSES = Object.freeze([
  "completed",
  "failed",
  "canceled",
  "reauth_required",
  "resume_available",
]);

export function mergeJobs(...groups) {
  const unique = new Map();
  groups.flat().forEach((job) => {
    if (job?.id && !unique.has(job.id)) unique.set(job.id, job);
  });
  return [...unique.values()];
}

export function parseEmailFilter(value) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  if (!lines.length) throw new Error("请至少输入一个筛选邮箱");
  if (lines.length > 500) throw new Error("一次最多筛选 500 个邮箱");
  lines.forEach((email, index) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new Error(`第 ${index + 1} 行邮箱格式错误`);
    }
  });
  return [...new Set(lines)];
}

export function countBatchLines(value) {
  return String(value || "").split(/\r?\n/).filter((line) => line.trim()).length;
}

export function selectionCapabilities(jobs, selectedIds) {
  const selected = (jobs || []).filter((job) => selectedIds.has(job.id));
  const allSelected = selected.length > 0 && selected.length === selectedIds.size;
  const downloadable = selected.filter((job) => job.canDownload).length;
  const convertible = selected.filter((job) => job.canDownload
    && (job.resultAuthorizationMode || job.authorizationMode) !== "web").length;
  const totp = selected.filter((job) => job.canSetupTotp).length;
  const password = selected.filter((job) => job.canAddPassword).length;
  const forceRelogin = selected.filter((job) => job.canForceRelogin).length;
  const promotionCheckable = selected.filter((job) => canCheckPromotions(job)).length;
  const canCopyAt = allSelected && selected.every((job) => job.canDownload);
  return {
    selected,
    downloadable,
    canConvert: allSelected && convertible > 0,
    canCopyAt,
    canCopySession: canCopyAt && selected.every((job) =>
      (job.resultAuthorizationMode || job.authorizationMode) === "web"),
    allSelected,
    canDownload: allSelected && downloadable > 0,
    canReauthorize: allSelected && selected.every((job) => job.canRegenerate || job.canRetry),
    canForceRelogin: allSelected && forceRelogin > 0,
    forceRelogin,
    canUpload: selected.length > 0 && convertible > 0,
    canCheckPromotions: allSelected && selected.length > 0 && promotionCheckable === selected.length,
    promotionCheckable,
    canSetupTotp: allSelected && totp > 0,
    totp,
    canAddPassword: allSelected && password > 0,
    password,
  };
}

export function getInputConfig(status, currentPhone) {
  if (status === "password") {
    return { action: "password", placeholder: "输入账号密码", submitLabel: "提交密码", inputMode: "text", type: "password" };
  }
  if (status === "mfa_otp") {
    return { action: "mfa_otp", placeholder: "6 位 2FA 验证码", submitLabel: "提交 2FA 验证码", inputMode: "numeric", type: "text" };
  }
  if (status === "totp_setup_otp") {
    return { action: "totp_setup_otp", placeholder: "新 2FA 的 6 位验证码", submitLabel: "激活新的 2FA", inputMode: "numeric", type: "text" };
  }
  if (status === "email_otp") {
    return { action: "email_otp", placeholder: "6 位邮箱验证码", submitLabel: "提交邮箱验证码", inputMode: "numeric", type: "text" };
  }
  if (status === "phone") {
    return { action: "phone", placeholder: "+60123456789", submitLabel: "发送手机验证码", inputMode: "tel", type: "tel" };
  }
  if (status === "phone_otp") {
    return { action: "phone_otp", placeholder: currentPhone ? `${currentPhone} 的验证码` : "手机验证码", submitLabel: "提交手机验证码", inputMode: "numeric", type: "text" };
  }
  return null;
}

export function operationLabel(type) {
  return ({
    initial_authorization: "首次授权",
    reauthorize: "重新授权",
    relogin: "重新登录并授权",
    automatic_relogin: "号池自动重登并授权",
    resume: "继续中断流程",
    setup_2fa: "设置 2FA",
    add_password: "添加密码",
    account_update: "更新账号资料",
    proxy_update: "更新代理 IP",
  })[type] || "账号操作";
}

export function extractResponseMessage(value) {
  const text = String(value || "").trim();
  const jsonAt = text.indexOf("{");
  if (jsonAt >= 0) {
    try {
      const payload = JSON.parse(text.slice(jsonAt));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`).trim();
    } catch {
      return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
    }
  }
  return text;
}

export function smsStatusText(job) {
  const providerName = job.smsProviderName || "接码平台";
  if (job.smsError) return `${providerName}：${job.smsError}`;
  return ({
    requesting: `${providerName}：正在获取手机号`,
    number_acquired: `${providerName}：已获取手机号，正在发送验证码`,
    waiting_sms: `${providerName}：验证码已发送，正在等待短信`,
    submitting: `${providerName}：已收到验证码，正在自动提交`,
    submitted: `${providerName}：验证码已自动提交`,
    manual_submitted: `${providerName}：已停止自动读取，正在验证手动输入的验证码`,
    completed: `${providerName}：手机验证已通过，订单已完成`,
  })[job.smsStatus] || `${providerName}：处理中`;
}
