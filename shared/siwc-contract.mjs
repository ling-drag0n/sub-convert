import { normalizeAuthorizationProfile } from "./authorization-profile.mjs";

export const SIWC_AUTH_ORIGIN = "https://auth.openai.com";
export const SIWC_AUTHORIZE_PATH = "/api/accounts/authorize";
export const SIWC_RESOURCE = "https://api.openai.com/v1";
export const SIWC_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const SIWC_REQUIRED_SCOPES = Object.freeze([
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
]);
export const SIWC_CALLBACK_TYPE = "siwc-callback";
export const SIWC_CONTRACT_VERSION = 1;

const MAX_SESSION_JSON_BYTES = 32 * 1024;
const MAX_SESSION_ID_LENGTH = 512;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_AUTHORIZATION_URL_LENGTH = 8192;
const MAX_PARAMETER_LENGTH = 4096;
const MAX_SIWC_IDENTIFIER_LENGTH = 200;
const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_CALLBACK_PATH = "/auth/callback";
const CALLBACK_QUERY_KEYS = new Set(["code", "state", "iss", "client_id", "scope"]);
const TOKEN_KEY = /(?:^|_)(?:access|refresh|id)_?token$|token/i;

// 兼容旧调用方的名称；profile 的允许集合由共享授权 profile 合同单独维护。
export const normalizeOAuthProfile = normalizeAuthorizationProfile;

