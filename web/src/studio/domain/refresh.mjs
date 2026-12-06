// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { decodeJwtClaims, normalizeIsoDate } from "./credentials.mjs";
const REFRESH_PLACEHOLDER = "__missing_refresh_token__";
class RefreshRequestError extends Error {
  constructor(t, n, o = {}) {
    super(n);
    this.name = "RefreshRequestError";
    this.code = t;
    this.retryable = !!o.retryable;
    this.status = o.status;
  }
}
function canRefreshCredential(record) {
  return !!(record && ["openai", "anthropic"].includes(record.provider) && record.accountType === "oauth" && !record.disabled && record.isActive !== false && typeof record.refreshToken == "string" && record.refreshToken.trim() && record.refreshToken !== REFRESH_PLACEHOLDER);
}
function buildRefreshRequest(record) {
  if (!canRefreshCredential(record)) throw new RefreshRequestError("not_refreshable", "该账号没有可用的 OAuth 刷新令牌");
  assertCredentialIdentity(record);
  return {
    provider: record.provider,
    refresh_token: record.refreshToken,
    client_id: record.clientId || undefined,
    scopes: Array.isArray(record.scopes) && record.scopes.length ? record.scopes : undefined
  };
}
function identityText(value, options = {}) {
  if (typeof value != "string" || !value.trim()) return;
  const n = value.trim();
  return options.lowercase ? n.toLowerCase() : n;
}
function identityFromClaims(claims) {
  if (!claims || typeof claims != "object") return;
  const t = claims["https://api.openai.com/auth"],
    n = claims["https://api.openai.com/profile"],
    o = {
      accountId: identityText([t?.chatgpt_account_id, t?.account_id, claims.chatgpt_account_id, claims.account_id].find(i => identityText(i))),
      userId: identityText([t?.chatgpt_user_id, t?.user_id, claims.chatgpt_user_id, claims.user_id].find(i => identityText(i))),
      subject: identityText(claims.sub),
      email: identityText(n?.email || claims.email, {
        lowercase: true
      })
    };
  return Object.values(o).some(Boolean) ? o : undefined;
}
function identityFromRecord(record) {
  const t = {
    accountId: identityText(record?.accountId || record?.chatgptAccountId),
    userId: identityText(record?.userId),
    email: identityText(record?.email, {
      lowercase: true
    })
  };
  return Object.values(t).some(Boolean) ? t : undefined;
}
function credentialIdentities(record) {
  const t = [identityFromClaims(decodeJwtClaims(record?.accessToken))],
    n = typeof record?.inputIdToken == "string" && record.inputIdToken.trim() ? record.inputIdToken : record?.syntheticIdToken ? undefined : record?.idToken;
  t.push(identityFromClaims(decodeJwtClaims(n)));
  return t.filter(Boolean);
}
function identitiesConflict(left, right) {
  if (!left || !right) return false;
  const n = ["userId", "subject"].filter(o => left[o] && right[o]);
  return n.length ? n.some(o => left[o] !== right[o]) : left.email && right.email ? left.email !== right.email : left.accountId && right.accountId ? left.accountId !== right.accountId : false;
}
function assertIdentityConsistency(identities, message) {
  for (let n = 0; n < identities.length; n += 1) for (let o = n + 1; o < identities.length; o += 1) if (identitiesConflict(identities[n], identities[o])) throw new RefreshRequestError("account_mismatch", message);
}
function assertCredentialIdentity(record) {
  record?.provider === "openai" && assertIdentityConsistency(credentialIdentities(record), "当前 OpenAI 凭据中的账号标识不一致，未发送刷新请求");
}
function assertRefreshIdentity(record, payload, claims) {
  if (record.provider !== "openai") return;
  const o = credentialIdentities(record),
    i = o.length ? o : [identityFromRecord(record)].filter(Boolean),
    a = typeof payload?.id_token == "string" ? decodeJwtClaims(payload.id_token) : undefined,
    s = [identityFromClaims(claims), identityFromClaims(a)].filter(Boolean);
  assertIdentityConsistency(s, "刷新响应属于其他 OpenAI 账号，已保留原凭据");
  for (const c of i) if (s.some(u => identitiesConflict(c, u))) throw new RefreshRequestError("account_mismatch", "刷新响应属于其他 OpenAI 账号，已保留原凭据");
}
function refreshedScopes(payload, previous) {
  const n = payload.scope ?? payload.scopes,
    o = Array.isArray(n) ? n : typeof n == "string" ? n.split(/[\s,]+/) : [],
    i = [...new Set(o.map(a => String(a).trim()).filter(Boolean))];
  return i.length ? i : previous;
}
function refreshedExpiry(accessToken, payload, now) {
  const o = decodeJwtClaims(accessToken);
  if (Number.isFinite(Number(o?.exp)) && Number(o.exp) > 0) return normalizeIsoDate(Number(o.exp));
  const i = normalizeIsoDate(payload.expires_at);
  if (i) return i;
  const a = Number(payload.expires_in);
  if (Number.isFinite(a) && a > 0) return new Date(now.getTime() + a * 1e3).toISOString();
}
function applyRefreshedCredential(record, payload, now = new Date()) {
  if (!canRefreshCredential(record)) throw new RefreshRequestError("not_refreshable", "该账号没有可用的 OAuth 刷新令牌");
  const o = typeof payload?.access_token == "string" ? payload.access_token.trim() : "";
  if (!o) throw new RefreshRequestError("invalid_response", "刷新响应缺少 access token");
  const i = decodeJwtClaims(o);
  assertRefreshIdentity(record, payload, i);
  const a = refreshedExpiry(o, payload, now),
    s = typeof payload.id_token == "string" && payload.id_token.trim() ? payload.id_token.trim() : undefined;
  return {
    ...record,
    accessToken: o,
    refreshToken: typeof payload.refresh_token == "string" && payload.refresh_token.trim() ? payload.refresh_token.trim() : record.refreshToken,
    idToken: s || record.idToken,
    inputIdToken: s || record.inputIdToken,
    syntheticIdToken: s ? false : record.syntheticIdToken,
    tokenType: typeof payload.token_type == "string" && payload.token_type.trim() ? payload.token_type.trim() : record.tokenType,
    clientId: typeof payload.client_id == "string" && payload.client_id.trim() ? payload.client_id.trim() : record.clientId,
    scopes: refreshedScopes(payload, record.scopes),
    expiresAt: a,
    accessTokenExpiresAt: Number.isFinite(Number(i?.exp)) ? Math.trunc(Number(i.exp)) : a ? Math.trunc(new Date(a).getTime() / 1e3) : undefined,
    updatedAt: now.toISOString(),
    lastRefreshAt: now.toISOString()
  };
}
export { RefreshRequestError, applyRefreshedCredential, buildRefreshRequest, canRefreshCredential };
