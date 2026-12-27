import crypto from "node:crypto";

/**
 * 有界的服务端网络操作许可。
 *
 * 每个网络操作只占一个工作区名额；协议任务占用量由 countProtocol 注入，
 * 因此 MFA、测活、OAuth 刷新不会绕过 Key 的最大并发。该模块不负责身份
 * 解析，只消费 access.checkScope/principal.scope。
 */
export function createNetworkAdmission({
  maxConcurrency = 20,
  countProtocol = () => 0,
  checkScope,
  now = () => Date.now(),
} = {}) {
  const configuredLimit = maxConcurrency;
  const active = new Map();
  // 维护按工作区的活跃计数，准入热点无需每次遍历全部网络请求。
  const activeByScope = new Map();
  let reserveTail = Promise.resolve();
  let pendingReservations = 0;
  let reconcileFlight;
  let closePromise;
  let closed = false;

  function count(scope = "") {
    const key = String(scope || "");
    return activeByScope.get(key) || 0;
  }

  function activeCount() {
    return active.size;
  }
  function removeActive(entry) {
    if (!active.delete(entry.id)) return;
    const count = activeByScope.get(entry.scope) || 0;
    if (count > 1) activeByScope.set(entry.scope, count - 1);
    else activeByScope.delete(entry.scope);
  }

  function cancelScope(scope) {
    for (const entry of active.values()) {
      if (entry.scope === scope) entry.controller.abort();
    }
  }

  function reserve(operation) {
    if (closed) return Promise.reject(admissionError(503, "service_closed", "网络服务正在关闭"));
    if (pendingReservations >= 100) {
      return Promise.reject(admissionError(429, "network_admission_busy", "网络准入繁忙，请稍后重试", { retryAfter: 1 }));
    }
    pendingReservations += 1;
    const current = reserveTail.then(operation).finally(() => { pendingReservations -= 1; });
    reserveTail = current.catch(() => {});
    return current;
  }

  async function assertAllowed(principal, module) {
    return reserve(async () => {
      if (closed) throw admissionError(503, "service_closed", "网络服务正在关闭");
      const scope = String(principal?.scope || "");
      if (!scope) throw admissionError(401, "identity_required", "需要有效的工作区身份");
      if (principal.expiresAt && new Date(principal.expiresAt).getTime() <= now()) {
        throw admissionError(401, "session_expired", "工作区会话已过期");
      }
      let currentPrincipal = principal;
      if (typeof checkScope === "function") {
        const allowed = await checkScope(scope, module, principal);
        if (!allowed) throw admissionError(403, "module_denied", "当前工作区未授权此模块");
        if (typeof allowed === "object") currentPrincipal = allowed;
      }
      const globalLimit = positiveInt(
        await resolveLimit(configuredLimit),
        20,
      );
      const globalUsed = active.size;
      if (closed) throw admissionError(503, "service_closed", "网络服务正在关闭");
      if (globalUsed >= globalLimit) {
        throw admissionError(429, "network_capacity_limited", "服务端网络并发已达上限", {
          retryAfter: 1,
        });
      }
      const limit = positiveInt(currentPrincipal.maxConcurrency, globalLimit);
      // countProtocol 是与协议任务池共享的同步窄端口。这里不能 await：
      // await 会在容量快照后让出执行权，队列可能在 active.set 前抢占同一
      // 工作区名额，导致协议任务与网络请求合计超出 maxConcurrency。
      const protocolUsed = countProtocol(scope);
      if (typeof protocolUsed !== "number") {
        throw new TypeError("network admission countProtocol must return a number synchronously");
      }
      const used = count(scope) + nonNegativeInt(protocolUsed);
      if (used >= limit) {
        throw admissionError(429, "workspace_concurrency_limited", "当前工作区并发已达上限", {
          retryAfter: 1,
        });
      }
      let resolveDone;
      const entry = {
        id: crypto.randomUUID(),
        scope,
        module: String(module || ""),
        principal,
        controller: new AbortController(),
        done: new Promise((resolve) => { resolveDone = resolve; }),
        resolveDone,
      };
      active.set(entry.id, entry);
      activeByScope.set(scope, (activeByScope.get(scope) || 0) + 1);
      return entry;
    });
  }

  async function run({
    principal,
    module,
    signal,
    operation,
    onStart,
    onFinish,
  } = {}) {
    if (typeof operation !== "function") throw new TypeError("network admission requires operation");
    const entry = await assertAllowed(principal, module);
    const { controller } = entry;
    const onAbort = () => controller.abort(signal.reason);
    if (signal?.aborted) {
      controller.abort(signal.reason);
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      await onStart?.(entry);
      controller.signal.throwIfAborted();
      const result = await operation(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      removeActive(entry);
      entry.resolveDone();
      await onFinish?.(entry);
    }
  }

  function reconcile(scope = null, module = null) {
    if (reconcileFlight) return reconcileFlight;
    reconcileFlight = performReconcile(scope, module).finally(() => { reconcileFlight = null; });
    return reconcileFlight;
  }
  async function performReconcile(scope = null, module = null) {
    const entries = [...active.values()].filter((entry) =>
      (scope === null || entry.scope === String(scope || ""))
      && (module === null || entry.module === String(module || "")));
    for (const entry of entries) {
      if (entry.principal?.expiresAt && new Date(entry.principal.expiresAt).getTime() <= now()) {
        entry.controller.abort();
        continue;
      }
      if (typeof checkScope === "function") {
        try {
          const allowed = await checkScope(entry.scope, entry.module, entry.principal);
          if (!allowed) entry.controller.abort();
        } catch (error) {
          if ([401, 403, 503].includes(Number(error?.status))) entry.controller.abort();
          else throw error;
        }
      }
    }
    return entries.length;
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      await reserveTail;
      for (const entry of active.values()) entry.controller.abort();
      await Promise.allSettled([...active.values()].map((entry) => entry.done));
      active.clear();
      activeByScope.clear();
    })();
    return closePromise;
  }

  return Object.freeze({
    run,
    count,
    activeCount,
    cancelScope,
    reconcile,
    close,
  });
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

async function resolveLimit(value) {
  return typeof value === "function" ? value() : value;
}

function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

function admissionError(status, code, message, { retryAfter } = {}) {
  const error = Object.assign(new Error(message), { status, code });
  if (retryAfter) error.retryAfter = retryAfter;
  return error;
}