export function normalizeSIWCCallbackSession(input, options = {}) {
  assertJsonSize(input, options.maxJsonBytes || MAX_SESSION_JSON_BYTES);
  if (!plainObject(input)) {
    throw contractError("SIWC_SESSION_INVALID", "SIWC session must be a JSON object");
  }

  const sessionId = requiredText(input.session_id, "session_id", MAX_SESSION_ID_LENGTH);
  const authorizationUrlText = requiredText(
    input.authorization_url,
    "authorization_url",
    MAX_AUTHORIZATION_URL_LENGTH,
  );
  const redirectUriText = requiredText(input.redirect_uri, "redirect_uri", MAX_REDIRECT_URI_LENGTH);
  const redirectUri = parseLoopbackRedirect(redirectUriText);
  const authorizationUrl = parseAuthorizationUrl(
    authorizationUrlText,
    SIWC_AUTH_ORIGIN,
  );

  const query = uniqueQuery(authorizationUrl.searchParams);
  requireSingle(query, "response_type", "code");
  requireSingle(query, "client_id");
  requireSingle(query, "resource", SIWC_RESOURCE);
  requireSingle(query, "redirect_uri");
  const authorizationRedirect = parseLoopbackRedirect(query.get("redirect_uri"));
  if (authorizationRedirect.href !== redirectUri.href) {
    throw contractError("SIWC_REDIRECT_MISMATCH", "SIWC authorization redirect does not match the session");
  }

  const scopes = parseScope(query.get("scope"));
  for (const required of SIWC_REQUIRED_SCOPES) {
    if (!scopes.has(required)) {
      throw contractError("SIWC_SCOPE_INVALID", "SIWC authorization scope is incomplete");
    }
  }
  requireSingle(query, "state");
  requireSingle(query, "nonce");
  requireSingle(query, "code_challenge");
  requireSingle(query, "code_challenge_method", "S256");
  requireSingle(query, "ext_agent_host_id");

  const state = nonEmptyParam(query.get("state"), "state");
  const nonce = nonEmptyParam(query.get("nonce"), "nonce");
  const codeChallenge = nonEmptyParam(query.get("code_challenge"), "code_challenge");
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    throw contractError("SIWC_PKCE_INVALID", "SIWC code challenge must be a S256 base64url value");
  }
  const clientId = opaqueIdentifier(query.get("client_id"), "client_id", 1, MAX_SIWC_IDENTIFIER_LENGTH);
  const agentNameHint = query.get("agent_name_hint");
  if (clientId === SIWC_DYNAMIC_CLIENT_ID) {
    if (agentNameHint === null) {
      throw contractError("SIWC_QUERY_INVALID", "SIWC initial authorization requires agent_name_hint");
    }
    requiredText(agentNameHint, "agent_name_hint", MAX_SIWC_IDENTIFIER_LENGTH);
  } else if (agentNameHint !== null) {
    throw contractError("SIWC_QUERY_INVALID", "SIWC returning authorization must omit agent_name_hint");
  }
  const extAgentHostId = validateAgentHostId(query.get("ext_agent_host_id"));
  if (state.length < 16 || nonce.length < 16) {
    throw contractError("SIWC_QUERY_INVALID", "SIWC state and nonce are too short");
  }

  return Object.freeze({
    session_id: sessionId,
    authorization_url: authorizationUrl.href,
    redirect_uri: redirectUri.href,
    client_id: clientId,
    ...(agentNameHint !== null ? { agent_name_hint: agentNameHint.trim() } : {}),
    ext_agent_host_id: extAgentHostId,
    resource: SIWC_RESOURCE,
    scope: [...scopes].join(" "),
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
}

export function validateSIWCCallbackResult(document, session) {
  if (!plainObject(document)) {
    throw contractError("SIWC_RESULT_INVALID", "SIWC callback result must be a JSON object");
  }
  if (containsTokenField(document)) {
    throw contractError("SIWC_RESULT_TOKEN_FORBIDDEN", "SIWC callback result must not contain OAuth tokens");
  }
  // 结果校验也重建完整会话，不能信任调用方伪造的 state/client_id 投影。
  const normalizedSession = normalizeSIWCCallbackSession(session);
  if (document.type !== SIWC_CALLBACK_TYPE
    || document.version !== SIWC_CONTRACT_VERSION
    || document.oauth_profile !== "siwc"
    || document.result_mode !== "callback") {
    throw contractError("SIWC_RESULT_INVALID", "SIWC callback result has an invalid contract header");
  }
  const sessionId = requiredText(document.session_id, "session_id", MAX_SESSION_ID_LENGTH);
  if (sessionId !== normalizedSession.session_id) {
    throw contractError("SIWC_SESSION_MISMATCH", "SIWC callback result belongs to another session");
  }
  const callbackText = requiredText(document.callback_url, "callback_url", MAX_REDIRECT_URI_LENGTH);
  const callback = parseCallbackUrl(callbackText, normalizedSession.redirect_uri);
  const states = callback.searchParams.getAll("state");
  if (states.length !== 1 || states[0] !== normalizedSession.state) {
    throw contractError("SIWC_STATE_MISMATCH", "SIWC callback state does not belong to the session");
  }
  const codes = callback.searchParams.getAll("code");
  if (codes.length !== 1 || !codes[0]?.trim()) {
    throw contractError("SIWC_CALLBACK_INVALID", "SIWC callback must contain exactly one authorization code");
  }
  if (callback.searchParams.has("error")) {
    throw contractError("SIWC_AUTHORIZATION_FAILED", "SIWC authorization returned an error");
  }
  validateCallbackClientId(callback.searchParams, normalizedSession);
  validateCallbackScope(callback.searchParams);

  return Object.freeze({
    type: SIWC_CALLBACK_TYPE,
    version: SIWC_CONTRACT_VERSION,
    oauth_profile: "siwc",
    result_mode: "callback",
    session_id: sessionId,
    callback_url: callback.href,
  });
}

function parseAuthorizationUrl(value, expectedOrigin) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw contractError("SIWC_AUTHORIZATION_URL_INVALID", "SIWC authorization URL is invalid");
  }
  let origin;
  try {
    origin = new URL(expectedOrigin).origin;
  } catch {
    throw contractError("SIWC_AUTHORIZATION_URL_INVALID", "SIWC authorization origin is invalid");
  }
  if (parsed.protocol !== "https:" || parsed.origin !== origin
    || parsed.pathname !== SIWC_AUTHORIZE_PATH
    || parsed.username || parsed.password || parsed.hash) {
    throw contractError("SIWC_AUTHORIZATION_URL_INVALID", "SIWC authorization URL is not the official endpoint");
  }
  if (!parsed.search) {
    throw contractError("SIWC_AUTHORIZATION_URL_INVALID", "SIWC authorization URL has no query");
  }
  return parsed;
}

