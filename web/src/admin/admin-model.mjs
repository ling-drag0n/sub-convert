import { normalizeProxyPoolText } from "../../../shared/proxy-pool.mjs";
import { normalizeMailRetrievalConfig } from "../../../shared/mail-retrieval.mjs";
import { normalizeSub2ApiTarget, sameSub2ApiTarget } from "../../../shared/sub2api-target.mjs";

export const LIMIT_FIELDS = Object.freeze([
  ["protocol", "协议并发"],
  ["network", "网络并发"],
  ["queue", "全局队列上限"],
  ["keyQueue", "单 Key 队列"],
  ["guestQueue", "访客队列"],
  ["guestConcurrency", "访客并发"],
]);

export const SETTINGS_SECTIONS = Object.freeze([
  {
    id: "resources",
    label: "资源与队列",
    description: "控制协议、网络与队列容量。",
    impact: "新建任务和重新调度的任务",
  },
  {
    id: "channels",
    label: "收码平台",
    description: "维护管理员自用的邮件 API 与短信账号，不向 Key 或访客共享。",
    impact: "管理员后续的邮件与短信验证码任务",
  },
  {
    id: "integrations",
    label: "Sub2API",
    description: "维护管理员自用的上传目标、号池和后台巡检。",
    impact: "管理员后续的上传和号池巡检",
  },
  {
    id: "proxy",
    label: "授权代理",
    description: "维护后台默认代理池和任务兜底策略。",
    impact: "后续授权任务的代理选择",
  },
  {
    id: "fingerprint",
    label: "浏览器指纹",
    description: "选择临时授权环境使用的浏览器 Profile。",
    impact: "下一次完整授权环境",
  },
]);

export const ADMIN_VIEWS = Object.freeze([
  { id: "overview", label: "概览" },
  { id: "access", label: "访问控制" },
  { id: "keys", label: "Key 管理" },
  { id: "settings", label: "系统配置" },
  { id: "operations", label: "运行中心" },
]);

export function isoToLocal(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function localToIso(value) {
  return value ? new Date(value).toISOString() : null;
}

export const defaultKeyExpiry = () => isoToLocal(new Date(Date.now() + 30 * 86_400_000));

export function isConfigured(value) {
  if (value && typeof value === "object") {
    if (value.configured === true) return true;
    return Object.values(value).some((item) => isConfigured(item));
  }
  return false;
}

export function makeSettingsDraft(value, fingerprintProfiles = {}) {
  const settings = value || {};
  const integrations = settings.integrations || {};
  const mail = integrations.mail || {};
  const sms = integrations.sms || {};
  const sub2api = integrations.sub2api || {};
  const fingerprint = settings.fingerprint || {};
  const profileData = fingerprintProfiles || {};
  const smsConfigValue = sms.config && typeof sms.config === "object" && !Array.isArray(sms.config)
    ? Object.fromEntries(Object.entries(sms.config).filter(([key]) => key !== "configured"
      && !/(?:api[_-]?key|token|password|secret|authorization|headers?|proxyUrl|entries)/i.test(key)))
    : {};
  return {
    limits: { ...(settings.limits || {}) },
    mailMethod: mail.method || "GET",
    mailUrl: mail.url || "",
    mailDetailUrl: mail.detailUrl || "",
    mailMessagesPath: mail.messagesPath || "",
    mailHeaders: "",
    smsProviderId: sms.providerId || "",
    smsConfig: Object.keys(smsConfigValue).length ? JSON.stringify(smsConfigValue, null, 2) : "",
    smsApiKey: "",
    savedSub2apiBaseUrl: sub2api.baseUrl || "",
    sub2apiBaseUrl: sub2api.baseUrl || "",
    sub2apiAdminKey: "",
    sub2apiGroupIds: Array.isArray(sub2api.groupIds) ? sub2api.groupIds.join(", ") : "",
    sub2apiProxyId: sub2api.proxyId ? String(sub2api.proxyId) : "",
    sub2apiConcurrency: sub2api.concurrency ?? "",
    sub2apiLoadFactor: sub2api.loadFactor ?? "",
    sub2apiPriority: sub2api.priority ?? "",
    sub2apiModelWhitelist: Array.isArray(sub2api.modelWhitelist)
      ? sub2api.modelWhitelist.join(", ")
      : String(sub2api.modelWhitelist || ""),
    sub2apiFingerprintMode: sub2api.codexFingerprintMode || "session",
    sub2apiMonitorEnabled: sub2api.monitorEnabled === true,
    fingerprintMode: fingerprint.mode || profileData.mode || "fixed",
    fingerprintFixedProfile: fingerprint.fixedProfile || profileData.fixedProfile || "",
    fingerprintDisabledProfiles: Array.isArray(fingerprint.disabledProfiles)
      ? [...fingerprint.disabledProfiles]
      : [],
    proxyUrl: typeof integrations.proxyUrl === "string" ? integrations.proxyUrl : "",
    proxyEnabled: integrations.proxyEnabled === true,
    mailConfigured: isConfigured(mail.headers),
    smsConfigured: isConfigured(sms.config),
    sub2apiKeyConfigured: isConfigured(sub2api.adminApiKey),
    proxyUrlConfigured: isConfigured(integrations.proxyUrl),
    clearMailHeaders: false,
    clearSmsConfig: false,
    clearSub2apiKey: false,
    clearProxyUrl: false,
  };
}

export function changeSub2ApiTarget(draft, baseUrl) {
  const next = { ...draft, sub2apiBaseUrl: baseUrl };
  if (sameSub2ApiTarget(draft.sub2apiBaseUrl, baseUrl)) return next;
  return {
    ...next,
    sub2apiAdminKey: "",
    sub2apiGroupIds: "",
    sub2apiProxyId: "",
    sub2apiMonitorEnabled: false,
  };
}

export function canReuseSub2ApiKey(draft) {
  return draft.sub2apiKeyConfigured && !draft.clearSub2apiKey
    && sameSub2ApiTarget(draft.savedSub2apiBaseUrl, draft.sub2apiBaseUrl);
}

function parseOptionalJson(value, label) {
  if (!String(value || "").trim()) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label}必须是有效的 JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  return parsed;
}

