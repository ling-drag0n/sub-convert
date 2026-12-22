import { createHash } from "node:crypto";
import { redactSensitive } from "../../redact.mjs";

export function monitorBackendIdentity(config) {
  return createHash("sha256").update(String(config?.baseUrl || "")).digest("hex").slice(0, 24);
}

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

  async function performRequest(config, endpoint, { sensitiveValues = [], ...options }) {
    const controller = new AbortController();
    controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const clean = (value) => redactSensitive(value, {
      sensitiveValues: [config.adminApiKey, ...sensitiveValues],
    }).slice(0, 500);
    try {
      signal.throwIfAborted();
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
        const message = clean(responseMessage(payload));
        const error = clientError(
          502,
          `Sub2API 返回 HTTP ${response.status}${message ? `：${message}` : ""}`,
        );
        error.remoteStatus = response.status;
        if ([400, 401, 403, 404, 405, 413, 422].includes(response.status)) {
          error.code = "sub2api_rejected";
        }
        throw error;
      }
      return payload;
    } catch (error) {
      if (error?.remoteStatus) throw error;
      if (signal.aborted || error?.name === "AbortError") {
        throw clientError(
          closed || isClosing() ? 503 : 504,
          closed || isClosing() ? "Sub2API 请求已因服务关闭而取消" : "Sub2API 请求超时",
        );
      }
      throw clientError(502, `无法连接 Sub2API 后端：${clean(error.message)}`);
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

function responseMessage(payload) {
  const message = payload?.error?.message || payload?.message || payload?.error || "";
  return typeof message === "string" ? message.trim() : "";
}

function clientError(status, message) {
  return Object.assign(new Error(message), { status });
}