function parseLoopbackRedirect(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw contractError("SIWC_REDIRECT_INVALID", "SIWC redirect URI is invalid");
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== LOOPBACK_HOST
    || !parsed.port || parsed.username || parsed.password || parsed.hash || parsed.search
    || parsed.pathname !== LOOPBACK_CALLBACK_PATH || parsed.href !== value
    || value.includes("?") || value.includes("#")) {
    throw contractError("SIWC_REDIRECT_INVALID", "SIWC redirect URI must be an explicit loopback URI");
  }
  return parsed;
}

function parseCallbackUrl(value, redirectUriText) {
  let callback;
  let redirect;
  try {
    callback = new URL(value);
    redirect = new URL(redirectUriText);
  } catch {
    throw contractError("SIWC_CALLBACK_INVALID", "SIWC callback URL is invalid");
  }
  if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname
    || callback.username || callback.password || callback.hash) {
    throw contractError("SIWC_CALLBACK_INVALID", "SIWC callback does not match the session redirect");
  }
  for (const [key, expected] of redirect.searchParams) {
    if (callback.searchParams.getAll(key).length !== 1
      || callback.searchParams.get(key) !== expected) {
      throw contractError("SIWC_CALLBACK_INVALID", "SIWC callback changed the session redirect query");
    }
  }
  if (callback.searchParams.has("error")) {
    throw contractError("SIWC_AUTHORIZATION_FAILED", "SIWC authorization returned an error");
  }
  const query = uniqueQuery(callback.searchParams);
  for (const key of query.keys()) {
    if (!CALLBACK_QUERY_KEYS.has(key)) {
      throw contractError("SIWC_CALLBACK_INVALID", "SIWC callback contains an unexpected parameter");
    }
  }
  return callback;
}

function uniqueQuery(params) {
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (!key || query.has(key)) {
      throw contractError("SIWC_QUERY_INVALID", "SIWC authorization query contains duplicate parameters");
    }
    query.set(key, value);
  }
  return query;
}

function parseScope(value) {
  const scope = nonEmptyParam(value, "scope");
  const values = scope.split(/\s+/).filter(Boolean);
  if (!values.length || new Set(values).size !== values.length
    || values.some((item) => item.length > MAX_PARAMETER_LENGTH)) {
    throw contractError("SIWC_SCOPE_INVALID", "SIWC authorization scope is invalid");
  }
  return new Set(values);
}

function validateCallbackClientId(params, session) {
  const values = params.getAll("client_id");
  if (values.length > 1) {
    throw contractError("SIWC_CLIENT_ID_INVALID", "SIWC callback contains duplicate client_id values");
  }
  if (!session.client_id) return;
  if (session.client_id === SIWC_DYNAMIC_CLIENT_ID) {
    if (values.length !== 1 || !values[0]?.trim() || values[0] === SIWC_DYNAMIC_CLIENT_ID) {
      throw contractError("SIWC_CLIENT_ID_INVALID", "SIWC callback must contain the issued client_id");
    }
    opaqueIdentifier(values[0], "client_id", 1, MAX_SIWC_IDENTIFIER_LENGTH);
    return;
  }
  if (values.length === 1) {
    opaqueIdentifier(values[0], "client_id", 1, MAX_SIWC_IDENTIFIER_LENGTH);
  }
  if (values.length === 1 && values[0] !== session.client_id) {
    throw contractError("SIWC_CLIENT_ID_MISMATCH", "SIWC callback client_id does not match the session");
  }
}

