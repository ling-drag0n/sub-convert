import { WEB_SESSION_BUNDLE_TYPE, normalizeAuthorizationMode } from "../shared/authorization-mode.mjs";
import { validateOAuthResult } from "./oauth-result.mjs";

function invalid(code, message) {
  return Object.assign(new Error(message), { status: 502, code });
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function tokenClaims(token) {
  const part = text(token).split(".")[1];
  if (!part) return {};
  try {
    return object(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))) || {};
  } catch {
    return {};
  }
}

export function webSessionAccessToken(value) {
  const source = object(value) || {};
  const credentials = object(source.credentials) || {};
  const tokens = object(source.tokens) || {};
  // 只接受会话凭据字段；未知嵌套信息原样保存，但不把 CSRF/遥测 token 当作 AT。
  const accessTokens = [...new Set([
    source.accessToken, source.access_token,
    credentials.access_token, credentials.accessToken,
    tokens.access_token, tokens.accessToken,
  ].map(text).filter(Boolean))];
  if (accessTokens.length > 1) {
    throw invalid("account_mismatch", "Web session 的 access_token 字段存在冲突");
  }
  return accessTokens[0] || "";
}

function claimsEmail(claims) {
  return [
    claims?.email,
    claims?.["https://api.openai.com/profile"]?.email,
    claims?.["https://api.openai.com/auth"]?.email,
  ].map(text).find(Boolean) || "";
}

function sourceEmailCandidates(value) {
  const source = object(value) || {};
  const user = object(source.user);
  const account = object(source.account);
  const credential = object(source.credentials) || object(source.tokens);
  const claims = tokenClaims(webSessionAccessToken(source));
  return [
    source.email,
    source.email_address,
    user?.email,
    user?.email_address,
    account?.email,
    credential?.email,
    credential?.email_address,
    claimsEmail(claims),
  ].map(text).filter(Boolean).map((value) => value.toLowerCase());
}

function sourceAccountIds(value) {
  const source = object(value) || {};
  const account = object(source.account);
  const credential = object(source.credentials) || object(source.tokens);
  const claims = tokenClaims(webSessionAccessToken(source));
  return [
    source.account_id,
    source.accountId,
    source.chatgpt_account_id,
    source.chatgptAccountId,
    account?.id,
    account?.uuid,
    account?.account_id,
    account?.accountId,
    account?.chatgpt_account_id,
    account?.chatgptAccountId,
    credential?.account_id,
    credential?.accountId,
    credential?.chatgpt_account_id,
    credential?.chatgptAccountId,
    claims?.account_id,
    claims?.chatgpt_account_id,
    claims?.["https://api.openai.com/auth"]?.account_id,
    claims?.["https://api.openai.com/auth"]?.chatgpt_account_id,
  ].map(text).filter(Boolean);
}

function sourceWorkspaceIds(value) {
  const source = object(value) || {};
  const account = object(source.account);
  const workspace = object(source.workspace);
  const credential = object(source.credentials) || object(source.tokens);
  return [
    source.workspace_id,
    source.workspaceId,
    source.space_id,
    source.spaceId,
    account?.workspace_id,
    account?.workspaceId,
    workspace?.id,
    workspace?.uuid,
    workspace?.workspace_id,
    workspace?.workspaceId,
    credential?.workspace_id,
    credential?.workspaceId,
  ].map(text).filter(Boolean);
}

function collectSessionToken(session, document) {
  return webSessionAccessToken(document) || webSessionAccessToken(session);
}

function collectSessionEmail(session, document) {
  const candidates = [
    ...sourceEmailCandidates(session),
    ...sourceEmailCandidates(document),
  ].filter(Boolean);
  return candidates[0] || "";
}

function normalizeCookieList(cookies) {
  return Array.isArray(cookies) ? cookies.filter((cookie) => object(cookie)).map((cookie) => ({ ...cookie })) : null;
}

