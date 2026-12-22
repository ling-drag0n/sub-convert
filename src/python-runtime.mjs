import path from "node:path";
import { spawn as defaultSpawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const PROBE_SOURCE = "import curl_cffi";
const MAX_DIAGNOSTIC_TEXT = 240;
const MAX_DIAGNOSTICS = 8;

const runtimeCaches = new WeakMap();
let cacheGeneration = 0;

export async function resolvePythonCommand({
  configured = process.env.TOSUB2_PYTHON,
  platform = process.platform,
  spawnImpl = defaultSpawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const spawnFunction = typeof spawnImpl === "function" ? spawnImpl : defaultSpawn;
  const normalizedPlatform = String(platform || process.platform).trim().toLowerCase() || process.platform;
  const configuredCommand = normalizeConfiguredCommand(configured);
  const timeout = positiveInteger(timeoutMs, DEFAULT_TIMEOUT_MS);
  const cacheTtl = nonNegativeInteger(cacheTtlMs, DEFAULT_CACHE_TTL_MS);
  const cacheKey = `${normalizedPlatform}|${configuredCommand || "<auto>"}`;
  const cache = cacheFor(spawnFunction);
  const now = Date.now();
  const cached = cache.success.get(cacheKey);
  if (cached && cached.expiresAt > now && cacheTtl > 0) return { ...cached.command, args: [...cached.command.args] };
  if (cached) cache.success.delete(cacheKey);
  if (cache.pending.has(cacheKey)) return cloneCommandPromise(cache.pending.get(cacheKey));

  const operation = resolveUncached({
    configuredCommand,
    platform: normalizedPlatform,
    spawnImpl: spawnFunction,
    timeoutMs: timeout,
  }).then((command) => {
    if (cacheTtl > 0) {
      cache.success.set(cacheKey, {
        command: { command: command.command, args: [...command.args] },
        expiresAt: Date.now() + cacheTtl,
      });
    }
    return { ...command, args: [...command.args] };
  }).finally(() => {
    if (cache.pending.get(cacheKey) === operation) cache.pending.delete(cacheKey);
  });
  cache.pending.set(cacheKey, operation);
  return cloneCommandPromise(operation);
}

export function clearPythonRuntimeCache() {
  // WeakMap is intentionally not iterable. A generation invalidates all
  // buckets without retaining every injected test spawn implementation.
  cacheGeneration += 1;
}

function cacheFor(spawnImpl) {
  let cache = runtimeCaches.get(spawnImpl);
  if (!cache || cache.generation !== cacheGeneration) {
    cache = { generation: cacheGeneration, success: new Map(), pending: new Map() };
    runtimeCaches.set(spawnImpl, cache);
  }
  return cache;
}

async function resolveUncached({ configuredCommand, platform, spawnImpl, timeoutMs }) {
  const candidates = configuredCommand
    ? [{ command: configuredCommand, args: [] }]
    : defaultCandidates(platform);
  const failures = [];
  for (const candidate of candidates) {
    try {
      await probeCandidate(candidate, { spawnImpl, timeoutMs });
      return candidate;
    } catch (error) {
      failures.push(error);
      if (configuredCommand || error?.code === "PYTHON_RESOURCE_UNAVAILABLE"
        || error?.diagnostics?.cleanupVerified === false) throw error;
    }
  }
  throw aggregateProbeFailure(failures, { configuredCommand, platform });
}

function defaultCandidates(platform) {
  return platform === "win32"
    ? [{ command: "python", args: [] }, { command: "py", args: ["-3"] }]
    : [{ command: "python3", args: [] }, { command: "python", args: [] }];
}

function probeCandidate(candidate, { spawnImpl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer = null;
    let stdout = "";
    let stderr = "";
    let exitStatus = null;
    let exitSignal = null;
    let killTimer = null;
    let timeoutFailure = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      timer = null;
      killTimer = null;
      child?.stdout?.off?.("data", onStdout);
      child?.stderr?.off?.("data", onStderr);
      child?.off?.("error", onError);
      child?.off?.("close", onClose);
      child?.off?.("exit", onExit);
    };

    const absorbLateError = () => {};
    const finish = (error, status = null, signal = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child?.off?.("error", onError);
      child?.on?.("error", absorbLateError);
      if (error) {
        error.diagnostics = makeDiagnostics(candidate, {
          ...error.diagnostics,
          status,
          signal,
          stderr,
          stdout,
        });
        reject(error);
      } else {
        resolve();
      }
    };

    const onStdout = (chunk) => {
      stdout = appendDiagnosticText(stdout, chunk);
    };
    const onStderr = (chunk) => {
      stderr = appendDiagnosticText(stderr, chunk);
    };
    const onError = (error) => {
      if (timeoutFailure) return;
      const code = classifySpawnError(error);
      finish(probeError(
        code,
        code === "PYTHON_RESOURCE_UNAVAILABLE"
          ? "Python runtime probe could not allocate a process resource"
          : "Python runtime is unavailable",
        { errorCode: error?.code || null },
      ));
    };
    const onClose = (status, signal) => {
      status ??= exitStatus;
      signal ??= exitSignal;
      if (timeoutFailure) {
        timeoutFailure.diagnostics.cleanupVerified = true;
        finish(timeoutFailure, status, signal);
        return;
      }
      if (status === 0 && !signal) {
        finish(null);
        return;
      }
      const code = signal ? "PYTHON_RESOURCE_UNAVAILABLE" : "PYTHON_RUNTIME_UNAVAILABLE";
      finish(probeError(
        code,
        signal
          ? `Python runtime probe exited with signal ${String(signal)}`
          : "Python runtime probe failed to import curl_cffi",
        { status, signal },
      ), status, signal);
    };
    const onExit = (status, signal) => {
      // Node ChildProcess emits `exit` before stdio streams finish and before
      // `close`. Keep the values and let `close` collect the final stderr tail.
      exitStatus = status;
      exitSignal = signal;
    };

    try {
      child = spawnImpl(
        candidate.command,
        [...candidate.args, "-c", PROBE_SOURCE],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } catch (error) {
      onError(error);
      return;
    }

    child?.stdout?.setEncoding?.("utf8");
    child?.stderr?.setEncoding?.("utf8");
    child?.stdout?.on?.("data", onStdout);
    child?.stderr?.on?.("data", onStderr);
    child?.on?.("error", onError);
    child?.once?.("close", onClose);
    child?.once?.("exit", onExit);
    timer = setTimeout(() => {
      if (settled) return;
      timer = null;
      timeoutFailure = probeError(
        "PYTHON_RUNTIME_PROBE_TIMEOUT", "Python runtime probe timed out",
        { timeoutMs, cleanupVerified: false },
      );
      try { child?.kill?.("SIGKILL"); } catch {}
      if (!settled) killTimer = setTimeout(() => finish(timeoutFailure, exitStatus, exitSignal), 1_000);
    }, timeoutMs);
  });
}

function aggregateProbeFailure(failures, { configuredCommand, platform }) {
  const priority = [
    "PYTHON_RESOURCE_UNAVAILABLE",
    "PYTHON_RUNTIME_PROBE_TIMEOUT",
    "PYTHON_RUNTIME_UNAVAILABLE",
  ];
  const selected = priority
    .map((code) => failures.find((error) => error?.code === code))
    .find(Boolean)
    || probeError("PYTHON_RUNTIME_UNAVAILABLE", "Python runtime is unavailable");
  selected.diagnostics = {
    platform,
    configured: Boolean(configuredCommand),
    candidates: failures.slice(0, MAX_DIAGNOSTICS).map((error) => error?.diagnostics || {}),
  };
  return selected;
}

function probeError(code, message, diagnostics = {}) {
  const error = new Error(message);
  error.code = code;
  error.diagnostics = diagnostics;
  return error;
}

function classifySpawnError(error) {
  const code = String(error?.code || "").toUpperCase();
  const message = String(error?.message || error || "").toLowerCase();
  if (["EAGAIN", "EWOULDBLOCK", "ENOMEM", "EMFILE", "ENFILE"].includes(code)
    || /resource temporarily unavailable|resource temporarily exhausted|try again/.test(message)) {
    return "PYTHON_RESOURCE_UNAVAILABLE";
  }
  return "PYTHON_RUNTIME_UNAVAILABLE";
}

function makeDiagnostics(candidate, details = {}) {
  return {
    candidate: safeCommandName(candidate.command),
    args: candidate.args.map((value) => safeText(value, 80)),
    reason: details.errorCode || details.signal
      || (details.timeoutMs ? "timeout" : details.status === 0 ? "ok" : "probe_failed"),
    status: Number.isInteger(details.status) ? details.status : null,
    signal: details.signal ? safeText(details.signal, 40) : null,
    errorCode: details.errorCode ? safeText(details.errorCode, 40) : null,
    timeoutMs: Number.isInteger(details.timeoutMs) ? details.timeoutMs : null,
    ...(typeof details.cleanupVerified === "boolean" ? { cleanupVerified: details.cleanupVerified } : {}),
    stderr: safeText(details.stderr, MAX_DIAGNOSTIC_TEXT),
    stdout: safeText(details.stdout, MAX_DIAGNOSTIC_TEXT),
  };
}

function normalizeConfiguredCommand(value) {
  const command = String(value ?? "").trim();
  return command || "";
}

function cloneCommandPromise(promise) {
  return promise.then((command) => ({ ...command, args: [...command.args] }));
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function nonNegativeInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function appendDiagnosticText(current, chunk) {
  return `${current}${String(chunk ?? "")}`.slice(-MAX_DIAGNOSTIC_TEXT);
}

function safeCommandName(command) {
  const text = String(command || "");
  return path.basename(text.replaceAll("\\", "/")).slice(0, 80) || "<empty>";
}

function safeText(value, limit) {
  return String(value ?? "")
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi, "<redacted>")
    .slice(-limit);
}
