import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browserHeadersForIdentity, createAttemptIdentity } from "./environment-identity.mjs";
import { materializeProxy } from "./proxy-pool.mjs";
import { resolvePythonCommand } from "./python-runtime.mjs";
import { redactSensitive } from "./redact.mjs";
import { childExited, terminateProcessTree } from "./process-tree.mjs";
import {
  assertNoVerificationPage,
  isExplicitVerificationChallenge,
  verificationFailureCode,
} from "./upstream-verification.mjs";
export { proxySupportsSessionRotation, rotateProxySession } from "./proxy-pool.mjs";
import {
  canonicalBrowserProfile,
  compareBrowserProfiles,
  isConcreteBrowserProfile,
} from "./browser-profile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "tls_transport.py");
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SAME_PROXY_RISK_RETRIES = 3;
const DEFAULT_SAME_PROXY_RISK_RETRY_DELAY_MS = 1_000;
const DEFAULT_CLOUDFLARE_SOLVER_TIMEOUT_MS = 70_000;
const MAX_WORKER_LINE_LENGTH = 32 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 16;
const UNCONFIGURED = Symbol("unconfigured");
const PROCESS_PROFILE_CATALOG_CACHE = {
  profiles: null,
  pending: null,
};

export function browserIdentityForTlsProfile(profile, {
  attemptId = "profile-preview",
  locale,
  languages,
  acceptLanguage,
  timezoneId,
} = {}) {
  return createAttemptIdentity({
    attemptId,
    profile,
    locale,
    languages,
    acceptLanguage,
    timezoneId,
  });
}

