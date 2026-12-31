import { normalizeProxyPoolText } from "../../../../shared/proxy-pool.mjs";
import { normalizeMailRetrievalConfig } from "../../../../shared/mail-retrieval.mjs";

export const SMS_PROVIDER_EXTERNAL_LINKS = Object.freeze({
  luban: {
    href: "https://lubansms.com/",
    label: "点击获取 API 密钥",
  },
  smsbower: {
    href: "https://smsbower.app/cabinet/profile",
    label: "点击获取 API 密钥",
  },
});

export const DEFAULT_MONITOR_STATUS = Object.freeze({
  configured: false,
  enabled: false,
  running: false,
  lastCheckAt: null,
  nextCheckAt: null,
  lastError: null,
  lastResult: null,
  intervalMinutes: 5,
});

export function proxyOverride(value) {
  const proxyUrl = normalizeProxyPoolText(value);
  return { proxyUrl: proxyUrl || null };
}

export function normalizeMailRequestSettings(value) {
  const stored = value && typeof value === "object" ? value : {};
  let headersText = typeof stored.headersText === "string" ? stored.headersText : "";
  if (!headersText && stored.headers && typeof stored.headers === "object" && !Array.isArray(stored.headers)) {
    headersText = JSON.stringify(stored.headers, null, 2);
  }
  return {
    method: String(stored.method || "GET").toUpperCase() === "POST" ? "POST" : "GET",
    url: typeof stored.url === "string" ? stored.url.trim() : "",
    headersText: headersText.trim() || "{}",
    detailUrl: typeof stored.detailUrl === "string" ? stored.detailUrl.trim() : "",
    messagesPath: typeof stored.messagesPath === "string" ? stored.messagesPath.trim() : "",
  };
}

export function buildMailRequestConfig(settings) {
  const normalized = normalizeMailRequestSettings(settings);
  let headers;
  try {
    headers = JSON.parse(normalized.headersText || "{}");
  } catch {
    throw new Error("请求头必须是有效的 JSON 对象");
  }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error('请求头必须是 JSON 对象，例如 {"Authorization":"Bearer ..."}');
  }
  if (normalized.url || normalized.method === "POST") {
    try {
      const parsedUrl = new URL(normalized.url);
      if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error();
    } catch {
      throw new Error("请填写有效的 HTTP 或 HTTPS 请求 URL");
    }
  }
  const retrieval = normalizeMailRetrievalConfig(normalized);
  return {
    method: normalized.method,
    url: normalized.url,
    headers,
    ...retrieval,
  };
}

export function formatMailRequestSummary(settings) {
  try {
    const config = buildMailRequestConfig(settings);
    const headerCount = Object.keys(config.headers).length;
    const flow = config.detailUrl
      ? `列表${config.messagesPath || "自动识别"} · 正文模板`
      : "直接取码";
    return `${config.method} · ${flow} · ${headerCount} 个请求头`;
  } catch {
    return "配置需要检查";
  }
}

export function normalizeSub2ApiSettings(value) {
  const stored = value && typeof value === "object" ? value : {};
  const rawGroupIds = Array.isArray(stored.groupIds)
    ? stored.groupIds
    : String(stored.groupId || "").trim()
      ? [stored.groupId]
      : [];
  return {
    baseUrl: String(stored.baseUrl || ""),
    adminApiKey: String(stored.adminApiKey || ""),
    groupIds: [...new Set(rawGroupIds.map((id) => String(id).trim()).filter(Boolean))],
    proxyId: String(stored.proxyId || ""),
    concurrency: String(stored.concurrency ?? ""),
    loadFactor: String(stored.loadFactor ?? ""),
    priority: String(stored.priority ?? ""),
    modelWhitelist: String(stored.modelWhitelist || ""),
    codexFingerprintMode: ["off", "device", "session", "full"].includes(stored.codexFingerprintMode)
      ? stored.codexFingerprintMode
      : "session",
  };
}

export function withSmsProviderDefaults(definitions, settings) {
  const configs = { ...(settings?.configs || {}) };
  for (const provider of Array.isArray(definitions) ? definitions : []) {
    const current = { ...(configs[provider.id] || {}) };
    for (const field of provider.fields || []) {
      if (!String(current[field.key] || "").trim() && field.defaultValue) {
        current[field.key] = field.defaultValue;
      }
    }
    configs[provider.id] = current;
  }
  const selectedProviderId = definitions?.some((provider) => provider.id === settings?.selectedProviderId)
    ? settings.selectedProviderId
    : definitions?.[0]?.id || settings?.selectedProviderId || "luban";
  return { selectedProviderId, configs };
}

