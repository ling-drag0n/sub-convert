const PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const SID_PATTERN = /(?:\{sid\}|%7bsid%7d)/gi;
export const MAX_PROXY_POOL_SIZE = 200;

// 纯格式合同由管理端、任务入口和协议层共同使用；错误不携带输入凭据。
export function parseProxyPool(value) {
  if (value == null || value === "") return [];
  if (typeof value !== "string" && !Array.isArray(value)) {
    throw invalid("代理池必须是多行文本或地址数组");
  }
  const lines = (Array.isArray(value) ? value : [value]).flatMap((item) => {
    if (typeof item !== "string") throw invalid("代理池每一项必须是地址文本");
    return item.split(/\r?\n/);
  });
  const proxies = new Set();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      proxies.add(normalizeProxy(line.trim()));
    } catch {
      throw invalid(`第 ${index + 1} 行代理格式错误：支持 URL、HOST:PORT、HOST:PORT:USER:PASS 或 USER:PASS@HOST:PORT；{sid} 仅用于用户名或密码`);
    }
    if (proxies.size > MAX_PROXY_POOL_SIZE) {
      throw invalid(`代理池最多包含 ${MAX_PROXY_POOL_SIZE} 条不同地址`);
    }
  }
  return [...proxies];
}

export function normalizeProxyPoolText(value) {
  return parseProxyPool(value).join("\n");
}

export function resolveAuthorizationProxyPool(value, integrations = {}) {
  const custom = normalizeProxyPoolText(value);
  if (custom) return custom;
  const configured = integrations.proxyEnabled === true
    ? normalizeProxyPoolText(integrations.proxyUrl)
    : "";
  if (configured) return configured;
  throw Object.assign(new Error("请填写授权代理；后台默认代理池未启用或未配置，授权不会使用本机 IP"), {
    status: 400, code: "PROXY_REQUIRED",
  });
}

export function proxyHasSid(value) {
  return /\{sid\}|%7bsid%7d/i.test(String(value || ""));
}

export function proxyLabel(value) {
  const url = new URL(value);
  return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`;
}

function normalizeProxy(value) {
  let address = value;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(address)) {
    const credentials = /^(\[[^\]]+\]|[^:/@\s]+):(\d+):([^:]+):(.+)$/.exec(address);
    if (credentials) {
      const [, host, port, user, password] = credentials;
      address = `${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
    } else if (!/^(?:[^/]+@)?(?:\[[^\]]+\]|[^:/@\s]+):\d+$/.test(address)) throw invalid();
    address = `http://${address}`;
  }
  const url = new URL(address);
  if (!PROTOCOLS.has(url.protocol) || !url.hostname || url.port === "0"
    || (url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw invalid();
  }
  if (proxyHasSid(url.hostname) || /[{}]/.test(url.hostname)) throw invalid();
  url.hostname = url.hostname.toLowerCase();
  if (url.protocol === "socks5:" || url.protocol === "socks5h:") url.pathname = "";
  for (const key of ["username", "password"]) {
    // 统一占位符大小写与编码，避免同一模板被重复收入代理池。
    const decoded = decodeURIComponent(url[key]);
    if (/[{}]/.test(decoded.replace(/\{sid\}/gi, ""))) throw invalid();
    url[key] = encodeURIComponent(decoded.replace(/\{sid\}/gi, "{sid}"));
  }
  return url.toString().replace(SID_PATTERN, "{sid}");
}

function invalid(message = "代理格式错误") {
  return Object.assign(new Error(message), { status: 400, code: "INVALID_PROXY_POOL" });
}