export class TlsFingerprintTransport {
  constructor({
    enabled = true,
    profile = null,
    attemptId = null,
    browserIdentity = null,
    verbose = false,
    sameProxyRiskRetries = DEFAULT_SAME_PROXY_RISK_RETRIES,
    sameProxyRiskRetryDelayMs = DEFAULT_SAME_PROXY_RISK_RETRY_DELAY_MS,
    cloudflareSolver = true,
    cloudflareSolverTimeoutMs = DEFAULT_CLOUDFLARE_SOLVER_TIMEOUT_MS,
    pythonResolver = resolvePythonCommand,
    spawnImpl = spawn,
    terminateImpl = terminateTlsWorker,
    workerScript = WORKER_SCRIPT,
    responseGraceMs = 1_000,
    startupTimeoutMs = 15_000,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.profile = canonicalBrowserProfile(profile) || null;
    this.identityProfile = this.profile;
    this.attemptId = String(attemptId || "").trim() || randomUUID();
    const suppliedIdentity = browserIdentity && typeof browserIdentity === "object"
      ? browserIdentity
      : null;
    if (suppliedIdentity && suppliedIdentity.profile !== this.profile) {
      const error = new Error("TLS_PROFILE_MISMATCH: browser identity profile does not match transport profile");
      error.code = "TLS_PROFILE_MISMATCH";
      throw error;
    }
    this.identity = suppliedIdentity || (
      isConcreteBrowserProfile(this.profile)
        ? browserIdentityForTlsProfile(this.profile, { attemptId: this.attemptId })
        : null
    );
    this.browserIdentity = this.identity;
    this.verbose = Boolean(verbose);
    this.child = null;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.pending = new Map();
    this.nextId = 1;
    this.configuredProxy = UNCONFIGURED;
    this.configuredProfile = null;
    this.closed = false;
    this.closing = false;
    this.starting = null;
    this.closePromise = null;
    this.terminationPromise = null;
    this.fatalError = null;
    this.cleanupResult = null;
    this.startupAbortPromise = new Promise((resolve) => {
      this.releaseStartupWait = resolve;
    });
    this.pythonResolver = pythonResolver;
    this.spawnImpl = spawnImpl;
    this.terminateImpl = terminateImpl;
    this.workerScript = workerScript;
    this.responseGraceMs = Math.max(0, Math.min(5_000, Number(responseGraceMs) || 0));
    this.startupTimeoutMs = finiteTimeout(startupTimeoutMs, 15_000);
    this.sameProxyRiskRetries = normalizeRetryLimit(sameProxyRiskRetries, DEFAULT_SAME_PROXY_RISK_RETRIES);
    this.sameProxyRiskRetryDelayMs = normalizeRetryLimit(
      sameProxyRiskRetryDelayMs,
      DEFAULT_SAME_PROXY_RISK_RETRY_DELAY_MS,
    );
    this.cloudflareSolver = Boolean(cloudflareSolver);
    this.cloudflareSolverTimeoutMs = normalizeRetryLimit(
      cloudflareSolverTimeoutMs,
      DEFAULT_CLOUDFLARE_SOLVER_TIMEOUT_MS,
    );
  }

  async configure(proxy, { force = false } = {}) {
    if (!this.enabled) return;
    if (!force && this.configuredProxy === (proxy || null) && this.configuredProfile === this.profile) return;
    const requestedProfile = this.profile;
    if (!isConcreteBrowserProfile(requestedProfile)) {
      const error = new Error("TLS profile must be explicitly selected from the supported profile catalog");
      error.code = "TLS_PROFILE_REQUIRED";
      throw error;
    }
    const result = await this.send({
      operation: "configure",
      proxy: proxy || null,
      impersonate: requestedProfile,
      verifyTls: shouldVerifyTlsForProxy(proxy),
    });
    const actualProfile = String(result?.profile || "").trim();
    if (actualProfile !== requestedProfile) {
      const error = new Error(
        `TLS worker selected ${actualProfile || "<empty>"} instead of requested ${requestedProfile}`,
      );
      error.code = "TLS_PROFILE_MISMATCH";
      throw error;
    }
    this.profile = actualProfile;
    const identityProfile = String(result?.identityProfile || actualProfile || this.profile).trim();
    if (identityProfile !== requestedProfile) {
      const error = new Error(
        `TLS worker identity profile ${identityProfile || "<empty>"} does not match requested ${requestedProfile}`,
      );
      error.code = "TLS_PROFILE_MISMATCH";
      throw error;
    }
    this.identityProfile = identityProfile;
    if (!this.identity || this.identity.profile !== identityProfile) {
      this.identity = browserIdentityForTlsProfile(identityProfile, { attemptId: this.attemptId });
      this.browserIdentity = this.identity;
    }
    this.configuredProxy = proxy || null;
    this.configuredProfile = this.profile;
  }

  async resetSession() {
    if (!this.enabled) return;
    await this.configure(this.configuredProxy === UNCONFIGURED ? null : this.configuredProxy, { force: true });
  }

  async listSupportedProfiles() {
    const result = await this.send({ operation: "list_profiles" });
    const profiles = Array.isArray(result?.profiles) ? result.profiles : [];
    return [...new Set(profiles.map((value) => canonicalBrowserProfile(value)))]
      .filter(isConcreteBrowserProfile)
      .sort(compareBrowserProfiles);
  }

  async prepareProxy(proxyTemplate, validationUrl) {
    const template = String(proxyTemplate || "").trim();
    if (!this.enabled) {
      if (template) throw Object.assign(new Error("原生 HTTP 模式不支持授权代理"), { code: "PROXY_TRANSPORT_REQUIRED" });
      return null;
    }
    if (!template) {
      await this.configure(null);
      return null;
    }

    const proxy = materializeProxy(template, this.attemptId);
    let response;
    try {
      // 同一 Attempt 重复准备时保留现有 Session 和 Cookie，不重新轮换 SID。
      await this.configure(proxy);
      const identity = this.requireIdentity();
      response = await this.request("GET", validationUrl, {
        timeoutMs: DEFAULT_TIMEOUT_MS,
        discardBody: false,
        headers: {
          ...browserHeadersForIdentity(identity),
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        },
      });
    } catch (error) {
      if (verificationFailureCode(error) || !isRetryableProxyConnectionError(error)) throw error;
      throw Object.assign(new Error(`PROXY_CONNECTION_RETRY: ${redactProxyError(error.message)}`), {
        code: "PROXY_CONNECTION_RETRY",
      });
    }
    // 与请求层共用正文判断；正常 200 登录页可能透传 cf-mitigated。
    assertNoVerificationPage(response.headers, await response.text(), { status: response.status });
    if (response.status >= 200 && response.status < 400) {
      console.log("[proxy] 代理检测通过，当前授权环境保持原代理和 SID");
      return proxy;
    }
    throw Object.assign(new Error(`PROXY_VALIDATION_FAILED: 代理检测返回 HTTP ${response.status}`), {
      code: "PROXY_VALIDATION_FAILED",
      status: response.status,
    });
  }

  async request(method, url, options = {}) {
    if (options.signal?.aborted) throw options.signal.reason || new DOMException("Aborted", "AbortError");
    if (!this.enabled) {
      const response = await fetch(url, { ...options, method });
      return response;
    }
    if (Object.hasOwn(options, "proxy")) await this.configure(options.proxy || null);
    else if (this.configuredProxy === UNCONFIGURED) await this.configure(null);
    const headers = options.headers instanceof Headers
      ? [...options.headers.entries()]
      : Object.entries(options.headers || {});
    if (this.enabled) {
      const identity = this.requireIdentity();
      const supplied = new Map(headers.map(([name, value]) => [String(name).toLowerCase(), [name, value]]));
      for (const [name, value] of Object.entries(browserHeadersForIdentity(identity))) {
        if (!supplied.has(name)) headers.push([name, value]);
      }
    }
    const body = encodeBody(options.body);
    const documentRequest = headers.some(([key, value]) => key.toLowerCase() === "accept" && /text\/html/i.test(value));
    const request = {
      operation: "request",
      method,
      url,
      headers,
      body,
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      discardBody: Boolean(options.discardBody),
    };
    let result;
    let retries = 0;
    let cloudflareSolveAttempted = false;
    for (;;) {
      try {
        result = await this.send(request, { signal: options.signal });
      } catch (error) {
        if (options.retryRiskControl && this.hasConfiguredProxy() && isRetryableProxyConnectionError(error)) {
          throw new Error(
            `PROXY_CONNECTION_RETRY: ${method} ${safeRequestTarget(url)} failed: ` +
              redactProxyError(error?.message || "proxy connection failed"),
          );
        }
        throw error;
      }
      // 登录接口也可能收到 HTML 验证页。需要人工验证时在重试或重放前停止。
      if (documentRequest || !this.cloudflareSolver) {
        const text = Buffer.from(result.body || "", "base64").toString("utf8");
        assertNoVerificationPage(new Headers(result.headers), text, { url, status: Number(result.status) });
      }
      const riskControl = isRiskControlResult(result);
      if (
        riskControl
        && this.cloudflareSolver
        && !cloudflareSolveAttempted
        && isSupportedCloudflareChallenge(result)
      ) {
        cloudflareSolveAttempted = true;
        try {
          const solved = await this.solveCloudflareChallenge(url, result, headers);
          if (solved?.ok) {
            console.log(`[cloudflare] 安全校验已完成，正在使用原代理会话重放 ${method} 请求。`);
            result = await this.send(request);
            if (!isRiskControlResult(result)) break;
            console.log("[cloudflare] 校验后重放仍返回安全校验，继续执行代理兜底流程。");
          } else {
            console.log(`[cloudflare] 安全校验未通过（HTTP ${Number(solved?.status) || 0}），继续执行代理兜底流程。`);
          }
        } catch (error) {
          console.log(`[cloudflare] 安全校验处理失败：${safeCloudflareError(error)}，继续执行代理兜底流程。`);
        }
      }
      if (!options.retryRiskControl || !isRiskControlResult(result)) break;
      if (!this.hasConfiguredProxy() || retries >= this.sameProxyRiskRetries) {
        if (this.hasConfiguredProxy() && retries > 0) {
          console.log(`[proxy] 同一代理连续重试 ${retries} 次仍触发安全校验，准备更换代理会话。`);
        }
        const error = new Error(
          `PROXY_RISK_CONTROL: ${method} ${safeRequestTarget(url)} returned HTTP ${Number(result.status)} ` +
            `with a security-check page after ${retries} same-proxy retries`,
        );
        // 验证中止交给上层提示人工检查，不再重新排队。
        error.code = "security_challenge_required";
        throw error;
      }
      retries += 1;
      console.log(
        `[proxy] 当前代理出口触发安全校验，保持同一代理重试 ${retries}/${this.sameProxyRiskRetries}。`,
      );
      if (this.sameProxyRiskRetryDelayMs > 0) await delay(this.sameProxyRiskRetryDelayMs);
    }
    const responseHeaders = new Headers();
    const rawSetCookie = [];
    for (const [name, value] of result.headers || []) {
      if (name.toLowerCase() === "set-cookie") rawSetCookie.push(value);
      else responseHeaders.append(name, value);
    }
    Object.defineProperty(responseHeaders, "rawSetCookie", { value: rawSetCookie });
    Object.defineProperty(responseHeaders, "transportCookies", { value: result.cookies || [] });
    const text = result.body ? Buffer.from(result.body, "base64").toString("utf8") : "";
    return {
      status: Number(result.status),
      ok: Number(result.status) >= 200 && Number(result.status) < 300,
      headers: responseHeaders,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }

  async fetch(url, options = {}) {
    return this.request(options.method || "GET", url, options);
  }

  async solveCloudflareChallenge(url, result, headers) {
    const identity = this.requireIdentity();
    const userAgent = headers.find(([name]) => String(name).toLowerCase() === "user-agent")?.[1]
      || identity.userAgent;
    return this.send({
      operation: "solve_cloudflare",
      url,
      challengeBody: result.body || "",
      userAgent: String(userAgent),
      browserIdentity: identity,
      nodeCommand: process.execPath,
      solverTimeoutMs: this.cloudflareSolverTimeoutMs,
      timeoutMs: this.cloudflareSolverTimeoutMs,
    });
  }

  async generateSentinelTokens({ flow, deviceID, pageUrl, includeSessionObserver = true } = {}) {
    if (!this.enabled) {
      throw new Error("动态 Sentinel 令牌需要启用 Python TLS 传输层");
    }
    const identity = this.requireIdentity();
    const resolvedDeviceId = String(deviceID || "").trim();
    if (!resolvedDeviceId) {
      const error = new Error("SENTINEL_DEVICE_ID_REQUIRED: deviceID is required");
      error.code = "SENTINEL_DEVICE_ID_REQUIRED";
      throw error;
    }
    return this.send({
      operation: "generate_sentinel_tokens",
      flow: String(flow || "default"),
      deviceID: resolvedDeviceId,
      pageUrl: String(pageUrl || "https://auth.openai.com/create-account/password"),
      includeSessionObserver: Boolean(includeSessionObserver),
      userAgent: identity.userAgent,
      browserIdentity: Object.freeze({ ...identity, deviceId: resolvedDeviceId }),
      nodeCommand: process.execPath,
      timeoutMs: 120_000,
    });
  }

  hasConfiguredProxy() {
    return this.enabled && this.configuredProxy !== UNCONFIGURED && Boolean(this.configuredProxy);
  }

  requireIdentity() {
    const profile = String(this.identityProfile || this.profile || "").trim();
    if (!profile) {
      const error = new Error("TLS profile must be explicitly selected from the supported profile catalog");
      error.code = "TLS_PROFILE_REQUIRED";
      throw error;
    }
    if (!this.identity || this.identity.profile !== profile) {
      this.identity = browserIdentityForTlsProfile(profile, { attemptId: this.attemptId });
      this.browserIdentity = this.identity;
    }
    return this.identity;
  }

  async send(message, { signal } = {}) {
    if (this.closed || (this.closing && message.operation !== "close")) throw transportClosedError();
    if (signal?.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");
    await this.ensureChild();
    if (this.closed || !this.child) throw this.fatalError || transportClosedError();
    if (signal?.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw Object.assign(new Error("TLS worker request queue is full"), { code: "TLS_WORKER_BUSY" });
    }
    const id = String(this.nextId++);
    const payload = { ...message, id };
    const child = this.child;
    const timeoutMs = finiteTimeout(message.timeoutMs, DEFAULT_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = Object.assign(new Error(`TLS transport timed out after ${timeoutMs}ms`), {
          code: "TLS_WORKER_TIMEOUT",
          diagnostics: { operation: message.operation || "request" },
        });
        // 超时即作废整个有状态 worker；不能让旧操作继续执行并接受迟到结果。
        void this.abortWorker(error).catch(() => {});
      }, timeoutMs + this.responseGraceMs);
      const onAbort = () => {
        const error = signal.reason || new DOMException("Aborted", "AbortError");
        void this.abortWorker(error).catch(() => {});
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
          if (error) void this.abortWorker(workerIoError(error)).catch(() => {});
        });
      } catch (error) {
        void this.abortWorker(workerIoError(error)).catch(() => {});
      }
    });
  }

  async ensureChild() {
    if (this.child) return;
    if (this.starting) {
      try {
        await Promise.race([this.starting, this.startupAbortPromise]);
      } catch (error) {
        if (this.closed || this.closing) throw this.fatalError || transportClosedError();
        throw error;
      }
      if (this.closed || this.closing) throw this.fatalError || transportClosedError();
      return;
    }
    if (this.closed) throw transportClosedError();
    const starting = this.startChild();
    this.starting = starting;
    try {
      try {
        await Promise.race([starting, this.startupAbortPromise]);
      } catch (error) {
        if (this.closed || this.closing) throw this.fatalError || transportClosedError();
        throw error;
      }
      if (this.closed || this.closing) throw this.fatalError || transportClosedError();
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  async startChild() {
    const python = await resolveWorkerPython(this.pythonResolver, this.startupTimeoutMs);
    if (this.closed || this.closing) throw transportClosedError();
    let child;
    try {
      child = this.spawnImpl(python.command, [...python.args, this.workerScript], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32" && process.env.SUB_CONVERT_PROTOCOL_MANAGED !== "1",
        windowsHide: true,
      });
    } catch (error) {
      throw workerStartError(error);
    }
    this.child = child;
    child.tlsOwnProcessGroup = process.platform !== "win32" && process.env.SUB_CONVERT_PROTOCOL_MANAGED !== "1";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.consumeStdout(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-4_000);
    });
    child.stdin.on("error", (error) => { void this.abortWorker(workerIoError(error)).catch(() => {}); });
    child.on("error", (error) => {
      void this.abortWorker(workerStartError(error)).catch(() => {});
    });
    child.on("exit", (code, signal) => {
      if (!this.closed && !this.closing) {
        const error = Object.assign(new Error(`TLS worker exited unexpectedly with ${signal || code}`), {
          code: "TLS_WORKER_EXITED",
          diagnostics: {
            operation: "worker",
            exitCode: Number.isInteger(code) ? code : null,
            signal: signal || null,
            stderrTail: transportDiagnosticText(this.stderrBuffer),
          },
        });
        void this.abortWorker(error).catch(() => {});
      }
    });
    child.on("close", (code, signal) => {
      if (this.child === child) this.child = null;
      if (!this.closed && !this.closing) {
        void this.abortWorker(Object.assign(new Error(`TLS worker exited unexpectedly with ${signal || code}`), {
          code: "TLS_WORKER_EXITED",
        })).catch(() => {});
      }
    });
  }

  consumeStdout(chunk) {
    if (this.closed) return;
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_WORKER_LINE_LENGTH) {
      void this.abortWorker(Object.assign(new Error("TLS worker response exceeds the size limit"), {
        code: "TLS_WORKER_RESPONSE_TOO_LARGE",
      })).catch(() => {});
      return;
    }
    let newline;
    while ((newline = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
        if (!message || typeof message !== "object" || Array.isArray(message)
          || typeof message.ok !== "boolean" || !["string", "number"].includes(typeof message.id)) {
          throw new TypeError("Invalid TLS worker message");
        }
      } catch (error) {
        void this.abortWorker(Object.assign(new Error("TLS worker returned invalid JSON"), {
          code: "TLS_WORKER_INVALID_RESPONSE",
        })).catch(() => {});
        return;
      }
      const pending = this.pending.get(String(message.id));
      if (!pending) continue;
      this.pending.delete(String(message.id));
      pending.cleanup();
      if (message.ok) pending.resolve(message.result);
      else {
        const error = new Error(transportDiagnosticText(message.error || "TLS worker request failed"));
        if (message.code) error.code = String(message.code);
        if (typeof message.diagnostics?.retryable === "boolean") {
          error.retryable = message.diagnostics.retryable;
        }
        if (message.diagnostics) error.diagnostics = safeWorkerDiagnostics(message.diagnostics);
        pending.reject(error);
      }
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      pending.cleanup?.();
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  abortWorker(error, child = this.child) {
    this.fatalError ||= error;
    this.closed = true;
    this.releaseStartupWait?.();
    this.configuredProxy = UNCONFIGURED;
    this.configuredProfile = null;
    this.identityProfile = this.profile;
    this.stdoutBuffer = "";
    this.failPending(error);
    if (!this.terminationPromise && child?.pid) {
      this.terminationPromise = Promise.resolve().then(() => this.terminateImpl(child)).then((result) => {
        this.cleanupResult = result || null;
        if (result?.cleanupVerified === false && this.fatalError && typeof this.fatalError === "object") {
          this.fatalError.diagnostics = {
            ...this.fatalError.diagnostics, cleanupVerified: false, descendantsVerified: false,
          };
        }
        return result;
      }).finally(() => {
        if (this.child === child && childExited(child)) this.child = null;
      });
      // 同时允许 close() 观察清理错误，避免后台拒绝成为未处理异常。
      void this.terminationPromise.catch(() => {});
    }
    if (child && !child.pid && this.child === child) this.child = null;
    return this.terminationPromise || Promise.resolve();
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      await waitForPromiseSettled(this.starting, this.startupTimeoutMs);
      const child = this.child;
      // 共享 PGID / Windows 必须在根仍存活时终止整树；先退出根会丢失后代关系。
      if (child?.tlsOwnProcessGroup && !this.closed && !this.pending.size && !childExited(child)) {
        await this.send({ operation: "close", timeoutMs: 2_000 }).catch(() => {});
      }
      try {
        await this.abortWorker(this.fatalError || transportClosedError(), child);
      } finally {
        this.closed = true;
        this.failPending(transportClosedError());
      }
    })();
    return this.closePromise;
  }
}

