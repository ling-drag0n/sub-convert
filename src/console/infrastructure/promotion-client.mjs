import { randomUUID } from "node:crypto";

import { materializeProxy } from "../../proxy-pool.mjs";
import { TlsFingerprintTransport } from "../../tls-transport.mjs";
import { validateWebSessionResult, webSessionAccessToken } from "../../web-session-result.mjs";

const PROMOTION_URL = "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27";
const PROMOTION_ORIGIN = "https://chatgpt.com";
const PROMOTION_PATH = "/backend-api/accounts/check/v4-2023-04-27";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const PROMOTION_HOST = "chatgpt.com";

/**
 * 查询 ChatGPT Web Session 对应账号的优惠目录。
 *
 * 这是只读客户端：每次查询都创建新的临时 TLS/代理环境，不刷新令牌，
 * 不跟随重定向，也不执行 checkout/redeem 等写操作。
 */
export function createPromotionClient({
  createTransport,
  transportFactory,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const factory = createTransport || transportFactory || ((options) => new TlsFingerprintTransport(options));
  if (typeof factory !== "function") throw new TypeError("createTransport must be a function");

  const requestTimeoutMs = normalizePositive(timeoutMs, DEFAULT_TIMEOUT_MS);
  const active = new Set();
  let closed = false;
  let closePromise = null;

  function check(bundle, { proxyUrl = null, profile = null, signal } = {}) {
    if (closed) return Promise.reject(clientClosedError());

    const controller = new AbortController();
    const attempt = {
      controller,
      transport: null,
      closePromise: null,
      promise: null,
    };
    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort(abortError());
      void closeAttemptTransport(attempt).catch(() => {});
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    active.add(attempt);
    attempt.promise = runCheck(bundle, {
      proxyUrl,
      profile,
      controller,
      attempt,
    }).finally(() => {
      signal?.removeEventListener("abort", onAbort);
      active.delete(attempt);
    });
    return attempt.promise;
  }

  async function runCheck(bundle, { proxyUrl, profile, controller, attempt }) {
    controller.signal.throwIfAborted();
    const normalizedProfile = String(profile || "").trim();
    if (!normalizedProfile) throw coded("TLS_PROFILE_REQUIRED", "优惠检测需要明确的浏览器指纹", 503);

    let validated;
    try {
      validated = validateWebSessionResult(bundle, { requireCookies: false });
    } catch (error) {
      throw sanitizeBundleError(error);
    }
    const accessToken = webSessionAccessToken(validated.data);
    if (!isSafeBearerToken(accessToken)) {
      throw coded("promotion_auth_expired", "Web Session 缺少有效 access token", 502);
    }

    const attemptId = randomUUID();
    let proxy;
    try {
      proxy = materializeProxy(proxyUrl, attemptId);
    } catch (error) {
      throw coded("promotion_network_init", "优惠检测网络环境初始化失败", 502, error);
    }

    const transportOptions = {
      enabled: true,
      profile: normalizedProfile,
      attemptId,
      cloudflareSolver: false,
      sameProxyRiskRetries: 0,
    };
    let transport;
    try {
      transport = factory(transportOptions);
      attempt.transport = transport;
      if (!transport || typeof transport.configure !== "function"
        || typeof transport.request !== "function") {
        throw new TypeError("transport is incomplete");
      }

      const headers = buildHeaders(validated, accessToken);
      return await withTimeout(
        (async () => {
          const response = await configureAndRequest(
            transport, proxy, headers, controller.signal, requestTimeoutMs,
          );
          controller.signal.throwIfAborted();
          return interpretResponse(response, controller.signal);
        })(),
        requestTimeoutMs,
        controller,
      );
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error?.code === "PROMOTION_TIMEOUT") {
        throw coded("promotion_timeout", "优惠接口请求超时", 504, error);
      }
      if (error?.code === "security_challenge_required"
        || error?.code === "security_verification_incomplete"
        || /security.?challenge|verification page|安全验证|挑战页面/i.test(String(error?.message || ""))) {
        throw coded("promotion_security_challenge", "官方要求安全验证，请在官方页面完成后重试", 502, error);
      }
      if (error?.code === "TLS_PROFILE_REQUIRED") throw error;
      if (typeof error?.code === "string" && error.code.startsWith("promotion_")) throw error;
      if (/timed out|timeout|超时/i.test(String(error?.message || ""))) {
        throw coded("promotion_timeout", "优惠接口请求超时", 504, error);
      }
      throw coded("promotion_network_error", "优惠检测请求失败", 502, error);
    } finally {
      await closeAttemptTransport(attempt);
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const attempt of active) {
      if (!attempt.controller.signal.aborted) attempt.controller.abort(abortError());
      void closeAttemptTransport(attempt).catch(() => {});
    }
    closePromise = (async () => {
      const attempts = [...active];
      await Promise.allSettled(attempts.map((attempt) => attempt.promise));
      await Promise.allSettled(attempts.map((attempt) => closeAttemptTransport(attempt)));
    })();
    return closePromise;
  }

  return Object.freeze({ check, close });
}

