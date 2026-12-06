export function createSub2ApiClient({
  fetchImpl = globalThis.fetch,
  timeoutMs = 120_000,
  isClosing = () => false,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("Sub2API client requires fetch");

  const controllers = new Set();
  const requests = new Set();
  let closed = false;
  let closePromise;

  function request(config, endpoint, options = {}) {
    if (closed || isClosing()) return Promise.reject(clientError(503, "Sub2API 请求已因服务关闭而取消"));
    const promise = performRequest(config, endpoint, options);
    requests.add(promise);
    void promise.then(
      () => requests.delete(promise),
      () => requests.delete(promise),
    );
    return promise;
  }

  async function performRequest(config, endpoint, options = {}) {
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    try {
      const response = await fetchImpl(`${config.baseUrl}${endpoint}`, {
        ...options,
        redirect: "manual",
        signal,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-api-key": config.adminApiKey,
          ...(options.headers || {}),
        },
      });
      const text = await response.text();
      signal.throwIfAborted();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const message = redactSensitive(responseMessage(payload, text), {
          sensitiveValues: [config.adminApiKey],
        }).slice(0, 500);
        const error = clientError(
          502,
          `Sub2API 返回 HTTP ${response.status}${message ? `：${message}` : ""}`,
        );
        error.remoteStatus = response.status;
        throw error;
      }
      return payload;
    } catch (error) {
      if (error?.status) throw error;
      if (error?.name === "AbortError") {
        throw clientError(
          closed || isClosing() ? 503 : 504,
          closed || isClosing() ? "Sub2API 请求已因服务关闭而取消" : "Sub2API 请求超时",
        );
      }
      throw clientError(502, `无法连接 Sub2API 后端：${redactSensitive(error.message, { sensitiveValues: [config.adminApiKey] })}`);
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const controller of controllers) controller.abort();
    closePromise = Promise.allSettled([...requests]).then(() => undefined);
    return closePromise;
  }

  return Object.freeze({
    request,
    close,
    get pendingRequests() {
      return requests.size;
    },
    get pendingControllers() {
      return controllers.size;
    },
  });
}

function responseMessage(payload, text) {
  const message = payload?.error?.message || payload?.message || payload?.error || "";
  return typeof message === "string" && message.trim() ? message.trim() : extractMessage(text);
}

function extractMessage(text) {
  const value = String(text || "").trim();
  return value.length <= 500 ? value : value.slice(0, 500);
}

function clientError(status, message) {
  return Object.assign(new Error(message), { status });
}
import { redactSensitive } from "../../redact.mjs";
