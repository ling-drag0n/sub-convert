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

function sourceEmails(source) {
  return [
    source.email,
    source.extra?.email,
    source.credentials?.email,
    source.credentials?.email_address,
  ].map(text).filter(Boolean).map((email) => email.toLowerCase());
}

// 这里只检查结果的内部身份一致性；JWT 签名的验证由 OAuth 提供方负责。
export function validateOAuthResult(document, { email, accountId = "", requireComplete = true } = {}) {
  if (!object(document)) throw invalid("invalid_output", "授权结果不是有效的 JSON 对象");
  const expectedEmail = text(email).toLowerCase();
  let source = document;
  if (Array.isArray(document.accounts)) {
    const accounts = document.accounts.filter(object);
    source = accounts.find((account) => sourceEmails(account).includes(expectedEmail));
    if (!source && accounts.length === 1 && !sourceEmails(accounts[0]).length) source = accounts[0];
    if (!source) throw invalid("account_mismatch", "授权结果不属于当前邮箱");
  }
  const credential = object(source.credentials) || object(source.tokens) || source;
  const required = requireComplete ? ["access_token", "refresh_token", "id_token"] : ["access_token"];
  if (required.some((field) => !text(credential[field]))) {
    throw invalid("incomplete_credentials", "授权结果缺少完整的 OAuth 三项凭据");
  }
  const claims = [tokenClaims(credential.access_token), tokenClaims(credential.id_token)];
  const emails = new Set([
    ...sourceEmails(source),
    ...sourceEmails(credential),
    ...claims.flatMap((value) => [value.email, value["https://api.openai.com/profile"]?.email]),
  ].map(text).filter(Boolean).map((value) => value.toLowerCase()));
  if (emails.size > 1 || expectedEmail && [...emails].some((value) => value !== expectedEmail)) {
    throw invalid("account_mismatch", "授权结果中的邮箱与当前任务不一致");
  }
  const accountIds = new Set([
    credential.chatgpt_account_id,
    credential.account_id,
    ...claims.flatMap((value) => [
      value.chatgpt_account_id,
      value.account_id,
      value["https://api.openai.com/auth"]?.chatgpt_account_id,
      value["https://api.openai.com/auth"]?.account_id,
    ]),
  ].map(text).filter(Boolean));
  if (accountIds.size > 1) {
    throw invalid("account_mismatch", "授权结果内部的账号 ID 不一致");
  }
  if (accountId && (accountIds.size !== 1 || !accountIds.has(text(accountId)))) {
    throw invalid("account_mismatch", "授权结果中的账号 ID 与指定账号不一致");
  }
  const workspaceId = text(source.extra?.workspace_id);
  if (workspaceId && accountIds.size && !accountIds.has(workspaceId)) {
    throw invalid("account_mismatch", "授权结果中的空间 ID 与账号 ID 不一致");
  }
  return {
    ...credential,
    email: [...emails][0] || expectedEmail,
    account_id: [...accountIds][0] || undefined,
  };
}
