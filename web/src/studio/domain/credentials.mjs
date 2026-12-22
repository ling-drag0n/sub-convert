// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { lineNumberAtOffset, maskJsonRanges, redactMessage, scanJsonDocuments } from "../lib/input-text.mjs";
const SESSION_FORMATS = [{
  value: "sub2api",
  label: "sub2api"
}, {
  value: "claude-code",
  label: "Claude Code"
}, {
  value: "claude-session",
  label: "Claude Session"
}, {
  value: "anthropic-api",
  label: "Anthropic API"
}, {
  value: "cpa",
  label: "CPA"
}, {
  value: "cockpit",
  label: "Cockpit"
}, {
  value: "9router",
  label: "9router"
}, {
  value: "codex",
  label: "Codex"
}, {
  value: "axonhub",
  label: "AxonHub"
}, {
  value: "codexmanager",
  label: "Codex-Manager"
}, {
  value: "session",
  label: "Session"
}, {
  value: "portable",
  label: "通用凭据"
}];
const FORMAT_LABELS = Object.fromEntries(SESSION_FORMATS.map(e => [e.value, e.label]));
const MISSING_REFRESH_TOKEN = "__missing_refresh_token__";
const OPENAI_FORMATS = new Set(["cpa", "cockpit", "9router", "codex", "axonhub", "codexmanager", "session"]);
const SINGLE_ACCOUNT_FORMATS = new Set(["claude-code", "claude-session", "anthropic-api"]);
const KNOWN_FORMATS = new Set(SESSION_FORMATS.map(e => e.value));
const MAX_FILENAME_BYTES = 255;
const WINDOWS_RESERVED_FILENAME = /^(?:con|prn|aux|nul|com[1-9\u00B9\u00B2\u00B3]|lpt[1-9\u00B9\u00B2\u00B3])(?:\.|$)/iu;
const utf8Encoder = new TextEncoder();
const CREDENTIAL_FILE_EXTENSION = /\.(?:json|jsonl|ndjson|txt)$/i;
const CREDENTIAL_MIME_TYPES = new Set(["application/json", "application/jsonl", "application/x-ndjson", "text/json", "text/plain"]);
function isCredentialFilename(filename) {
  return typeof filename == "string" && CREDENTIAL_FILE_EXTENSION.test(filename.trim());
}
function isCredentialFile(file) {
  if (!file || typeof file != "object") return false;
  const t = typeof file.name == "string" ? file.name.trim() : "";
  if (isCredentialFilename(t)) return true;
  if (/\.[^./\\]+$/.test(t)) return false;
  const n = typeof file.type == "string" ? file.type.trim().toLowerCase() : "";
  return CREDENTIAL_MIME_TYPES.has(n);
}
function isRecordObject(value) {
  return !!value && typeof value == "object" && !Array.isArray(value);
}
function isWebSessionBundle(value) {
  return value?.type === "chatgpt-web-session" || value?.authorization_mode === "web"
    || value?.authorizationMode === "web";
}
function firstNonEmptyString(...e) {
  for (const t of e) if (typeof t == "string" && t.trim() !== "") return t.trim();
}
function decodeBase64Url(value) {
  const t = value.replace(/-/g, "+").replace(/_/g, "/"),
    n = t.padEnd(Math.ceil(t.length / 4) * 4, "="),
    o = atob(n),
    i = Uint8Array.from(o, a => a.charCodeAt(0));
  return new TextDecoder().decode(i);
}
function encodeBase64Url(bytes) {
  let t = "";
  for (let n = 0; n < bytes.length; n += 32768) t += String.fromCharCode(...bytes.subarray(n, n + 32768));
  return btoa(t).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function encodeJwtPart(value) {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}
function decodeJwtClaims(token) {
  if (typeof token != "string" || token.trim() === "") return;
  const t = token.split(".");
  if (!(t.length < 2)) try {
    return JSON.parse(decodeBase64Url(t[1]));
  } catch {
    return;
  }
}
function openAiAuthClaims(claims) {
  if (!isRecordObject(claims)) return {};
  const t = claims["https://api.openai.com/auth"];
  return isRecordObject(t) ? t : {};
}
function openAiProfileClaims(claims) {
  if (!isRecordObject(claims)) return {};
  const t = claims["https://api.openai.com/profile"];
  return isRecordObject(t) ? t : {};
}
function normalizeIsoDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const t = typeof value == "number" ? value : typeof value == "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  if (Number.isFinite(t)) {
    const o = t > 1e11 ? t : t * 1e3,
      i = new Date(o);
    return Number.isNaN(i.getTime()) ? undefined : i.toISOString();
  }
  if (typeof value != "string" || value.trim() === "") return;
  const n = new Date(value);
  return Number.isNaN(n.getTime()) ? undefined : n.toISOString();
}
function normalizeEpochDate(value) {
  const t = Number(value);
  if (!(!Number.isFinite(t) || t <= 0)) return normalizeIsoDate(t);
}
function epochSeconds(value) {
  if (value == null || value === "") return 0;
  const t = Number(value);
  if (Number.isFinite(t)) return Math.trunc(t > 1e11 ? t / 1e3 : t);
  const n = Date.parse(String(value));
  return Number.isFinite(n) ? Math.trunc(n / 1e3) : 0;
}
function createSyntheticIdentityMetadata(email, accountId, plan, userId, expiresAt) {
  if (!accountId) return;
  const a = Math.trunc(Date.now() / 1e3),
    s = {
      chatgpt_account_id: accountId
    };
  plan && (s.chatgpt_plan_type = plan);
  userId && (s.chatgpt_user_id = userId, s.user_id = userId);
  const c = {
    iat: a,
    exp: epochSeconds(expiresAt) || a + 2160 * 60 * 60,
    "https://api.openai.com/auth": s
  };
  email && (c.email = email);
  return `${encodeJwtPart({
    alg: "none",
    typ: "JWT",
    synthetic: true
  })}.${encodeJwtPart(c)}.synthetic`;
}
function remainingLifetimeSeconds(expiresAt, now = new Date()) {
  if (!expiresAt) return;
  const n = new Date(expiresAt).getTime();
  if (!Number.isNaN(n)) return Math.max(0, Math.floor((n - now.getTime()) / 1e3));
}
function compactObject(e, {
  preserveEmptyStrings: t = false
} = {}) {
  if (Array.isArray(e)) return e.map(n => compactObject(n, {
    preserveEmptyStrings: t
  })).filter(n => n !== undefined);
  if (isRecordObject(e)) {
    const n = Object.entries(e).map(([o, i]) => [o, compactObject(i, {
      preserveEmptyStrings: t
    })]).filter(([, o]) => o !== undefined);
    return n.length ? Object.fromEntries(n) : undefined;
  }
  if (!(e == null || !t && e === "")) return e;
}
function normalizePlanName(value) {
  if (typeof value == "string") return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
function firstPresentValue(...e) {
  for (const t of e) if (t != null && t !== "") return t;
}
function credentialFingerprint(value) {
  const t = String(value ?? "");
  let n = 2166136261,
    o = 2654435769;
  for (let i = 0; i < t.length; i += 1) {
    const a = t.charCodeAt(i);
    n = Math.imul(n ^ a, 16777619);
    o = Math.imul(o ^ a, 2246822507);
  }
  return `${(n >>> 0).toString(36)}${(o >>> 0).toString(36)}`;
}
function normalizeScopes(...e) {
  const t = e.flatMap(n => Array.isArray(n) ? n : typeof n == "string" ? n.split(/[\s,]+/) : []).map(n => String(n).trim()).filter(Boolean);
  return [...new Set(t)];
}
function extractCredentialFields(input) {
  const t = isRecordObject(input?.claudeAiOauth) ? input.claudeAiOauth : {},
    n = isRecordObject(input?.credentials) ? input.credentials : {},
    o = isRecordObject(input?.tokens) ? input.tokens : {},
    i = isRecordObject(input?.token) ? input.token : {},
    a = firstNonEmptyString(input?.code),
    s = /^sk-ant-sid\d*-/i.test(a || "") ? a : undefined;
  return {
    accessToken: firstNonEmptyString(input?.accessToken, input?.access_token, input?.CLAUDE_CODE_OAUTH_TOKEN, t.accessToken, t.access_token, o.accessToken, o.access_token, i.accessToken, i.access_token, n.accessToken, n.access_token),
    refreshToken: firstNonEmptyString(input?.refreshToken, input?.refresh_token, t.refreshToken, t.refresh_token, o.refreshToken, o.refresh_token, i.refreshToken, i.refresh_token, n.refreshToken, n.refresh_token),
    clientId: firstNonEmptyString(input?.clientId, input?.client_id, input?.oauthClientId, input?.oauth_client_id, t.clientId, t.client_id, o.clientId, o.client_id, i.clientId, i.client_id, n.clientId, n.client_id),
    idToken: firstNonEmptyString(input?.idToken, input?.id_token, o.idToken, o.id_token, n.idToken, n.id_token),
    apiKey: firstNonEmptyString(input?.apiKey, input?.api_key, input?.ANTHROPIC_API_KEY, n.apiKey, n.api_key),
    sessionKey: firstNonEmptyString(input?.sessionKey, input?.session_key, n.sessionKey, n.session_key, s),
    sessionToken: firstNonEmptyString(input?.sessionToken, input?.session_token, o.sessionToken, o.session_token, n.session_token),
    tokenType: firstNonEmptyString(input?.tokenType, input?.token_type, t.tokenType, t.token_type, n.tokenType, n.token_type),
    expiresAt: firstPresentValue(t.expiresAt, t.expires_at, n.expiresAt, n.expires_at, input?.expiresAt, input?.expires_at, input?.expires, input?.expired),
    scopes: normalizeScopes(t.scopes, t.scope, input?.scopes, input?.scope, n.scopes, n.scope)
  };
}
function normalizeProvider(value) {
  const t = typeof value == "string" ? value.trim().toLowerCase() : "";
  if (["anthropic", "claude", "claude-ai", "claude_ai", "claude-code", "claude-console"].includes(t)) return "anthropic";
  if (["openai", "chatgpt", "codex"].includes(t)) return "openai";
}
function detectProvider(input, credentials = extractCredentialFields(input)) {
  if (!isRecordObject(input)) return "openai";
  const n = firstNonEmptyString(input.platform, input.provider);
  return n ? normalizeProvider(n) || "unknown" : isRecordObject(input.claudeAiOauth) || [credentials.accessToken, credentials.refreshToken, credentials.apiKey, credentials.sessionKey].filter(Boolean).some(i => /^sk-ant-/i.test(i)) || input.org_uuid || input.organization_uuid || input.account_uuid || input.email_address || input.credentials?.org_uuid || input.credentials?.account_uuid || input.extra?.org_uuid ? "anthropic" : "openai";
}
function normalizeAccountType(value) {
  const t = typeof value == "string" ? value.trim().toLowerCase().replace(/_/g, "-") : "";
  if (t === "oauth") return "oauth";
  if (["setup-token", "setuptoken", "setup", "oauth-token"].includes(t)) return "setup-token";
  if (["apikey", "api-key"].includes(t)) return "apikey";
  if (["session-key", "sessionkey", "cookie"].includes(t)) return "session-key";
}
function detectAccountType(input, provider, credentials) {
  const o = normalizeAccountType(firstNonEmptyString(input.type, input.authType, input.auth_type));
  return o || (credentials.sessionKey ? "session-key" : credentials.apiKey ? "apikey" : provider === "anthropic" && credentials.accessToken && !credentials.refreshToken ? "setup-token" : "oauth");
}
function detectSourceFormat(input) {
  if (!isRecordObject(input)) return "unknown";
  const t = extractCredentialFields(input),
    n = detectProvider(input, t);
  return input.format === "session-studio-credentials" ? "portable" : isRecordObject(input.claudeAiOauth) ? "claude-code" : String(input.platform || "").toLowerCase() === "claude-console" && t.apiKey ? "claude-console" : ["openai", "anthropic"].includes(String(input.platform || "").toLowerCase()) && input.type && isRecordObject(input.credentials) ? "sub2api" : n === "anthropic" && t.sessionKey ? "claude-session" : n === "anthropic" && t.apiKey ? "anthropic-api" : n === "anthropic" && t.accessToken ? input.kind || input.authType ? "claude-relay" : "claude-oauth" : input.provider === "codex" && (input.authType === "oauth" || input.accessToken) ? "9router" : isRecordObject(input.meta) && isRecordObject(input.tokens) ? "codexmanager" : input.auth_mode && isRecordObject(input.tokens) ? Object.hasOwn(input, "OPENAI_API_KEY") ? "codex" : input.axonhub_note || input.axonhub_refresh_token_placeholder ? "axonhub" : "codex" : input.type === "codex" && input.access_token ? input.account_note !== undefined ? "cockpit" : "cpa" : input.accessToken || input.sessionToken || isRecordObject(input.user) || isRecordObject(input.account) ? "session" : input.access_token ? "cpa" : "unknown";
}
function parseSessionInput(input, sourceName = "pasted-json") {
  const n = [],
    o = new WeakSet();
  function i(a, s, inheritedProxies = []) {
    if (!isRecordObject(a) && !Array.isArray(a)) return;
    if (Array.isArray(a)) {
      a.forEach((u, d) => i(u, `${s}[${d}]`, inheritedProxies));
      return;
    }
    if (o.has(a)) return;
    o.add(a);
    const proxies = Array.isArray(a.proxies) ? a.proxies.filter(isRecordObject) : inheritedProxies;
    const c = extractCredentialFields(a);
    if (isWebSessionBundle(a) || c.accessToken || c.apiKey || c.sessionKey) {
      n.push({
        value: a,
        sourceName: sourceName,
        proxies,
        path: s
      });
      return;
    }
    for (const [u, d] of Object.entries(a)) ["proxies", "accessToken", "access_token", "apiKey", "api_key", "sessionKey", "session_key", "sessionToken", "session_token"].includes(u) || i(d, `${s}.${u}`, proxies);
  }
  i(input, "$");
  return n;
}
function parseBareCredential(input) {
  if (typeof input != "string") return;
  let t = input.trim();
  if (!t) return;
  const n = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
  let o;
  if (n ? (o = n[1].toLowerCase(), t = n[2].trim().replace(/^(['"])(.*)\1$/, "$2")) : t = t.replace(/^(['"])(.*)\1$/, "$2"), o && ["sessionkey", "session_key"].includes(o) && /^sk-ant-sid\d*-/i.test(t)) return {
    provider: "anthropic",
    type: "session-key",
    sessionKey: t
  };
  if (o && ["anthropic_api_key", "api_key", "apikey"].includes(o) && /^sk-ant-/i.test(t)) return {
    provider: "anthropic",
    type: "apikey",
    api_key: t
  };
  if (o && ["claude_code_oauth_token", "access_token", "accesstoken"].includes(o) && /^sk-ant-/i.test(t)) return {
    provider: "anthropic",
    type: "setup-token",
    access_token: t
  };
  if (/^sk-ant-sid\d*-/i.test(t)) return {
    provider: "anthropic",
    type: "session-key",
    sessionKey: t
  };
  if (/^sk-ant-api/i.test(t)) return {
    provider: "anthropic",
    type: "apikey",
    api_key: t
  };
  if (/^sk-ant-oat/i.test(t)) return {
    provider: "anthropic",
    type: "setup-token",
    access_token: t
  };
}
function parseCredentialDocuments(input) {
  if (typeof input != "string" || input.trim() === "") return {
    entries: [],
    issues: []
  };
  const t = input.replace(/^\uFEFF/, "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const n = JSON.parse(t);
    if (typeof n == "string") {
      const o = parseBareCredential(n);
      if (o) return {
        entries: [{
          value: o,
          path: "$"
        }],
        issues: []
      };
    }
    return {
      entries: [{
        value: n,
        path: "$"
      }],
      issues: []
    };
  } catch {
    const n = scanJsonDocuments(t).filter(u => parseSessionInput(u.value).length > 0),
      o = n.map((u, d) => ({
        value: u.value,
        path: `$line[${lineNumberAtOffset(t, u.start)}].json[${d}]`
      })),
      i = new Set();
    n.forEach(u => {
      const d = lineNumberAtOffset(t, u.start),
        f = lineNumberAtOffset(t, Math.max(u.start, u.end - 1));
      for (let p = d; p <= f; p += 1) i.add(p);
    });
    const s = maskJsonRanges(t, n).split(/\r?\n/).map((u, d) => ({
        value: u.trim(),
        lineIndex: d
      })).filter(u => u.value),
      c = [];
    if (s.forEach(({
      value: u,
      lineIndex: d
    }) => {
      const f = parseBareCredential(u);
      f ? o.push({
        value: f,
        path: `$line[${d}]`
      }) : i.has(d) || c.push({
        path: `$line[${d}]`,
        reason: "该行不是 JSON 或 Claude 凭据"
      });
    }), o.length) return {
      entries: o,
      issues: c
    };
    throw new Error("JSON 解析失败：未识别到完整的 JSON 文档或 Claude 凭据");
  }
}
function normalizeCredentialRecord(input, source = {}) {
  if (!isRecordObject(input)) throw new Error("账号记录不是 JSON 对象");
  if (isWebSessionBundle(input)) throw new Error("Web Session 请使用原始结果下载，格式转换仅处理 OAuth 凭据");
  const n = extractCredentialFields(input),
    {
      accessToken: o,
      refreshToken: i,
      clientId: a,
      idToken: s,
      apiKey: c,
      sessionKey: u,
      sessionToken: d,
      scopes: f
    } = n;
  if (!o && !c && !u) throw new Error("缺少可识别凭据（access token / API key / sessionKey）");
  const p = detectProvider(input, n);
  if (p === "unknown") throw new Error("未识别的服务商；当前支持 OpenAI 与 Anthropic");
  const g = detectAccountType(input, p, n),
    h = p === "openai" ? decodeJwtClaims(o) : undefined,
    b = p === "openai" ? decodeJwtClaims(s) : undefined,
    m = openAiAuthClaims(h),
    _ = openAiAuthClaims(b),
    y = openAiProfileClaims(h),
    S = firstNonEmptyString(input.user?.email, input.account?.email, input.account?.email_address, input.email, input.email_address, input.credentials?.email, input.credentials?.email_address, input.extra?.email, input.extra?.email_address, input.providerSpecificData?.email, input.meta?.email, y.email, b?.email, h?.email, input.meta?.label?.includes("@") ? input.meta.label : undefined),
    w = firstNonEmptyString(input.account_uuid, input.account?.uuid, input.credentials?.account_uuid, input.extra?.account_uuid, input.account?.id, input.account_id, input.accountId, input.chatgptAccountId, input.chatgpt_account_id, input.tokens?.accountId, input.tokens?.account_id, input.tokens?.chatgptAccountId, input.tokens?.chatgpt_account_id, input.meta?.chatgptAccountId, input.meta?.chatgpt_account_id, input.providerSpecificData?.chatgptAccountId, input.providerSpecificData?.chatgpt_account_id, input.credentials?.chatgpt_account_id, m.chatgpt_account_id, _.chatgpt_account_id, input.provider === "codex" ? input.id : undefined),
    x = firstNonEmptyString(input.extra?.crs_account_id, input.source?.id, input.source_id, input.kind || ["claude", "claude-console"].includes(String(input.platform || "").toLowerCase()) ? input.id : undefined),
    C = firstNonEmptyString(input.organizationId, input.organization_id, input.organization_uuid, input.org_uuid, input.organization?.uuid, input.credentials?.organization_id, input.credentials?.organization_uuid, input.credentials?.org_uuid, input.extra?.organization_id, input.extra?.organization_uuid, input.extra?.org_uuid),
    q = firstNonEmptyString(input.account?.workspaceId, input.account?.workspace_id, input.workspaceId, input.workspace_id, input.meta?.workspaceId, input.meta?.workspace_id, input.providerSpecificData?.workspaceId, input.providerSpecificData?.workspace_id, input.credentials?.workspace_id, h?.workspace_id, b?.workspace_id),
    L = firstNonEmptyString(input.user?.id, input.user_id, input.chatgptUserId, input.chatgpt_user_id, input.providerSpecificData?.chatgptUserId, input.providerSpecificData?.chatgpt_user_id, input.credentials?.chatgpt_user_id, m.chatgpt_user_id, m.user_id, _.chatgpt_user_id, _.user_id),
    k = firstNonEmptyString(input.account?.planType, input.account?.plan_type, input.planType, input.plan_type, input.chatgpt_plan_type, input.providerSpecificData?.chatgptPlanType, input.providerSpecificData?.chatgpt_plan_type, input.credentials?.plan_type, m.chatgpt_plan_type, _.chatgpt_plan_type),
    E = Number.isFinite(Number(h?.exp)) ? Math.trunc(Number(h.exp)) : epochSeconds(n.expiresAt) || undefined,
    H = firstNonEmptyString(normalizeEpochDate(h?.exp), normalizeIsoDate(n.expiresAt)),
    ie = firstNonEmptyString(normalizeIsoDate(input.account_expires_at), ["openai", "anthropic"].includes(String(input.platform || "").toLowerCase()) && input.type && isRecordObject(input.credentials) ? normalizeIsoDate(input.expires_at) : undefined),
    j = firstNonEmptyString(source.sourceName, "pasted-json"),
    se = firstNonEmptyString(input.name, input.meta?.label, S, w, j, p === "anthropic" ? "Claude Account" : "OpenAI Account"),
    Z = p === "openai" && !s ? createSyntheticIdentityMetadata(S, w, k, L, H) : undefined,
    W = firstNonEmptyString(w, S?.toLowerCase(), o, c, u, "account");
  return {
    uid: `${p}:${credentialFingerprint(JSON.stringify([j, source.sourcePath || "$", g, W]))}`,
    sourceName: j,
    sourcePath: source.sourcePath || "$",
    sourceFormat: detectSourceFormat(input),
    provider: p,
    accountType: g,
    email: S,
    name: se,
    accountId: w,
    sourceAccountId: x,
    organizationId: C,
    chatgptAccountId: w,
    workspaceId: q,
    userId: L,
    planType: k,
    accessToken: o,
    refreshToken: i,
    clientId: a,
    idToken: firstNonEmptyString(s, Z),
    inputIdToken: s,
    syntheticIdToken: !!Z,
    apiKey: c,
    sessionKey: u,
    sessionToken: d,
    tokenType: firstNonEmptyString(n.tokenType, o ? "Bearer" : undefined),
    scopes: f,
    expiresAt: H,
    accountExpiresAt: ie,
    accessTokenExpiresAt: E,
    disabled: !!input.disabled,
    priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : undefined,
    isActive: typeof input.isActive == "boolean" ? input.isActive : !input.disabled,
    createdAt: normalizeIsoDate(input.createdAt),
    updatedAt: normalizeIsoDate(input.updatedAt),
    note: firstNonEmptyString(input.account_note, input.accountInfo, input.account_info, input.note, input.notes, input.remark, input.meta?.note),
    proxies: source.proxies || [],
    raw: input
  };
}
function parseSessionCredentials(input, sourceName = "pasted-json") {
  const n = [],
    o = parseCredentialDocuments(input),
    i = o.issues.map(s => ({
      sourceName: sourceName,
      ...s
    })),
    a = o.entries.map(s => s.value);
  o.entries.forEach(s => {
    const c = parseSessionInput(s.value, sourceName);
    if (!c.length) {
      i.push({
        sourceName: sourceName,
        path: s.path,
        reason: "未识别到账号凭据"
      });
      return;
    }
    c.forEach(u => {
      const d = s.path === "$" ? u.path : u.path === "$" ? s.path : `${s.path}${u.path.slice(1)}`;
      try {
        n.push(normalizeCredentialRecord(u.value, {
          sourceName: u.sourceName,
          sourcePath: d,
          proxies: u.proxies,
        }));
      } catch (f) {
        i.push({
          sourceName: u.sourceName,
          path: d,
          reason: f instanceof Error ? f.message : "账号转换失败"
        });
      }
    });
  });
  return {
    records: deduplicateCredentials(n),
    issues: i,
    documents: a
  };
}
function deduplicateCredentials(records) {
  const t = new Map();
  records.forEach(n => {
    const o = n.provider || "openai",
      i = ["apikey", "session-key", "setup-token"].includes(n.accountType) ? firstNonEmptyString(n.apiKey, n.sessionKey, n.accessToken) : undefined,
      a = [n.accountId, n.organizationId, n.email?.toLowerCase(), i].filter(Boolean),
      s = firstNonEmptyString(n.accessToken, n.apiKey, n.sessionKey, n.uid),
      c = `${o}|${n.accountType || "oauth"}|${a.length ? a.join("|") : s}`;
    t.has(c) || t.set(c, n);
  });
  return [...t.values()];
}
function exportTimestamp(value) {
  return normalizeIsoDate(value || new Date());
}
function canConvertCredential(record, format) {
  return !record || !format ? false : format === "portable" ? !!(record.accessToken || record.apiKey || record.sessionKey) : format === "sub2api" ? record.accountType !== "session-key" && !!(record.accessToken || record.apiKey) : format === "claude-code" ? record.provider === "anthropic" && ["oauth", "setup-token"].includes(record.accountType) && !!record.accessToken : format === "claude-session" ? record.provider === "anthropic" && !!record.sessionKey : format === "anthropic-api" ? record.provider === "anthropic" && !!record.apiKey : OPENAI_FORMATS.has(format) ? record.provider === "openai" && !!record.accessToken : false;
}
function requiresSingleAccountFile(format) {
  return SINGLE_ACCOUNT_FORMATS.has(format);
}
function canConvertSelection(records, format) {
  return Array.isArray(records)
    && KNOWN_FORMATS.has(format)
    && records.every(record => canConvertCredential(record, format));
}
function chooseCompatibleFormat(records, currentFormat = "sub2api") {
  if (!Array.isArray(records) || records.length === 0) {
    return KNOWN_FORMATS.has(currentFormat) ? currentFormat : "sub2api";
  }
  const candidates = [
    currentFormat,
    "sub2api",
    "portable",
    ...SESSION_FORMATS.map(({ value }) => value)
  ].filter((format, index, all) => format && all.indexOf(format) === index);
  return candidates.find(format => canConvertSelection(records, format)) || null;
}
function formatIncompatibility(record, format) {
  if (canConvertCredential(record, format)) return;
  const n = record?.provider === "anthropic" ? "Claude" : "GPT",
    o = FORMAT_LABELS[format] || format;
  return `${n} ${record?.accountType || "credential"} 与 ${o} 不兼容`;
}
function convertCredential(record, format, now = new Date()) {
  const o = formatIncompatibility(record, format);
  if (o) throw new Error(o);
  const i = exportTimestamp(now),
    a = !!(record.refreshToken && record.refreshToken !== MISSING_REFRESH_TOKEN),
    s = a ? undefined : record.expiresAt,
    c = a ? undefined : record.accessTokenExpiresAt,
    u = a ? undefined : remainingLifetimeSeconds(record.expiresAt, now);
  if (format === "portable") return compactObject({
    format: "session-studio-credentials",
    provider: record.provider,
    type: record.accountType,
    name: record.name,
    email: record.email,
    account_id: record.accountId,
    organization_id: record.organizationId,
    account_expires_at: epochSeconds(record.accountExpiresAt) || undefined,
    credentials: {
      access_token: record.accessToken,
      refresh_token: record.refreshToken,
      client_id: record.clientId,
      id_token: record.inputIdToken,
      api_key: record.apiKey,
      session_key: record.sessionKey,
      session_token: record.sessionToken,
      token_type: record.tokenType,
      scope: record.scopes?.join(" ") || undefined,
      expires_at: record.accessTokenExpiresAt
    },
    source: {
      id: record.sourceAccountId,
      format: record.sourceFormat,
      name: record.sourceName,
      path: record.sourcePath
    }
  });
  if (format === "claude-code") {
    const d = record.expiresAt ? new Date(record.expiresAt).getTime() : undefined,
      f = record.sourceFormat === "claude-code" && isRecordObject(record.raw) ? record.raw : {},
      p = isRecordObject(f.claudeAiOauth) ? f.claudeAiOauth : {};
    return compactObject({
      ...f,
      claudeAiOauth: {
        ...p,
        accessToken: record.accessToken,
        refreshToken: record.refreshToken,
        clientId: record.clientId,
        expiresAt: Number.isFinite(d) ? d : undefined,
        scopes: record.scopes || []
      }
    }) || {};
  }
  if (format === "claude-session") return {
    sessionKey: record.sessionKey
  };
  if (format === "anthropic-api") return {
    ANTHROPIC_API_KEY: record.apiKey
  };
  if (format === "cpa") return compactObject({
    type: "codex",
    account_id: record.accountId,
    chatgpt_account_id: record.accountId,
    email: record.email,
    name: record.name,
    plan_type: record.planType,
    chatgpt_plan_type: record.planType,
    id_token: record.idToken,
    id_token_synthetic: record.syntheticIdToken || undefined,
    access_token: record.accessToken,
    refresh_token: record.refreshToken || "",
    client_id: record.clientId,
    session_token: record.sessionToken,
    last_refresh: i,
    expired: s,
    disabled: record.disabled || undefined
  }, {
    preserveEmptyStrings: true
  });
  if (format === "cockpit") return compactObject({
    type: "codex",
    id_token: record.idToken,
    access_token: record.accessToken,
    refresh_token: record.refreshToken || "",
    client_id: record.clientId,
    account_id: record.accountId,
    last_refresh: i,
    email: record.email,
    expired: s,
    account_note: record.note
  }, {
    preserveEmptyStrings: true
  });
  if (format === "sub2api") {
    const d = isRecordObject(record.raw?.credentials) ? record.raw.credentials : {},
      f = isRecordObject(record.raw?.extra) ? record.raw.extra : {};
    if (record.provider === "anthropic") {
      const p = record.accountType === "apikey",
        g = remainingLifetimeSeconds(record.expiresAt, now),
        h = epochSeconds(record.accountExpiresAt) || record.accessTokenExpiresAt,
        b = typeof record.raw?.auto_pause_on_expired == "boolean" ? record.raw.auto_pause_on_expired : h ? !a : undefined;
      return compactObject({
        name: firstNonEmptyString(record.name, record.email, record.accountId, "Claude Account"),
        notes: firstNonEmptyString(record.raw?.notes, record.note),
        platform: "anthropic",
        type: record.accountType,
        expires_at: h,
        auto_pause_on_expired: b,
        credentials: p ? {
          ...d,
          api_key: record.apiKey
        } : {
          ...d,
          access_token: record.accessToken,
          refresh_token: record.refreshToken,
          client_id: record.clientId,
          token_type: firstNonEmptyString(record.tokenType, "Bearer"),
          expires_at: record.accessTokenExpiresAt,
          expires_in: g ?? d.expires_in,
          scope: record.scopes?.join(" ") || undefined,
          org_uuid: record.organizationId,
          account_uuid: record.accountId,
          email_address: record.email
        },
        extra: {
          ...f,
          crs_account_id: record.sourceAccountId,
          crs_kind: firstNonEmptyString(record.raw?.kind, f.crs_kind),
          org_uuid: record.organizationId,
          account_uuid: record.accountId,
          email_address: record.email,
          source: record.sourceFormat,
          last_refresh: i
        },
        concurrency: Number.isFinite(Number(record.raw?.concurrency)) ? Number(record.raw.concurrency) : Number.isFinite(Number(record.raw?.maxConcurrentTasks)) && Number(record.raw.maxConcurrentTasks) > 0 ? Number(record.raw.maxConcurrentTasks) : 10,
        priority: Number.isFinite(Number(record.raw?.priority)) ? Number(record.raw.priority) : 1,
        rate_multiplier: record.raw?.rate_multiplier
      });
    }
    return record.accountType === "apikey" ? compactObject({
      name: firstNonEmptyString(record.name, record.email, "OpenAI API Key"),
      platform: "openai",
      type: "apikey",
      credentials: {
        ...d,
        api_key: record.apiKey
      },
      extra: {
        ...f,
        source: record.sourceFormat
      },
      concurrency: Number.isFinite(Number(record.raw?.concurrency)) ? Number(record.raw.concurrency) : 10,
      priority: Number.isFinite(Number(record.raw?.priority)) ? Number(record.raw.priority) : 1,
      rate_multiplier: record.raw?.rate_multiplier
    }) : compactObject({
      name: firstNonEmptyString(record.name, record.email, record.accountId, "OpenAI Account"),
      notes: firstNonEmptyString(record.raw?.notes, record.note),
      platform: "openai",
      type: "oauth",
      expires_at: c,
      auto_pause_on_expired: c ? true : undefined,
      credentials: {
        ...d,
        access_token: record.accessToken,
        auth_mode: firstNonEmptyString(d.auth_mode, "oauth"),
        chatgpt_account_id: record.accountId,
        chatgpt_user_id: record.userId,
        email: record.email,
        expires_at: s,
        expires_in: u,
        id_token: record.inputIdToken,
        refresh_token: record.refreshToken,
        client_id: record.clientId,
        plan_type: record.planType
      },
      extra: {
        ...f,
        email: record.email,
        email_key: normalizePlanName(record.email),
        name: record.name,
        source: record.sourceFormat,
        last_refresh: i
      },
      concurrency: Number.isFinite(Number(record.raw?.concurrency)) ? Number(record.raw.concurrency) : 10,
      priority: Number.isFinite(Number(record.raw?.priority)) ? Number(record.raw.priority) : 1,
      rate_multiplier: record.raw?.rate_multiplier
    });
  }
  if (format === "9router") return compactObject({
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    clientId: record.clientId,
    expiresAt: s,
    testStatus: firstNonEmptyString(record.raw?.testStatus, record.raw?.test_status, "active"),
    expiresIn: u,
    providerSpecificData: {
      chatgptAccountId: record.accountId,
      chatgptPlanType: record.planType,
      chatgptUserId: record.userId
    },
    id: record.accountId,
    provider: "codex",
    authType: "oauth",
    name: record.name,
    email: record.email,
    priority: record.priority ?? 9,
    isActive: record.isActive,
    createdAt: record.createdAt || i,
    updatedAt: record.updatedAt || i
  });
  if (format === "codex") return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: compactObject({
      id_token: record.idToken,
      access_token: record.accessToken,
      refresh_token: record.refreshToken || "",
      account_id: record.accountId
    }, {
      preserveEmptyStrings: true
    }),
    last_refresh: i
  };
  if (format === "axonhub") return compactObject({
    auth_mode: "chatgpt",
    last_refresh: i,
    tokens: {
      access_token: record.accessToken,
      refresh_token: record.refreshToken || MISSING_REFRESH_TOKEN,
      id_token: record.idToken
    },
    axonhub_refresh_token_placeholder: record.refreshToken ? undefined : true
  });
  if (format === "codexmanager") return {
    tokens: compactObject({
      access_token: record.accessToken,
      refresh_token: record.refreshToken || "",
      id_token: record.inputIdToken || "",
      account_id: record.accountId,
      chatgpt_account_id: record.chatgptAccountId
    }, {
      preserveEmptyStrings: true
    }),
    meta: compactObject({
      label: firstNonEmptyString(record.name, record.email, record.accountId, "OpenAI Account"),
      workspace_id: record.workspaceId,
      chatgpt_account_id: record.chatgptAccountId,
      note: record.note
    }) || {}
  };
  if (format === "session") return compactObject({
    user: {
      id: record.userId,
      email: record.email
    },
    expires: s,
    account: {
      id: record.accountId,
      planType: record.planType,
      workspaceId: record.workspaceId
    },
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    clientId: record.clientId,
    idToken: record.inputIdToken,
    sessionToken: record.sessionToken
  });
  throw new Error(`未知输出格式：${format}`);
}
function convertSessionAccounts(records, format, now = new Date()) {
  if (!Array.isArray(records) || records.length === 0) return;
  const o = records.map((record) => {
    const converted = convertCredential(record, format, now);
    if (format !== "sub2api" || record.sourceFormat !== "sub2api") return converted;
    // 本机任务的非凭据配置随账号往返；令牌和身份仍由格式转换器明确生成。
    const configuration = {};
    for (const field of ["proxy_key", "proxy_id", "group_ids", "concurrency", "priority", "rate_multiplier", "load_factor", "schedulable", "auto_pause_on_expired"]) {
      if (Object.hasOwn(record.raw, field)) configuration[field] = record.raw[field];
    }
    return { ...converted, ...configuration };
  });
  return format === "sub2api" ? {
    exported_at: exportTimestamp(now),
    proxies: selectedProxyDefinitions(records),
    accounts: o
  } : format === "portable" ? {
    format: "session-studio-credentials",
    version: 1,
    exported_at: exportTimestamp(now),
    accounts: o
  } : o.length === 1 ? o[0] : o;
}
function selectedProxyDefinitions(records) {
  const definitions = new Map();
  const serializations = new Set();
  for (const record of records) {
    const proxyKey = record.raw?.proxy_key;
    const proxyId = record.raw?.proxy_id;
    for (const proxy of record.proxies || []) {
      const matches = proxyKey != null && String(proxy.proxy_key ?? proxy.key ?? "") === String(proxyKey)
        || proxyId != null && String(proxy.id ?? "") === String(proxyId);
      if (!matches) continue;
      const serialized = JSON.stringify(proxy);
      const key = String(proxy.proxy_key ?? proxy.key ?? proxy.id ?? serialized);
      if (definitions.has(key) && JSON.stringify(definitions.get(key)) !== serialized) {
        throw new Error(`代理定义冲突：${key}`);
      }
      if (!serializations.has(serialized)) {
        definitions.set(key, proxy);
        serializations.add(serialized);
      }
    }
  }
  return [...definitions.values()];
}
function splitSessionAccounts(records, amount, mode = "size") {
  const o = Math.max(1, Math.trunc(Number(amount) || 1));
  if (!records.length) return [];
  if (mode === "parts") {
    const a = Math.min(o, records.length),
      s = [];
    let c = 0;
    for (let u = 0; u < a; u += 1) {
      const d = records.length - c,
        f = a - u,
        p = Math.ceil(d / f);
      s.push(records.slice(c, c + p));
      c += p;
    }
    return s;
  }
  const i = [];
  for (let a = 0; a < records.length; a += o) i.push(records.slice(a, a + o));
  return i;
}
function sessionCredentialStatus(record, now = new Date()) {
  if (record.disabled || record.isActive === false) return {
    value: "disabled",
    label: "已停用",
    tone: "muted"
  };
  if (record.apiKey) return {
    value: "credential",
    label: "API Key",
    tone: "ok"
  };
  if (record.sessionKey) return {
    value: "credential",
    label: "Session Key",
    tone: "ok"
  };
  if (["openai", "anthropic"].includes(record.provider) && record.accountType === "oauth" && record.refreshToken && record.refreshToken !== MISSING_REFRESH_TOKEN) return {
    value: "refreshable",
    label: "可尝试刷新",
    tone: "ok"
  };
  if (!record.expiresAt) return {
    value: "unknown",
    label: "未知",
    tone: "muted"
  };
  const n = new Date(record.expiresAt).getTime() - now.getTime();
  return n <= 0 ? {
    value: "expired",
    label: "已过期",
    tone: "danger"
  } : n <= 1440 * 60 * 1e3 ? {
    value: "expiring",
    label: "即将过期",
    tone: "warn"
  } : {
    value: "active",
    label: "有效",
    tone: "ok"
  };
}
function formatLocalDate(value) {
  if (!value) return "-";
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) return String(value);
  const n = o => String(o).padStart(2, "0");
  return `${t.getFullYear()}-${n(t.getMonth() + 1)}-${n(t.getDate())} ${n(t.getHours())}:${n(t.getMinutes())}`;
}
function sanitizeFilePrefix(value, fallback = "session") {
  return (firstNonEmptyString(value, fallback) || fallback).replace(/\.[^.]+$/u, "").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || fallback;
}
function utf8ByteLength(value) {
  return utf8Encoder.encode(value).byteLength;
}
function truncateUtf8(value, maxBytes) {
  let n = "",
    o = 0;
  for (const i of value) {
    const a = utf8ByteLength(i);
    if (o + a > maxBytes) break;
    n += i;
    o += a;
  }
  return n;
}
function filenameUnderscores(value) {
  return "_".repeat([...value].length);
}
function sanitizeAccountFilename(email) {
  if (typeof email != "string") return "";
  let t = email.normalize("NFC").trim().replace(/[<>:"/\\|?*\u0000-\u001F\u007F-\u009F]/gu, "_").replace(/^\.+/u, filenameUnderscores).replace(/[ .]+$/u, filenameUnderscores);
  WINDOWS_RESERVED_FILENAME.test(t) && (t = `_${t}`);
  return t;
}
function credentialFilename(record, format, index) {
  if (!KNOWN_FORMATS.has(format)) throw new Error(`未知输出格式：${format}`);
  const o = index !== undefined;
  if (o && (!Number.isSafeInteger(index) || index < 0)) throw new RangeError("下载文件序号必须是非负整数");
  const i = String(o ? BigInt(index) + 1n : 1).padStart(2, "0"),
    a = o ? `_${i}` : "",
    s = `.${format}.json`,
    c = MAX_FILENAME_BYTES - utf8ByteLength(a) - utf8ByteLength(s),
    u = truncateUtf8(sanitizeAccountFilename(record?.email), c).replace(/[ .]+$/u, filenameUnderscores);
  return `${u ? `${u}${a}` : `account_${i}`}${s}`;
}
function maskCredentialPreview(value) {
  return typeof value == "string" ? redactMessage(value) : Array.isArray(value) ? value.map(maskCredentialPreview) : isRecordObject(value) ? Object.fromEntries(Object.entries(value).map(([t, n]) => /token|api[_-]?key|session[_-]?key|secret|password|passwd|pwd|mfa[_-]?code|otp[_-]?code|verification[_-]?code|authorization|cookie/i.test(t) && typeof n == "string" && n ? [t, "****************"] : [t, maskCredentialPreview(n)])) : value;
} //! otpauth 9.5.1 | (c) Héctor Molinero Fernández | MIT | https://github.com/hectorm/otpauth
//! noble-hashes 2.2.0 | (c) Paul Miller | MIT | https://github.com/paulmillr/noble-hashes
export { FORMAT_LABELS, SESSION_FORMATS, canConvertCredential, canConvertSelection, chooseCompatibleFormat, convertSessionAccounts, credentialFilename, decodeJwtClaims, deduplicateCredentials, formatLocalDate, isCredentialFile, maskCredentialPreview, normalizeCredentialRecord, normalizeIsoDate, parseSessionCredentials, parseSessionInput, requiresSingleAccountFile, sanitizeFilePrefix, sessionCredentialStatus, splitSessionAccounts };