function normalizeWebCredentials({ session, document, email, accountIds, workspaceIds }) {
  const source = object(document) || {};
  const nested = object(source.credentials) || object(source.tokens) || {};
  const accessToken = collectSessionToken(session, source);
  const expiresAt = text(
    nested.expires_at
      || nested.expiresAt
      || source.expires_at
      || source.expiresAt
      || session?.expires_at
      || session?.expiresAt
      || session?.expires,
  );
  const credential = {
    type: "web_session",
    platform: "openai",
    email,
    access_token: accessToken,
    ...(accountIds[0] ? { account_id: accountIds[0], chatgpt_account_id: accountIds[0] } : {}),
    ...(workspaceIds[0] ? { workspace_id: workspaceIds[0] } : {}),
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    ...(text(nested.token_type || source.token_type || session?.token_type)
      ? { token_type: text(nested.token_type || source.token_type || session?.token_type) }
      : {}),
  };
  return credential;
}

/**
 * 生成 Web 授权结果。
 *
 * `session` 是 ChatGPT `/api/auth/session` 的完整 JSON，函数不会裁剪未知字段。
 * Web 模式不创建 refresh_token/id_token；这两个字段只属于 OAuth 合同。
 */
export function buildWebSessionResult({
  session,
  cookies = [],
  web = {},
  workspaces = [],
  credentials = {},
  email = "",
  requestedWorkspaceId = "",
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!object(session) || !Object.keys(session).length) {
    throw invalid("empty_web_session", "ChatGPT Web session 为空");
  }
  const supplied = {
    ...object(credentials),
    ...(email ? { email } : {}),
  };
  const source = {
    ...session,
    credentials: {
      ...(object(session.credentials) || object(session.tokens) || {}),
      ...supplied,
    },
  };
  const sessionEmail = collectSessionEmail(session, source);
  const accountIds = [...new Set(sourceAccountIds(source))];
  const workspaceIds = [...new Set(sourceWorkspaceIds(source))];
  const normalizedCredentials = normalizeWebCredentials({
    session,
    document: source,
    email: sessionEmail,
    accountIds,
    workspaceIds,
  });
  if (supplied.access_token || supplied.accessToken) {
    normalizedCredentials.access_token = text(supplied.access_token || supplied.accessToken);
  }
  const result = {
    type: WEB_SESSION_BUNDLE_TYPE,
    version: 1,
    authorization_mode: "web",
    generated_at: generatedAt,
    session,
    cookies: Array.isArray(cookies) ? cookies.map((cookie) => ({ ...cookie })) : [],
    credentials: normalizedCredentials,
    web: object(web) || {},
    workspaces: Array.isArray(workspaces) ? workspaces.map((item) => ({ ...item })) : [],
  };
  validateWebSessionResult(result, {
    email,
    accountId: requestedWorkspaceId,
  });
  return result;
}

