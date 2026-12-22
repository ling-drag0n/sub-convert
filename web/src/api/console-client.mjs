import { mergeDownloadPayloads, splitBatches } from "../lib/job-batches.mjs";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MODULE_ACCESS_CODES = new Set(["module_forbidden", "module_denied"]);
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "input", "wheel", "click"];
const RENEW_INTERVAL_MS = 60_000;
const DEFAULT_ACCESS = Object.freeze({
  identity: { kind: "visitor" },
  modules: {},
  limits: {},
  csrf: "",
  policyVersion: 0,
  features: {},
});

// 同源 Cookie 会话客户端：只缓存能力与 CSRF，不把 Key/管理员密码写入浏览器存储。
export function createConsoleClient({
  fetchImpl = (...args) => globalThis.fetch(...args),
  bootstrapTimeoutMs = 8_000,
  now = () => Date.now(),
} = {}) {
  let bootstrapFlight;
  let sessionFlight;
  let sessionController;
  let bootstrapGeneration = 0;
  let identityGeneration = 0;
  let sessionMutation = null;
  let capabilityRefreshFlight;
  const identityRequests = new Set();
  let access = { ...DEFAULT_ACCESS };
  const listeners = new Set();

  function publish(next) {
    const nextAccess = {
      ...DEFAULT_ACCESS,
      ...(next && typeof next === "object" ? next : {}),
      identity: next?.identity || DEFAULT_ACCESS.identity,
      modules: next?.modules || {},
      limits: next?.limits || {},
      features: next?.features || {},
    };
    // 同一账号在另一标签页重新登录时，工作区不变，但旧会话的响应已失效。
    const identityChanged = identityKey(access) !== identityKey(nextAccess) || access.csrf !== nextAccess.csrf;
    access = nextAccess;
    if (identityChanged) invalidateIdentityRequests();
    for (const listener of listeners) listener(access);
    return access;
  }

  function publishInvalid(reason = "authentication_required") {
    return publish({
      ...DEFAULT_ACCESS,
      identity: { kind: "invalid", reason },
    });
  }

  async function rawJson(url, options = {}) {
    const signal = options.signal;
    if (signal?.aborted) throw signal.reason || new DOMException("The operation was aborted", "AbortError");
    const controller = new AbortController();
    let timeout;
    const timeoutPromise = new Promise((_, reject) => {
      timeout = globalThis.setTimeout(() => {
        const error = new Error("请求超时");
        controller.abort(error);
        reject(error);
      }, bootstrapTimeoutMs);
    });
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const requestPromise = Promise.race([
        fetchImpl(url, {
          ...options,
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
      const response = await withAbort(requestPromise, signal);
      return await withAbort(readJson(response), controller.signal);
    } finally {
      globalThis.clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function bootstrap({ force = false, signal } = {}) {
    if (force) {
      bootstrapGeneration += 1;
      bootstrapFlight = undefined;
    }
    if (!bootstrapFlight) {
      const generation = bootstrapGeneration;
      const promise = rawJson("/api/bootstrap")
        .then((data) => {
          if (generation === bootstrapGeneration) publish(data);
          return data;
        })
        .catch((error) => {
          if (generation === bootstrapGeneration && error?.status === 401) {
            publishInvalid(error.code || "session_invalid");
          }
          if (bootstrapFlight?.generation === generation) bootstrapFlight = undefined;
          throw error;
        });
      bootstrapFlight = { generation, promise };
    }
    const flight = bootstrapFlight;
    const result = await withAbort(flight.promise, signal);
    return flight === bootstrapFlight ? access : result;
  }

  function watchActivity(documentRef) {
    let nextRenewal = 0;
    let activeRequest;
    let session;
    // 只有可见页面的真实输入触发续期。轮询、页面加载和定时器均不代表用户活动。
    async function onActivity(event) {
      if (!event.isTrusted || event.repeat || documentRef.visibilityState !== "visible") return;
      if (sessionMutation || !access.csrf || !["admin", "key"].includes(access.identity.kind)) return;
      if (session !== access.csrf) {
        session = access.csrf;
        nextRenewal = 0;
      }
      const current = now();
      if (activeRequest || current < nextRenewal) return;
      const generation = identityGeneration;
      const tracked = trackIdentityRequest();
      activeRequest = tracked.controller;
      nextRenewal = current + RENEW_INTERVAL_MS;
      try {
        const { expiresAt } = await rawJson("/api/auth/session/renew", {
          method: "POST",
          headers: headersFor({ method: "POST" }),
          signal: tracked.signal,
        });
        if (generation !== identityGeneration || tracked.signal.aborted || session !== access.csrf) return;
        // 只更新期限，避免表格、设置和正在编辑的表单因身份广播而重新初始化。
        access = { ...access, identity: { ...access.identity, expiresAt } };
      } catch (error) {
        if (generation !== identityGeneration || tracked.signal.aborted) return;
        if (error.status === 401) publishInvalid(error.code || "session_invalid");
        else nextRenewal = current + 5_000;
      } finally {
        tracked.cleanup();
        activeRequest = undefined;
      }
    }
    for (const name of ACTIVITY_EVENTS) {
      documentRef.addEventListener(name, onActivity, { capture: true, passive: true });
    }
    return () => {
      for (const name of ACTIVITY_EVENTS) documentRef.removeEventListener(name, onActivity, true);
      activeRequest?.abort();
    };
  }

  async function refreshCapabilities({ signal } = {}) {
    if (!capabilityRefreshFlight) {
      const promise = bootstrap({ force: true }).finally(() => {
        if (capabilityRefreshFlight?.promise === promise) capabilityRefreshFlight = undefined;
      });
      capabilityRefreshFlight = { promise };
    }
    return withAbort(capabilityRefreshFlight.promise, signal);
  }

  async function ensureSession({ signal } = {}) {
    // 访客初始化与身份切换共用同一串行边界，避免并发响应互相覆盖 Cookie。
    for (;;) {
      if (sessionMutation) {
        await withAbort(sessionMutation.done, signal);
        continue;
      }
      await bootstrap({ signal });
      if (!sessionMutation) break;
    }
    if (access.identity.kind === "invalid") {
      const error = new Error("当前会话已失效，请重新输入 Key");
      error.code = access.identity.reason || "session_invalid";
      error.status = 401;
      throw error;
    }
    if (access.identity.kind !== "visitor") return access;
    if (!sessionFlight) {
      const controller = new AbortController();
      sessionController = controller;
      const promise = rawJson("/api/auth/guest-session", {
        method: "POST",
        headers: headersFor({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
        body: "{}",
        signal: controller.signal,
      })
        .then(() => bootstrap({ force: true }))
        .finally(() => {
          if (sessionController === controller) {
            sessionFlight = undefined;
            sessionController = undefined;
          }
        });
      sessionFlight = promise;
    }
    return withAbort(sessionFlight, signal);
  }

  async function ensureModule(moduleId, { signal } = {}) {
    await bootstrap({ signal });
    if (access.modules?.[moduleId] !== true) {
      throw new Error(`当前身份未开放「${moduleId}」模块`);
    }
    return access;
  }

  async function refreshCapabilitiesAfterForbidden(response) {
    const code = await responseErrorCode(response);
    if (!MODULE_ACCESS_CODES.has(code)) return;
    try {
      await refreshCapabilities();
    } catch {
      // 原始 403 仍交给调用方；能力刷新失败不重放业务请求。
    }
  }

  function headersFor(options = {}) {
    const headers = new Headers(options.headers || {});
    headers.delete("x-console-token");
    if (WRITE_METHODS.has(String(options.method || "GET").toUpperCase()) && access.csrf) {
      headers.set("x-csrf-token", access.csrf);
    }
    if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return headers;
  }

  async function request(url, options = {}) {
    if (!url.startsWith("/api/") || url.includes("\\") || url.includes("://")) {
      throw new Error("控制台请求必须使用本站 /api/ 路径");
    }
    options.signal?.throwIfAborted();
    const isBootstrap = url === "/api/bootstrap";
    const isAuth = url.startsWith("/api/auth/") || url.startsWith("/api/admin/session");
    const isCapabilities = url === "/api/v1/studio/capabilities";
    if (!isBootstrap && !isAuth && !isCapabilities && options.ensureSession !== false) {
      await ensureSession({ signal: options.signal });
    } else if (isBootstrap || isCapabilities) {
      await bootstrap({ signal: options.signal });
    }
    options.signal?.throwIfAborted();
    const generation = identityGeneration;
    const tracked = trackIdentityRequest(options.signal);
    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        credentials: "include",
        cache: "no-store",
        headers: headersFor(options),
        signal: tracked.signal,
      });
    } catch (error) {
      tracked.cleanup();
      throw error;
    }
    if (response.status === 401 && !isAuth && generation === identityGeneration) {
      identityRequests.delete(tracked.controller);
      publishInvalid("session_invalid");
    }
    if (response.status === 403 && !isBootstrap && !isCapabilities) {
      await refreshCapabilitiesAfterForbidden(response);
    }
    if (generation !== identityGeneration && response.status !== 401) {
      tracked.cleanup();
      void response.body?.cancel().catch(() => {});
      throw discardError();
    }
    if (!response.body || NULL_BODY_STATUSES.has(response.status)
      || String(options.method || "GET").toUpperCase() === "HEAD") {
      tracked.cleanup();
      // 无响应体状态直接释放传输流，避免把空流传给不允许 body 的 Response 构造器。
      void response.body?.cancel().catch(() => {});
      return response;
    }
    // 生命周期覆盖完整响应体，NDJSON/下载也在切换身份时中止，而不只等到响应头。
    const stream = new TransformStream();
    void response.body.pipeTo(stream.writable, { signal: tracked.signal })
      .catch(() => {})
      .finally(tracked.cleanup);
    return new Response(stream.readable, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
  }

  async function json(url, options) {
    const response = await request(url, options);
    const generation = identityGeneration;
    const data = await readJson(response);
    if (generation !== identityGeneration) throw discardError();
    return data;
  }

  async function loginWithKey(key, { signal } = {}) {
    const value = String(key || "").trim();
    if (!value) throw new Error("请输入访问 Key");
    const mutation = beginSessionMutation(signal);
    try {
      await prepareSessionChange(mutation.signal);
      await rawJson("/api/auth/key-session", {
        method: "POST",
        headers: headersFor({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
        body: JSON.stringify({ key: value }),
        signal: mutation.signal,
      });
      sessionFlight = undefined;
      return bootstrap({ force: true, signal: mutation.signal });
    } finally {
      mutation.cleanup();
    }
  }

  async function loginAdmin(username, password, { signal } = {}) {
    const name = String(username || "").trim();
    const value = typeof password === "string" ? password : "";
    if (!name || !value) throw new Error("请输入管理员账号和密码");
    const mutation = beginSessionMutation(signal);
    try {
      await prepareSessionChange(mutation.signal);
      await rawJson("/api/admin/session", {
        method: "POST",
        headers: headersFor({
          method: "POST",
          headers: { "content-type": "application/json" },
        }),
        body: JSON.stringify({ username: name, password: value }),
        signal: mutation.signal,
      });
      sessionFlight = undefined;
      return bootstrap({ force: true, signal: mutation.signal });
    } finally {
      mutation.cleanup();
    }
  }

  async function prepareSessionChange(signal) {
    try {
      await bootstrap({ signal });
    } catch (error) {
      // 过期 Cookie 只影响当前会话；登录请求会用新 Set-Cookie 覆盖它。
      if (error?.status !== 401) throw error;
    }
  }

  async function logoutSession(path, { signal } = {}) {
    const mutation = beginSessionMutation(signal);
    try {
      await readJson(await request(path, {
        method: "DELETE",
        signal: mutation.signal,
        ensureSession: false,
      }));
      sessionFlight = undefined;
      return bootstrap({ force: true, signal: mutation.signal });
    } finally {
      mutation.cleanup();
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    listener(access);
    return () => listeners.delete(listener);
  }

  function beginSessionMutation(signal) {
    signal?.throwIfAborted();
    sessionMutation?.controller.abort(discardError());
    sessionController?.abort(discardError());
    sessionController = undefined;
    sessionFlight = undefined;
    bootstrapGeneration += 1;
    bootstrapFlight = undefined;
    capabilityRefreshFlight = undefined;
    invalidateIdentityRequests();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let settle;
    const mutation = { controller, done: new Promise((resolve) => { settle = resolve; }) };
    sessionMutation = mutation;
    return {
      signal: controller.signal,
      cleanup: () => {
        signal?.removeEventListener("abort", onAbort);
        if (sessionMutation === mutation) sessionMutation = null;
        settle();
      },
    };
  }

  function trackIdentityRequest(signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    identityRequests.add(controller);
    return {
      controller,
      signal: controller.signal,
      cleanup: () => {
        signal?.removeEventListener("abort", onAbort);
        identityRequests.delete(controller);
      },
    };
  }

  function invalidateIdentityRequests() {
    identityGeneration += 1;
    for (const controller of identityRequests) controller.abort(discardError());
    identityRequests.clear();
  }

  async function completed(ids, { signal } = {}) {
    const selected = Array.isArray(ids) ? [...new Set(ids)] : null;
    let jobIds = selected;
    if (!jobIds) {
      jobIds = [];
      let cursor = null;
      do {
        const result = await json("/api/jobs/selection", {
          method: "POST",
          body: JSON.stringify({ cursor }),
          signal,
        });
        for (const job of Array.isArray(result.selection) ? result.selection : []) {
          if (job?.canDownload && job.id) jobIds.push(String(job.id));
        }
        cursor = result.nextCursor || null;
      } while (cursor);
    }
    if (!jobIds.length) throw new Error("还没有可导入的授权结果，请先完成授权任务");
    const payloads = [];
    for (const batch of splitBatches(jobIds)) {
      const data = await json("/api/jobs/download-batch", {
        method: "POST",
        body: JSON.stringify({ ids: batch }),
        signal,
      });
      payloads.push(data);
    }
    const merged = mergeDownloadPayloads(payloads);
    if (merged.type === "authorization-results") {
      return {
        ...merged,
        exported_at: new Date().toISOString(),
      };
    }
    return {
      type: "sub2api-data",
      version: 1,
      exported_at: new Date().toISOString(),
      ...merged,
    };
  }

  return {
    bootstrap,
    ensureSession,
    ensureModule,
    watchActivity,
    request,
    json,
    loginWithKey,
    loginAdmin,
    logoutKey: (options) => logoutSession("/api/auth/key-session", options),
    logoutAdmin: (options) => logoutSession("/api/admin/session", options),
    subscribe,
    get access() { return access; },
    completed,
  };
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException("The operation was aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(signal.reason || new DOMException("The operation was aborted", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

function identityKey(snapshot) {
  const identity = snapshot?.identity || {};
  return `${identity.kind || "visitor"}:${identity.scope || identity.id || ""}`;
}

function discardError() {
  const error = new Error("身份已切换，已丢弃旧请求结果");
  error.name = "AbortError";
  error.code = "identity_changed";
  return error;
}

async function readJson(response) {
  if (response.status === 204) return null;
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error(`本地服务返回了非 JSON 响应（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    const message = typeof data?.error === "string"
      ? data.error
      : data?.error?.message || `请求失败：HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    error.code = typeof data?.code === "string"
      ? data.code
      : typeof data?.error?.code === "string" ? data.error.code : "";
    throw error;
  }
  return data;
}

async function responseErrorCode(response) {
  try {
    return errorCodeFromPayload(await response.clone().json());
  } catch {
    return "";
  }
}

function errorCodeFromPayload(data) {
  if (typeof data?.code === "string") return data.code;
  return typeof data?.error?.code === "string" ? data.error.code : "";
}

const client = createConsoleClient();
export const bootstrapConsole = client.bootstrap;
export const ensureConsoleSession = client.ensureSession;
export const ensureConsoleModule = client.ensureModule;
export const watchSessionActivity = client.watchActivity;
export const consoleFetch = client.request;
export const consoleJson = client.json;
export const loginWithKey = client.loginWithKey;
export const loginAdmin = client.loginAdmin;
export const logoutKey = client.logoutKey;
export const logoutAdmin = client.logoutAdmin;
export const subscribeAccess = client.subscribe;
export const getAccessSnapshot = () => client.access;
export const loadCompletedCredentials = client.completed;