export class DirectTlsProfileCatalog {
  constructor({
    transportFactory = null,
  } = {}) {
    const customFactory = typeof transportFactory === "function";
    this.transportFactory = customFactory
      ? transportFactory
      : () => new TlsFingerprintTransport({ enabled: true });
    this.cache = customFactory
      ? { profiles: null, pending: null }
      : PROCESS_PROFILE_CATALOG_CACHE;
  }

  async list() {
    if (this.cache.profiles) return [...this.cache.profiles];
    if (this.cache.pending) return this.cache.pending;

    const operation = this.load();
    this.cache.pending = operation;
    try {
      const profiles = await operation;
      this.cache.profiles = [...profiles];
      return [...this.cache.profiles];
    } finally {
      if (this.cache.pending === operation) this.cache.pending = null;
    }
  }

  async load() {
    const transport = this.transportFactory();
    try {
      if (typeof transport.listSupportedProfiles !== "function") {
        throw new TypeError("TLS profile catalog transport must implement listSupportedProfiles()");
      }
      const profiles = await transport.listSupportedProfiles();
      const filtered = Array.isArray(profiles)
        ? [...new Set(profiles.map((value) => canonicalBrowserProfile(value)))]
          .filter(isConcreteBrowserProfile)
          .sort(compareBrowserProfiles)
        : [];
      return filtered;
    } finally {
      await transport.close();
    }
  }
}