// SMSBower 的国家和最高价格必须来自同一次价格/库存查询；仅有默认国家
// 或旧的 maxPrice 都不能视为可用配置。
export function hasSmsBowerPriceSnapshot(config) {
  if (normalizeSmsBowerRoutes(config).length) return true;
  const country = String(config?.country || "").trim();
  const maxPrice = String(config?.maxPrice || "").trim();
  return /^\d{1,5}$/.test(country)
    && /^\d+(?:\.\d{1,6})?$/.test(maxPrice)
    && Number.isFinite(Number(maxPrice))
    && Number(maxPrice) > 0;
}

export function normalizeSmsBowerRoutes(config) {
  const value = config && typeof config === "object" ? config : {};
  const routes = Array.isArray(value.routes) ? value.routes : [];
  const source = routes.length ? routes : (value.country && value.maxPrice ? [value] : []);
  const seen = new Set();
  return source.map((route, index) => {
    const country = String(route?.country || "").trim();
    const maxPrice = String(route?.maxPrice ?? route?.price ?? "").trim();
    const minPrice = String(route?.minPrice ?? "").trim();
    return {
      country,
      countryLabel: String(route?.countryLabel || route?.title || "").trim(),
      minPrice,
      maxPrice,
      priority: Number.isFinite(Number(route?.priority)) ? Number(route.priority) : index + 1,
      enabled: route?.enabled !== false,
    };
  }).filter((route) => route.enabled && /^\d{1,5}$/.test(route.country)
    && /^\d+(?:\.\d{1,6})?$/.test(route.maxPrice)
    && Number(route.maxPrice) > 0)
    .sort((left, right) => left.priority - right.priority)
    .filter((route) => {
      const key = smsBowerRouteKey(route);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((route, index) => ({ ...route, priority: index + 1 }));
}

export function smsBowerRouteKey(option) {
  const price = String(option?.maxPrice ?? option?.price ?? "").trim();
  return `${String(option?.country || "").trim()}|${price && Number.isFinite(Number(price)) ? Number(price) : price}`;
}

export function inspectCustomSmsEntries(value) {
  const lines = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { count: 0, error: "请粘贴至少一条手机号和接码 API" };
  if (lines.length > 500) return { count: 0, error: "自定义接码一次最多导入 500 条" };
  const phones = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    const delimiterAt = lines[index].indexOf("----");
    if (delimiterAt < 0) return { count: 0, error: `第 ${index + 1} 行格式错误，请使用 手机号----接码API` };
    const phone = lines[index].slice(0, delimiterAt).trim();
    const apiUrl = lines[index].slice(delimiterAt + 4).trim();
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      return { count: 0, error: `第 ${index + 1} 行手机号必须使用 +861871291167 这种国际格式` };
    }
    try {
      const parsed = new URL(apiUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("invalid protocol");
    } catch {
      return { count: 0, error: `第 ${index + 1} 行接码 API 必须是有效的 HTTP 或 HTTPS 地址` };
    }
    phones.add(phone);
  }
  return { count: phones.size, error: "" };
}

export function resolveSmsProvider(definitions, settings) {
  const normalized = withSmsProviderDefaults(definitions, settings || {});
  const definition = (definitions || []).find((provider) => provider.id === normalized.selectedProviderId);
  const config = definition ? normalized.configs[definition.id] || {} : {};
  const requiredFieldsReady = Boolean(definition) && (definition.fields || []).every((field) => (
    field.required === false
      || String(config[field.key] || "").trim()
  ));
  const customEntries = definition?.id === "custom"
    ? inspectCustomSmsEntries(config.entries)
    : null;
  const priceSnapshotReady = definition?.id === "smsbower"
    ? hasSmsBowerPriceSnapshot(config)
    : true;
  const ready = requiredFieldsReady && priceSnapshotReady && !customEntries?.error;
  const summary = definition?.id === "custom"
    ? (customEntries?.count ? `${customEntries.count} 个号码` : "")
    : definition
      ? (definition.fields || [])
        .filter((field) => field.summary || field.summaryKey)
        .map((field) => config[field.summaryKey || field.key])
        .filter(Boolean)
        .join(" / ")
      : "";
  return {
    id: definition?.id || "",
    name: definition?.name || "",
    definition,
    config,
    ready,
    summary,
    customEntries,
    priceSnapshotReady,
  };
}

export function formatSub2ApiProxy(proxy) {
  const protocol = String(proxy?.protocol || "http").replace(/:\/\/$/, "");
  const host = String(proxy?.host || "");
  const port = proxy?.port ? `:${proxy.port}` : "";
  const endpoint = host ? `${protocol}://${host}${port}` : "地址未知";
  const ip = String(proxy?.ipAddress || "").trim();
  return `${proxy?.name || `代理 ${proxy?.id}`} | ${endpoint}${ip ? ` | 出口 IP：${ip}` : ""}`;
}

export function normalizeMonitorStatus(value) {
  return { ...DEFAULT_MONITOR_STATUS, ...(value && typeof value === "object" ? value : {}) };
}
