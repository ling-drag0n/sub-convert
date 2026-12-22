const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" ? value.trim() : "";

function accessToken(value) {
  const tokens = [...new Set([
    value?.accessToken, value?.access_token,
    value?.credentials?.access_token, value?.credentials?.accessToken,
    value?.tokens?.access_token, value?.tokens?.accessToken,
  ].map(text).filter(Boolean))];
  if (tokens.length !== 1 || /\s/.test(tokens[0])) {
    throw new Error("所选结果缺少有效 AT，或 AT 字段不一致");
  }
  return tokens[0];
}

function copyEntry(entry, kind) {
  const data = entry?.data;
  if (!isObject(data)) throw new Error("所选账号的授权结果尚未就绪");
  const web = data.type === "chatgpt-web-session";
  const session = web && isObject(data.session) ? data.session : null;
  if (kind === "session" && (!session || !Object.keys(session).length)) {
    throw new Error("复制 Session 需要所选账号全部具有原始 Web Session");
  }
  const credential = web ? data.credentials
    : Array.isArray(data.accounts) ? data.accounts.length === 1 ? data.accounts[0]?.credentials : null
      : data;
  if (!isObject(credential)) throw new Error("所选账号的授权结果缺少凭据");
  const token = accessToken(credential);
  if (web && (!session || accessToken(session) !== token)) {
    throw new Error("所选 Web Session 与 AT 不一致，请重新获取结果");
  }
  const expectedEmail = text(entry.email).toLowerCase();
  const emails = [...new Set([
    expectedEmail, text(credential.email).toLowerCase(),
    text(session?.user?.email).toLowerCase(),
  ].filter(Boolean))];
  if (emails.length > 1) throw new Error("所选账号与授权结果邮箱不一致");
  return { session, token };
}

// Session 指 /api/auth/session 原始 JSON；不转换 OAuth、不拼造 Cookie 或令牌。
export function buildAuthorizationCopyText(entries, kind) {
  if (!["session", "at"].includes(kind)) throw new Error("复制类型无效");
  if (!Array.isArray(entries) || !entries.length) throw new Error("请先勾选已完成的账号");
  const values = entries.map((entry) => copyEntry(entry, kind));
  return values.map(({ session, token }) =>
    kind === "at" ? token : JSON.stringify(session)).join("\n");
}