export function shouldUseTlsTransport({ chatgptBase, authBase, nativeHttp = false } = {}) {
  if (nativeHttp) return false;
  return [chatgptBase, authBase].some((value) => {
    try {
      return ["chatgpt.com", "auth.openai.com"].some((host) => new URL(value).hostname === host || new URL(value).hostname.endsWith(`.${host}`));
    } catch {
      return false;
    }
  });
}

async function terminateTlsWorker(child) {
  if (!Number.isInteger(child?.pid) || child.pid <= 0) {
    throw new TypeError("TLS worker PID is required");
  }
  try {
    return await terminateProcessTree(child, { processGroup: Boolean(child.tlsOwnProcessGroup) });
  } catch (error) {
    const timeout = /TIMEOUT/.test(String(error?.code || ""));
    throw Object.assign(new Error(`TLS worker tree cleanup ${timeout ? "timed out" : "failed"} (${child.pid})`), {
      code: timeout ? "ERR_TLS_WORKER_TERMINATE_TIMEOUT" : "ERR_TLS_WORKER_TERMINATE_FAILED",
      cause: error,
    });
  }
}

function encodeBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8").toString("base64");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8").toString("base64");
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body).toString("base64");
  return Buffer.from(String(body), "utf8").toString("base64");
}

function normalizeRetryLimit(value, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function isRiskControlResult(result) {
  const headers = new Map(
    (result?.headers || []).map(([name, value]) => [String(name).toLowerCase(), String(value)]),
  );
  const mitigated = headers.get("cf-mitigated") || headers.get("x-cf-mitigated");
  const status = Number(result?.status);
  const body = result?.body ? Buffer.from(result.body, "base64").toString("utf8") : "";
  if (mitigated && /challenge/i.test(mitigated) && status >= 400) return true;
  if (![400, 403, 409].includes(status)) return false;
  const responseHeaders = new Headers();
  for (const [name, value] of result?.headers || []) responseHeaders.append(name, value);
  return isExplicitVerificationChallenge(responseHeaders, body, { status });
}

function isSupportedCloudflareChallenge(result) {
  if (!result?.body) return false;
  try {
    return /\b_cf_chl_opt\b/.test(Buffer.from(result.body, "base64").toString("utf8"));
  } catch {
    return false;
  }
}

function safeCloudflareError(error) {
  return String(error?.message || error || "未知错误")
    .replace(/https?:\/\/\S+/gi, "<已隐藏地址>")
    .slice(0, 220);
}

function shouldVerifyTlsForProxy(proxyUrl) {
  if (!proxyUrl) return true;
  try {
    const hostname = new URL(proxyUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return !["localhost", "127.0.0.1", "::1"].includes(hostname);
  } catch {
    return true;
  }
}

function isRetryableProxyConnectionError(error) {
  // 本地启动、IPC、资源和配置故障永远不通过换代理修复。
  if (/^(?:PYTHON_|TLS_|SENTINEL_|ENVIRONMENT_)/.test(String(error?.code || ""))) return false;
  const message = String(error?.message || error || "");
  return (
    /\b(?:Timeout|ProxyError|ConnectionError|ConnectError|SSLError)\b/i.test(message)
    || /timed?\s*out|operation timed out/i.test(message)
    || /curl:\s*\((?:5|6|7|18|28|35|47|52|55|56|92)\)/i.test(message)
    || /could not resolve|failed to connect|connection (?:reset|refused|closed|aborted)/i.test(message)
    || /recv failure|send failure|empty reply|unexpected eof|tls connect error/i.test(message)
  );
}

function safeRequestTarget(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForPromiseSettled(promise, timeoutMs) {
  if (!promise) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), finiteTimeout(timeoutMs, 15_000));
    Promise.resolve(promise).then(() => finish(true), () => finish(true));
  });
}