export function buildSmsPriceSelection(draft) {
  const apiKey = String(draft.smsApiKey || "").trim();
  if (!apiKey) return { source: "default" };
  return {
    source: "personal",
    config: {
      providerId: "smsbower",
      config: { ...parseOptionalJson(draft.smsConfig, "短信配置"), apiKey },
    },
  };
}

export function buildSettingsPayload(draft) {
  const mailHeaders = parseOptionalJson(draft.mailHeaders, "邮件请求头");
  const mailRetrieval = normalizeMailRetrievalConfig({
    detailUrl: draft.mailDetailUrl,
    messagesPath: draft.mailMessagesPath,
  });
  const parsedSmsConfig = parseOptionalJson(draft.smsConfig, "短信配置");
  const smsConfig = draft.smsApiKey?.trim()
    ? { ...(parsedSmsConfig || {}), apiKey: draft.smsApiKey.trim() }
    : parsedSmsConfig;
  const mail = {
    method: draft.mailMethod,
    url: draft.mailUrl.trim(),
    ...mailRetrieval,
    ...(Object.hasOwn(draft, "mailDetailUrl") ? { detailUrl: mailRetrieval.detailUrl || "" } : {}),
    ...(Object.hasOwn(draft, "mailMessagesPath") ? { messagesPath: mailRetrieval.messagesPath || "" } : {}),
  };
  if (draft.clearMailHeaders) mail.headers = null;
  else if (mailHeaders !== undefined) mail.headers = mailHeaders;

  const sms = { providerId: draft.smsProviderId.trim() };
  if (draft.clearSmsConfig) sms.config = null;
  else if (smsConfig !== undefined) sms.config = smsConfig;

  const sub2api = {
    baseUrl: draft.sub2apiBaseUrl.trim() ? normalizeSub2ApiTarget(draft.sub2apiBaseUrl) : "",
    groupIds: String(draft.sub2apiGroupIds || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    proxyId: draft.sub2apiProxyId.trim(),
    concurrency: draft.sub2apiConcurrency === "" ? "" : Number(draft.sub2apiConcurrency),
    loadFactor: draft.sub2apiLoadFactor === "" ? "" : Number(draft.sub2apiLoadFactor),
    priority: draft.sub2apiPriority === "" ? "" : Number(draft.sub2apiPriority),
    modelWhitelist: draft.sub2apiModelWhitelist.trim(),
    codexFingerprintMode: draft.sub2apiFingerprintMode,
    monitorEnabled: Boolean(draft.sub2apiMonitorEnabled && !draft.clearSub2apiKey),
  };
  if (draft.clearSub2apiKey) sub2api.adminApiKey = null;
  else if (draft.sub2apiAdminKey.trim()) {
    if (!sub2api.baseUrl) throw new Error("保存 Sub2API 管理密钥前请填写目标地址");
    sub2api.adminApiKey = draft.sub2apiAdminKey.trim();
  } else if (draft.sub2apiKeyConfigured && !canReuseSub2ApiKey(draft)) {
    throw new Error("Sub2API 地址已更改，请重新填写管理密钥或明确清除原密钥");
  }

  return {
    limits: draft.limits,
    fingerprint: {
      mode: draft.fingerprintMode,
      fixedProfile: draft.fingerprintFixedProfile,
      disabledProfiles: [...new Set(draft.fingerprintDisabledProfiles || [])],
    },
    integrations: {
      mail,
      sms,
      sub2api,
      proxyEnabled: Boolean(draft.proxyEnabled),
      ...(draft.clearProxyUrl
        ? { proxyUrl: null }
        : draft.proxyUrl.trim()
          ? { proxyUrl: normalizeProxyPoolText(draft.proxyUrl) }
          : {}),
    },
  };
}

export function settingsDraftSignature(draft) {
  return JSON.stringify(draft);
}

export function countConfiguredSecrets(draft) {
  if (!draft) return 0;
  return [
    draft.mailConfigured && !draft.clearMailHeaders,
    draft.smsConfigured && !draft.clearSmsConfig,
    canReuseSub2ApiKey(draft),
    draft.proxyUrlConfigured && !draft.clearProxyUrl,
  ].filter(Boolean).length;
}

export function settingsSectionById(sectionId) {
  return SETTINGS_SECTIONS.find((section) => section.id === sectionId) || SETTINGS_SECTIONS[0];
}
