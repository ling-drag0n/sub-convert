export function normalizeSub2ApiTarget(value) {
  const address = String(value ?? "").trim();
  if (!address) throw invalidTarget("请填写 Sub2API 后端地址");
  if (!/^https?:\/\//i.test(address)) throw invalidTarget("Sub2API 后端地址必须使用 HTTP 或 HTTPS");
  let url;
  try {
    url = new URL(address);
  } catch {
    throw invalidTarget("Sub2API 后端地址格式不正确");
  }
  if (url.username || url.password || /[?#]/.test(address)) {
    throw invalidTarget("Sub2API 后端地址不接受内嵌凭据、查询参数或片段");
  }
  return url.href.replace(/\/+$/, "");
}

// 同一域名下的不同部署路径也可能属于不同的服务，密钥和资源 ID 只属于原目标。
export function sameSub2ApiTarget(previousUrl, nextUrl) {
  const before = String(previousUrl ?? "").trim();
  const after = String(nextUrl ?? "").trim();
  if (before === after) return true;
  try {
    return normalizeSub2ApiTarget(before) === normalizeSub2ApiTarget(after);
  } catch {
    return false;
  }
}

function invalidTarget(message) {
  return Object.assign(new Error(message), { status: 400, code: "invalid_sub2api_config" });
}