async function configureAndRequest(transport, proxy, headers, signal, timeoutMs) {
  signal.throwIfAborted();
  await transport.configure(proxy);
  signal.throwIfAborted();
  return transport.request("GET", PROMOTION_URL, {
    headers,
    timeoutMs,
    redirect: "manual",
    retryRiskControl: false,
    discardBody: false,
  });
}

function buildHeaders(validated, accessToken) {
  const cookies = selectCookies(validated.cookies);
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${accessToken}`,
    referer: `${PROMOTION_ORIGIN}/`,
  };
  const cookie = cookieHeader(cookies);
  if (cookie) headers.cookie = cookie;

  const deviceId = safeHeaderValue(
    validated.web?.deviceId
      || cookies.find((item) => item.name.toLowerCase() === "oai-did")?.value,
  );
  if (deviceId) headers["oai-device-id"] = deviceId;
  return headers;
}

function selectCookies(cookies, now = Date.now()) {
  if (!Array.isArray(cookies)) return [];
  const candidates = [];
  const selected = [];
  const seen = new Set();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie !== "object" || Array.isArray(cookie)) continue;
    const name = typeof cookie.name === "string" ? cookie.name.trim() : "";
    const value = typeof cookie.value === "string" ? cookie.value : "";
    if (!isCookieName(name) || !isCookieValue(value)) continue;
    const domain = normalizeCookieDomain(cookie.domain);
    if (!domain || !cookieDomainMatchesRequest(domain, PROMOTION_HOST)) continue;
    const path = normalizeCookiePath(cookie.path);
    if (!path || !cookiePathMatches(path, PROMOTION_PATH)) continue;
    if (isExpired(cookie, now)) continue;
    candidates.push({ name, value, domain, path });
  }
  candidates.sort((left, right) => right.path.length - left.path.length);
  for (const candidate of candidates) {
    if (seen.has(candidate.name)) continue;
    seen.add(candidate.name);
    selected.push(candidate);
  }
  return selected;
}

function cookieHeader(cookies) {
  return cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
}

function normalizeCookieDomain(value) {
  if (typeof value !== "string") return "";
  const domain = value.trim().toLowerCase().replace(/^\.+/, "");
  return /^[a-z0-9.-]+$/.test(domain) ? domain : "";
}

function cookieDomainMatchesRequest(domain, requestHost) {
  // 固定请求只有 chatgpt.com 根域；其父级 com 是公共后缀，不是有效 Cookie 域。
  return requestHost === domain;
}

function normalizeCookiePath(value) {
  if (value === undefined || value === null || value === "") return "/";
  if (typeof value !== "string" || !value.startsWith("/")
    || /[\u0000-\u001f\u007f]/.test(value)) return "";
  return value;
}

function cookiePathMatches(cookiePath, requestPath) {
  if (cookiePath === "/") return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/")
    || requestPath.length === cookiePath.length
    || requestPath[cookiePath.length] === "/";
}

function isExpired(cookie, now) {
  const raw = cookie.expires ?? cookie.expirationDate ?? cookie.expiresAt;
  if (raw === undefined || raw === null || raw === "" || raw === 0) return false;
  const value = typeof raw === "number"
    ? raw * (raw < 10_000_000_000 ? 1_000 : 1)
    : Date.parse(String(raw));
  return !Number.isFinite(value) || value <= now;
}

function isCookieName(value) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value);
}

function isCookieValue(value) {
  return !/[\u0000-\u001f\u007f;]/.test(value);
}

function isSafeBearerToken(value) {
  return typeof value === "string"
    && value.length > 0
    && !/[\s\u0000-\u001f\u007f]/.test(value);
}

function safeHeaderValue(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text && !/[\r\n\u0000-\u001f\u007f]/.test(text) ? text : "";
}

async function interpretResponse(response, signal) {
  const status = Number(response?.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw coded("promotion_invalid_response", "优惠接口返回格式异常", 502);
  }
  if (status >= 300 && status < 400) {
    throw coded("promotion_redirect", "优惠查询返回跳转，请重新检查 Web 登录状态", 502);
  }
  if (status === 401) {
    throw coded("promotion_auth_expired", "Web 登录已失效，请重新获取 Web Session", 502);
  }
  if (status === 403) {
    throw coded("promotion_security_challenge", "官方要求安全验证，请在官方页面完成后重试", 502);
  }
  if (status === 429) {
    throw coded("promotion_rate_limited", "优惠检测请求过于频繁", 429);
  }
  if (status >= 500) {
    throw coded("promotion_upstream_error", "优惠服务暂不可用", 502);
  }
  if (status < 200 || status >= 300) {
    throw coded("promotion_invalid_response", "优惠接口返回格式异常", 502);
  }

  const contentType = response?.headers?.get?.("content-type") || "";
  const { text, value } = await readResponseBody(response, signal);
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw coded("promotion_invalid_response", "优惠接口响应过大", 502);
  }
  if (/^\s*<(?:!doctype\s+html|html|head|body|script|form)\b/i.test(text)
    || /\b_cf_chl_opt\b|cf-challenge|challenge-platform/i.test(text)) {
    throw coded("promotion_security_challenge", "官方要求安全验证，请在官方页面完成后重试", 502);
  }
  if (contentType && !/json/i.test(contentType)) {
    throw coded("promotion_invalid_response", "优惠接口返回格式异常", 502);
  }
  if (value !== undefined) return value;
  try {
    return JSON.parse(text);
  } catch {
    throw coded("promotion_invalid_response", "优惠接口返回格式异常", 502);
  }
}

async function readResponseBody(response, signal) {
  signal.throwIfAborted();
  if (typeof response?.text === "function") {
    const text = await response.text();
    signal.throwIfAborted();
    return { text: typeof text === "string" ? text : String(text ?? ""), value: undefined };
  }
  if (typeof response?.json === "function") {
    const value = await response.json();
    signal.throwIfAborted();
    return { text: JSON.stringify(value), value };
  }
  if (typeof response?.body === "string") return { text: response.body, value: undefined };
  if (response?.body !== undefined) {
    return { text: JSON.stringify(response.body), value: response.body };
  }
  throw coded("promotion_invalid_response", "优惠接口返回格式异常", 502);
}

async function closeAttemptTransport(attempt) {
  if (!attempt?.transport || typeof attempt.transport.close !== "function") return;
  if (!attempt.closePromise) {
    attempt.closePromise = Promise.resolve().then(() => attempt.transport.close()).catch((error) => {
      throw coded("promotion_cleanup_failed", "优惠检测网络环境清理失败", 502, error);
    });
  }
  return attempt.closePromise;
}

function withTimeout(promise, timeoutMs, controller) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      const error = new Error("promotion request timed out");
      error.code = "PROMOTION_TIMEOUT";
      if (!controller.signal.aborted) controller.abort(error);
      finish(reject, error);
    }, timeoutMs);
    const onAbort = () => {
      const reason = controller.signal.reason;
      finish(reject, isAbortError(reason) ? reason : reason || abortError());
    };
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      settle(value);
    };
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function sanitizeBundleError(error) {
  if (error?.code === "incomplete_web_credentials"
    || error?.code === "empty_web_session"
    || error?.code === "missing_web_cookies") {
    return coded("promotion_auth_expired", "Web Session 已失效或缺少会话凭据", 502, error);
  }
  return coded("promotion_invalid_bundle", "Web Session 格式无效", 400, error);
}

function normalizePositive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function coded(code, message, status, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code, status });
}

function abortError() {
  return new DOMException("优惠检测已取消", "AbortError");
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function clientClosedError() {
  return coded("promotion_client_closed", "优惠检测客户端已关闭", 503);
}

export { MAX_RESPONSE_BYTES, PROMOTION_URL };