function redactProxyError(message) {
  return transportDiagnosticText(message).slice(0, 320);
}

function transportClosedError() {
  return Object.assign(new Error("TLS transport is closed"), { code: "TLS_TRANSPORT_CLOSED" });
}

function workerIoError(error) {
  return Object.assign(new Error(`TLS worker communication failed: ${redactProxyError(error?.message)}`), {
    code: "TLS_WORKER_IO_ERROR",
    diagnostics: { operation: "worker_io", systemCode: error?.code },
  });
}

function workerStartError(error) {
  return Object.assign(new Error(`TLS worker could not start: ${redactProxyError(error?.message)}`), {
    code: ["EAGAIN", "EWOULDBLOCK", "ENOMEM", "EMFILE", "ENFILE"].includes(error?.code)
      ? "PYTHON_RESOURCE_UNAVAILABLE" : "TLS_WORKER_START_FAILED",
    diagnostics: { operation: "start", systemCode: error?.code },
  });
}

async function resolveWorkerPython(resolver, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("TLS worker runtime discovery timed out"), {
      code: "PYTHON_RUNTIME_PROBE_TIMEOUT", diagnostics: { operation: "start", timeoutMs },
    })), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => resolver()), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function finiteTimeout(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(300_000, Math.ceil(number)) : fallback;
}