function validateCallbackScope(params) {
  const values = params.getAll("scope");
  if (values.length > 1) {
    throw contractError("SIWC_SCOPE_INVALID", "SIWC callback contains duplicate scope values");
  }
  // 回调 scope 不是最终授权证明；用户可仅同意身份权限。最终权限由
  // no2api 换票后的 Token response 检查，Worker 只检查字段格式与重复。
  if (values.length) parseScope(values[0]);
}

function requireSingle(query, key, expected = null) {
  if (!query.has(key)) {
    throw contractError("SIWC_QUERY_INVALID", `SIWC authorization query is missing ${key}`);
  }
  const value = nonEmptyParam(query.get(key), key);
  if (expected !== null && value !== expected) {
    throw contractError("SIWC_QUERY_INVALID", `SIWC authorization query has an invalid ${key}`);
  }
  return value;
}

function nonEmptyParam(value, name) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_PARAMETER_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) {
    throw contractError("SIWC_QUERY_INVALID", `SIWC authorization parameter ${name} is invalid`);
  }
  return text;
}

function opaqueIdentifier(value, name, minLength, maxLength = MAX_PARAMETER_LENGTH) {
  const text = nonEmptyParam(value, name);
  if (text.length < minLength || text.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw contractError("SIWC_QUERY_INVALID", `SIWC ${name} must be a URL-safe opaque identifier`);
  }
  return text;
}

function validateAgentHostId(value) {
  const text = nonEmptyParam(value, "ext_agent_host_id");
  if (text.length > MAX_SIWC_IDENTIFIER_LENGTH) {
    throw contractError("SIWC_HOST_ID_INVALID", "SIWC ext_agent_host_id is too long");
  }
  if (/^urn:uuid:/.test(text)) {
    const uuid = text.slice("urn:uuid:".length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) {
      throw contractError("SIWC_HOST_ID_INVALID", "SIWC ext_agent_host_id urn:uuid must be a canonical UUIDv4");
    }
    return text;
  }
  if (/^urn:ietf:params:oauth:jwk-thumbprint:/.test(text)) {
    const suffix = text.slice("urn:ietf:params:oauth:jwk-thumbprint:".length);
    if (!/^[A-Za-z0-9-]+:[A-Za-z0-9_-]+$/.test(suffix)) {
      throw contractError("SIWC_HOST_ID_INVALID", "SIWC ext_agent_host_id JWK thumbprint URI is invalid");
    }
    return text;
  }
  if (/^did:key:/.test(text)) {
    if (!/^did:key:z[1-9A-HJ-NP-Za-km-z]+$/.test(text)) {
      throw contractError("SIWC_HOST_ID_INVALID", "SIWC ext_agent_host_id did:key must use a multibase key");
    }
    return text;
  }
  throw contractError("SIWC_HOST_ID_INVALID", "SIWC ext_agent_host_id must be urn:uuid, JWK thumbprint URN, or did:key");
}

function requiredText(value, name, maxLength) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw contractError("SIWC_SESSION_INVALID", `SIWC ${name} is invalid`);
  }
  return text;
}

function assertJsonSize(value, maxBytes) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw contractError("SIWC_SESSION_INVALID", "SIWC session is not serializable JSON");
  }
  if (Buffer.byteLength(serialized || "", "utf8") > maxBytes) {
    throw contractError("SIWC_SESSION_INVALID", "SIWC session JSON is too large");
  }
}

function containsTokenField(value, seen = new Set()) {
  if (!plainObject(value) && !Array.isArray(value)) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (plainObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      if (TOKEN_KEY.test(key)) return true;
      if (containsTokenField(nested, seen)) return true;
    }
  } else {
    return value.some((item) => containsTokenField(item, seen));
  }
  return false;
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function contractError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status: 400 });
}