export function validateWebSessionResult(document, {
  email = "",
  accountId = "",
  requireCookies = false,
} = {}) {
  if (!object(document)) throw invalid("invalid_web_output", "Web 授权结果不是有效的 JSON 对象");
  if (document.type !== WEB_SESSION_BUNDLE_TYPE) {
    throw invalid("invalid_web_output_type", "Web 授权结果类型不正确");
  }
  if (document.authorization_mode !== "web") {
    throw invalid("invalid_authorization_mode", "Web 授权结果的授权模式不正确");
  }
  if (document.version !== 1 || !object(document.web) || !Array.isArray(document.workspaces)) {
    throw invalid("invalid_web_output", "Web 授权结果缺少完整的版本和登录元数据");
  }
  const session = object(document.session);
  if (!session || !Object.keys(session).length) {
    throw invalid("empty_web_session", "Web 授权结果缺少 /api/auth/session 原始响应");
  }
  const cookies = normalizeCookieList(document.cookies);
  if (!cookies || (requireCookies && !cookies.length)) {
    throw invalid("missing_web_cookies", "Web 授权结果缺少完整 Cookie");
  }
  const credential = object(document.credentials);
  if (!credential) {
    throw invalid("incomplete_web_credentials", "Web 授权结果缺少凭据");
  }
  const sessionAccessToken = webSessionAccessToken(session);
  const documentAccessToken = webSessionAccessToken(document);
  if (!sessionAccessToken) {
    throw invalid("incomplete_web_credentials", "ChatGPT /api/auth/session 缺少 access_token");
  }
  if (!documentAccessToken) {
    throw invalid("incomplete_web_credentials", "Web 授权结果缺少 access_token");
  }
  if (documentAccessToken !== sessionAccessToken) {
    throw invalid("account_mismatch", "Web session 与外层 access_token 不一致");
  }
  const accessToken = sessionAccessToken;

  const sessionEmails = new Set(sourceEmailCandidates(session));
  if (!sessionEmails.size) {
    throw invalid("web_identity_missing", "ChatGPT Web session 缺少可识别的邮箱身份");
  }
  const emails = new Set([
    ...sourceEmailCandidates(session),
    ...sourceEmailCandidates(document),
    ...sourceEmailCandidates(credential),
  ]);
  const expectedEmail = text(email).toLowerCase();
  if (emails.size > 1 || (expectedEmail && [...emails].some((value) => value !== expectedEmail))) {
    throw invalid("account_mismatch", "Web 授权结果中的邮箱与当前任务不一致");
  }
  const resolvedEmail = [...sessionEmails][0] || "";

  const accountIds = [...new Set([
    ...sourceAccountIds(session),
    ...sourceAccountIds(document),
    ...sourceAccountIds(credential),
  ])];
  const workspaceIds = [...new Set([
    ...sourceWorkspaceIds(session),
    ...sourceWorkspaceIds(document),
    ...sourceWorkspaceIds(credential),
  ])];
  if (accountIds.length > 1) {
    throw invalid("account_mismatch", "Web 授权结果内部的账号 ID 不一致");
  }
  if (workspaceIds.length > 1) {
    throw invalid("account_mismatch", "Web 授权结果内部的空间 ID 不一致");
  }
  const wantedAccountId = text(accountId);
  const sessionIds = new Set([...sourceAccountIds(session), ...sourceWorkspaceIds(session)]);
  if ([...accountIds, ...workspaceIds].some((id) => !sessionIds.has(id))) {
    throw invalid("account_mismatch", "Web 授权结果的空间身份缺少原始 session 证据");
  }
  if (wantedAccountId && !sessionIds.has(wantedAccountId)) {
    throw invalid("account_mismatch", "Web 授权结果中的空间 ID 与指定空间不一致");
  }

  const normalizedCredentials = {
    ...credential,
    type: "web_session",
    platform: "openai",
    email: resolvedEmail,
    access_token: accessToken,
    ...(accountIds[0] ? { account_id: accountIds[0], chatgpt_account_id: accountIds[0] } : {}),
    ...(workspaceIds[0] ? { workspace_id: workspaceIds[0] } : {}),
  };
  delete normalizedCredentials.refresh_token;
  delete normalizedCredentials.id_token;
  delete normalizedCredentials.refreshToken;
  delete normalizedCredentials.idToken;

  return {
    data: document,
    session,
    cookies,
    credentials: normalizedCredentials,
    // 复用 OAuth 完成阶段的工作区投影逻辑；原始 Web bundle 仍放在
    // `data`/`web_session` 中，不把投影字段写回原始 session。
    account: {
      credentials: normalizedCredentials,
      extra: {
        email: resolvedEmail,
        ...(workspaceIds[0] ? { workspace_id: workspaceIds[0] } : {}),
        workspaces: Array.isArray(document.workspaces) ? document.workspaces : [],
      },
    },
    web: object(document.web) || {},
    workspaces: Array.isArray(document.workspaces) ? document.workspaces : [],
  };
}

export function validateAuthorizationResult(document, {
  authorizationMode = "oauth",
  email = "",
  accountId = "",
  requireComplete = true,
} = {}) {
  const mode = normalizeAuthorizationMode(authorizationMode);
  if (mode === "web") {
    return validateWebSessionResult(document, { email, accountId });
  }
  const credentials = validateOAuthResult(document, { email, accountId, requireComplete });
  const account = Array.isArray(document?.accounts) ? document.accounts[0] : document;
  return { data: document, account, credentials };
}