function transportDiagnosticText(value) {
  return redactSensitive(String(value || ""), { sensitiveValues: [
    process.env.CHATGPT_LOGIN_PASSWORD, process.env.CHATGPT_TOTP_SECRET, process.env.CHATGPT_NEW_PASSWORD,
  ] }).replace(/(https?|socks5h?):\/\/[^\s/]+:[^\s/@]+@/gi, "$1://<redacted>@").slice(-2_000);
}

function safeWorkerDiagnostics(value) {
  if (!value || typeof value !== "object") return {};
  return {
    ...(typeof value.operation === "string" ? { operation: value.operation.replace(/[^a-z_]/g, "").slice(0, 64) } : {}),
    ...(typeof value.exceptionType === "string" ? { exceptionType: value.exceptionType.replace(/[^A-Za-z0-9_]/g, "").slice(0, 80) } : {}),
    ...(typeof value.systemCode === "string" ? { systemCode: value.systemCode.replace(/[^A-Za-z0-9_]/g, "").slice(0, 80) } : {}),
    ...(Number.isInteger(value.errno) ? { errno: value.errno } : {}),
    ...(typeof value.retryable === "boolean" ? { retryable: value.retryable } : {}),
    ...(Array.isArray(value.frames) ? {
      frames: value.frames.slice(-5).map((frame) => ({
        file: path.basename(String(frame?.file || "")).slice(0, 100),
        line: Number.isInteger(frame?.line) ? frame.line : 0,
        function: String(frame?.function || "").replace(/[^A-Za-z0-9_<>]/g, "").slice(0, 100),
      })),
    } : {}),
  };
}
