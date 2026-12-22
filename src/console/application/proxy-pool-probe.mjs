import { randomUUID } from "node:crypto";

import {
  parseProxyPool,
  proxyLabel,
} from "../../../shared/proxy-pool.mjs";
import { materializeProxy } from "../../proxy-pool.mjs";
import { TlsFingerprintTransport } from "../../tls-transport.mjs";

const DEFAULT_TARGET = "https://api.ipify.org?format=json";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 3;

/**
 * 创建管理员代理池测活服务。
 *
 * 该服务只负责一轮临时测活，不写入代理池、不持久化结果，也不影响生产授权任务。
 */
export function createProxyPoolProbe({
  getProfiles = async () => [],
  createTransport = (options) => new TlsFingerprintTransport(options),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  now = () => Date.now(),
} = {}) {
  if (typeof getProfiles !== "function") throw new TypeError("getProfiles must be a function");
  if (typeof createTransport !== "function") throw new TypeError("createTransport must be a function");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const probeTimeoutMs = normalizePositive(timeoutMs, DEFAULT_TIMEOUT_MS);
  const probeConcurrency = Math.min(
    DEFAULT_CONCURRENCY,
    Math.max(1, normalizePositive(concurrency, DEFAULT_CONCURRENCY)),
  );
  let active = null;
  let closed = false;
  let closePromise = null;

  async function check(text, { signal } = {}) {
    if (closed) throw serviceClosedError();
    if (active) throw busyError();

    const controller = new AbortController();
    const onAbort = () => controller.abort(abortError());
    if (signal?.aborted) controller.abort(abortError());
    else signal?.addEventListener("abort", onAbort, { once: true });

    const round = {
      controller,
      promise: null,
    };
    active = round;
    round.promise = runRound(text, round).finally(() => {
      signal?.removeEventListener("abort", onAbort);
      if (active === round) active = null;
    });

    return round.promise;
  }

  async function runRound(text, round) {
    round.controller.signal.throwIfAborted();
    let templates;
    try {
      templates = parseProxyPool(text);
    } catch {
      throw invalidPoolError();
    }
    if (!templates.length) {
      throw invalidPoolError();
    }
    const profiles = await withTimeout(getProfiles(), probeTimeoutMs, round.controller.signal);
    const profileList = Array.isArray(profiles)
      ? profiles.map((profile) => String(profile || "").trim()).filter(Boolean)
      : [];
    const profile = profileList[0] || null;
    const results = new Array(templates.length);
    let nextIndex = 0;

    async function worker() {
      for (;;) {
        round.controller.signal.throwIfAborted();
        const index = nextIndex;
        nextIndex += 1;
        if (index >= templates.length) return;
        results[index] = await probeOne(templates[index], index, profile, round);
      }
    }

    const workerCount = Math.min(probeConcurrency, templates.length);
    // 取消后仍等待全部 worker 完成清理，再释放单轮锁，避免新一轮与旧连接重叠。
    const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    const failed = settled.find((item) => item.status === "rejected");
    if (failed) throw failed.reason;
    round.controller.signal.throwIfAborted();
    return { results };
  }

  async function probeOne(template, index, profile, round) {
    const startedAt = now();
    const attemptId = randomUUID();
    const proxy = materializeProxy(template, attemptId);
    const label = proxyLabel(template);
    const transportOptions = {
      enabled: true,
      profile,
      attemptId,
    };
    let transport;
    try {
      transport = createTransport(transportOptions);
      if (!transport || typeof transport.configure !== "function" || typeof transport.request !== "function") {
        throw new TypeError("transport is incomplete");
      }
      const response = await withTimeout(
        configureAndRequest(transport, proxy, round.controller.signal),
        probeTimeoutMs,
        round.controller.signal,
      );
      const numericStatus = Number(response?.status);
      const status = Number.isInteger(numericStatus) ? numericStatus : null;
      if (!(status >= 200 && status < 300)) {
        return resultFailure(index, label, startedAt, now, status, `HTTP ${status ?? "未知"}`);
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        return resultFailure(index, label, startedAt, now, status, "响应不是有效的 JSON IP");
      }
      const ip = typeof payload?.ip === "string" ? payload.ip.trim() : "";
      if (!ip) {
        return resultFailure(index, label, startedAt, now, status, "响应缺少有效 IP");
      }
      return {
        index,
        label,
        ok: true,
        latencyMs: elapsedMs(startedAt, now),
        status,
        ip,
        error: null,
      };
    } catch (error) {
      if (isAbortError(error) || round.controller.signal.aborted) {
        throw abortError();
      }
      return resultFailure(
        index,
        label,
        startedAt,
        now,
        null,
        error?.code === "PROBE_TIMEOUT" ? "代理测活超时" : classifyTransportError(error),
      );
    } finally {
      if (transport) {
        await closeTransport(transport);
      }
    }
  }

  async function configureAndRequest(transport, proxy, signal) {
    signal.throwIfAborted();
    await transport.configure(proxy);
    signal.throwIfAborted();
    return transport.request("GET", DEFAULT_TARGET, {
      timeoutMs: probeTimeoutMs,
      discardBody: false,
    });
  }

  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    if (active) active.controller.abort(abortError());
    closePromise = (async () => {
      const round = active;
      if (round?.promise) await round.promise.catch((error) => {
        if (!isAbortError(error)) throw error;
      });
    })();
    return closePromise;
  }

  return { check, close };
}

function normalizePositive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function resultFailure(index, label, startedAt, now, status, error) {
  return {
    index,
    label,
    ok: false,
    latencyMs: elapsedMs(startedAt, now),
    status,
    ip: null,
    error,
  };
}

function elapsedMs(startedAt, now) {
  return Math.max(0, Number(now()) - Number(startedAt));
}

function classifyTransportError(error) {
  const code = String(error?.code || "").toUpperCase();
  if (code.includes("PROFILE") || code.includes("CONFIG")) return "代理配置失败";
  if (code.includes("TIMEOUT") || /timed out|timeout|超时/i.test(String(error?.message || ""))) {
    return "代理测活超时";
  }
  return "代理请求失败";
}

async function closeTransport(transport) {
  if (typeof transport?.close !== "function") return;
  try {
    await transport.close();
  } catch {
    throw Object.assign(new Error("代理测活进程清理失败"), { code: "PROXY_PROBE_CLEANUP" });
  }
}

function withTimeout(promise, timeout, signal) {
  let timer;
  let settled = false;
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(reject, signal.reason || abortError());
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle(value);
    };
    timer = setTimeout(() => {
      const error = new Error("代理测活超时");
      error.code = "PROBE_TIMEOUT";
      finish(reject, error);
    }, timeout);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function abortError() {
  return new DOMException("代理测活已取消", "AbortError");
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function busyError() {
  return Object.assign(new Error("代理测活正在进行"), {
    status: 409,
    code: "proxy_probe_busy",
  });
}

function serviceClosedError() {
  return Object.assign(new Error("代理测活服务已关闭"), {
    status: 503,
    code: "proxy_probe_closed",
  });
}

function invalidPoolError() {
  return Object.assign(new Error("代理池输入无效"), {
    status: 400,
    code: "proxy_pool_invalid",
  });
}
