import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAttemptIdentity } from "./environment-identity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(__dirname, "tls_transport.py");
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SAME_PROXY_RISK_RETRIES = 3;
const DEFAULT_SAME_PROXY_RISK_RETRY_DELAY_MS = 1_000;
const DEFAULT_CLOUDFLARE_SOLVER_TIMEOUT_MS = 70_000;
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
    maxProxySessionAttempts = 10,
    sameProxyRiskRetries = DEFAULT_SAME_PROXY_RISK_RETRIES,
    sameProxyRiskRetryDelayMs = DEFAULT_SAME_PROXY_RISK_RETRY_DELAY_MS,
    cloudflareSolver = true,
    cloudflareSolverTimeoutMs = DEFAULT_CLOUDFLARE_SOLVER_TIMEOUT_MS,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.profile = String(profile || "").trim() || null;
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
      /^chrome\d+[a-z]?$/i.test(this.profile || "")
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
    this.remainingProxySessionAttempts = normalizeProxyAttemptLimit(maxProxySessionAttempts);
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
    if (!/^chrome\d+[a-z]?$/i.test(String(requestedProfile || ""))) {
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
    return [...new Set(profiles.map((value) => String(value || "").trim()))]
      .filter((value) => /^chrome\d+[a-z]?$/i.test(value));
  }

  async prepareProxy(proxyTemplate, validationUrl) {
    if (!this.enabled) return null;
    const template = String(proxyTemplate || "").trim();
    if (!template) {
      await this.configure(null, { force: true });
      return null;
    }

    const canRotate = proxySupportsSessionRotation(template);
    if (canRotate && this.remainingProxySessionAttempts <= 0) {
      throw new Error("PROXY_RISK_CONTROL: 代理会话检测额度已用尽");
    }
    const maxAttempts = 1;
    if (!canRotate) {
      console.log("[proxy] 未检测到可轮换的会话编号，仅检测当前代理 1 次");
    }
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const proxy = canRotate ? rotateProxySession(template) : template;
      if (canRotate) {
        this.remainingProxySessionAttempts -= 1;
      }
      try {
        await this.configure(proxy, { force: true });
        const identity = this.requireIdentity();
        const response = await this.request("GET", validationUrl, {
          timeoutMs: DEFAULT_TIMEOUT_MS,
          discardBody: false,
          headers: {
            "user-agent": identity.userAgent,
            "accept-language": identity.acceptLanguage,
            "sec-ch-ua": identity.secChUa,
            "sec-ch-ua-mobile": identity.secChUaMobile,
            "sec-ch-ua-platform": identity.secChUaPlatform,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          },
        });
        if (canRotate) console.log(`[proxy-session-attempt] ${randomUUID()}`);
        const challenge = response.headers.get("cf-mitigated") || response.headers.get("x-cf-mitigated");
        if (response.status >= 200 && response.status < 400 && !challenge) {
          console.log(`[proxy] 代理检测通过（第 ${attempt} 次，出口会话 ${maskSession(proxy)}）`);
          return proxy;
        }
        lastError = new Error(`HTTP ${response.status}${challenge ? "，返回安全校验页面" : ""}`);
        if (canRotate) {
          console.log(`[proxy] 本次代理检测失败：${lastError.message}，等待更换会话`);
        } else {
          console.log(`[proxy] 代理检测失败：${lastError.message}`);
        }
      } catch (error) {
        lastError = error;
        if (canRotate) {
          console.log(`[proxy] 本次代理连接失败：${redactProxyError(error.message)}，等待更换会话`);
          throw new Error(`PROXY_CONNECTION_RETRY: ${redactProxyError(error.message)}`);
        } else {
          console.log(`[proxy] 代理连接失败：${redactProxyError(error.message)}`);
        }
      }
    }
    throw new Error(
      canRotate
        ? `PROXY_RISK_CONTROL: 代理本次检测失败：${redactProxyError(lastError?.message || "未知错误")}`
        : `代理检测失败：${redactProxyError(lastError?.message || "未知错误")}`,
    );
  }

  async request(method, url, options = {}) {
    if (!this.enabled) {
      const response = await fetch(url, options);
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
      for (const [name, value] of [
        ["user-agent", identity.userAgent],
        ["accept-language", identity.acceptLanguage],
        ["sec-ch-ua", identity.secChUa],
        ["sec-ch-ua-mobile", identity.secChUaMobile],
        ["sec-ch-ua-platform", identity.secChUaPlatform],
      ]) {
        if (!supplied.has(name)) headers.push([name, value]);
      }
    }
    const body = encodeBody(options.body);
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
        result = await this.send(request);
      } catch (error) {
        if (options.retryRiskControl && this.hasConfiguredProxy() && isRetryableProxyConnectionError(error)) {
          throw new Error(
            `PROXY_CONNECTION_RETRY: ${method} ${safeRequestTarget(url)} failed: ` +
              redactProxyError(error?.message || "proxy connection failed"),
          );
        }
        throw error;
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
        throw new Error(
          `PROXY_RISK_CONTROL: ${method} ${safeRequestTarget(url)} returned HTTP ${Number(result.status)} ` +
            `with a security-check page after ${retries} same-proxy retries`,
        );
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

  async send(message) {
    if (this.closed) throw new Error("TLS transport is closed");
    await this.ensureChild();
    const id = String(this.nextId++);
    const payload = { id, ...message };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`TLS transport timed out after ${message.timeoutMs || DEFAULT_TIMEOUT_MS}ms`));
      }, Number(message.timeoutMs || DEFAULT_TIMEOUT_MS) + 5_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async ensureChild() {
    if (this.child) return;
    const python = findPythonCommand();
    if (!python) {
      throw new Error("未找到可用的 Python curl_cffi 环境，请先运行 python -m pip install -r requirements.txt；也可以设置 TOSUB2_PYTHON 指定 Python 路径");
    }
    this.child = spawn(python.command, [...python.args, WORKER_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.consumeStdout(chunk));
    this.child.stderr.on("data", (chunk) => {
      this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-4_000);
      if (this.verbose) process.stderr.write(`[tls] ${chunk}`);
    });
    this.child.on("error", (error) => this.failPending(error));
    this.child.on("close", (code, signal) => {
      this.child = null;
      this.configuredProxy = UNCONFIGURED;
      this.configuredProfile = null;
      this.identityProfile = this.profile;
      if (!this.closed) this.failPending(new Error(`TLS worker exited unexpectedly with ${signal || code}`));
    });
  }

  consumeStdout(chunk) {
    this.stdoutBuffer += chunk;
    let newline;
    while ((newline = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.failPending(new Error(`TLS worker returned invalid JSON: ${error.message}`));
        continue;
      }
      const pending = this.pending.get(String(message.id));
      if (!pending) continue;
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else {
        const error = new Error(String(message.error || "TLS worker request failed"));
        if (message.code) error.code = String(message.code);
        pending.reject(error);
      }
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async close() {
    if (this.closed && !this.child) return;
    if (!this.child) {
      this.closed = true;
      return;
    }
    const child = this.child;
    if (!this.closed) {
      await this.send({ operation: "close", timeoutMs: 2_000 }).catch(() => {});
    }
    this.closed = true;
    if (this.child === child && !childExited(child)) {
      try {
        await terminateTlsWorker(child);
      } catch (error) {
        this.failPending(error);
        throw error;
      }
    }
    if (this.child === child) this.child = null;
    this.failPending(new Error("TLS transport closed"));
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
        ? [...new Set(profiles.map((value) => String(value || "").trim()))]
          .filter((value) => /^chrome\d+[a-z]?$/i.test(value))
          .sort(compareChromeProfiles)
        : [];
      return filtered;
    } finally {
      await transport.close();
    }
  }
}

function compareChromeProfiles(left, right) {
  const leftMatch = /^chrome(\d+)([a-z]?)$/i.exec(left);
  const rightMatch = /^chrome(\d+)([a-z]?)$/i.exec(right);
  return Number(rightMatch?.[1] || 0) - Number(leftMatch?.[1] || 0)
    || String(rightMatch?.[2] || "").localeCompare(String(leftMatch?.[2] || ""));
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

function findPythonCommand() {
  const configured = String(process.env.TOSUB2_PYTHON || "").trim();
  const candidates = configured
    ? [{ command: configured, args: [] }]
    : process.platform === "win32"
      ? [{ command: "python", args: [] }, { command: "py", args: ["-3"] }]
      : [{ command: "python3", args: [] }, { command: "python", args: [] }];
  for (const candidate of candidates) {
    const check = spawnSync(candidate.command, [...candidate.args, "-c", "import curl_cffi"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (check.status === 0) return candidate;
  }
  return null;
}

function terminateTlsWorker(child) {
  if (!Number.isInteger(child?.pid) || child.pid <= 0) {
    throw new TypeError("TLS worker PID is required");
  }
  if (process.platform !== "win32") {
    signalTlsWorkerGroup(child, "SIGTERM");
    return waitForChildExit(child).catch((error) => {
      if (error?.code !== "ERR_TLS_WORKER_STOP_TIMEOUT") throw error;
      signalTlsWorkerGroup(child, "SIGKILL");
      return waitForChildExit(child);
    });
  }
  return new Promise((resolve, reject) => {
    const terminator = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      terminator.kill?.("SIGKILL");
      reject(Object.assign(
        new Error(`taskkill timed out while terminating TLS worker tree ${child.pid}`),
        { code: "ERR_TLS_WORKER_TERMINATE_TIMEOUT" },
      ));
    }, 5_000);
    const settle = (operation) => {
      clearTimeout(timer);
      operation();
    };
    terminator.once("error", (error) => settle(() => reject(error)));
    terminator.once("close", (code, signal) => settle(() => {
      if (code === 0 || childExited(child)) {
        waitForChildExit(child).then(resolve, reject);
        return;
      }
      reject(Object.assign(
        new Error(`taskkill failed for TLS worker tree ${child.pid} (${signal || code})`),
        { code: "ERR_TLS_WORKER_TERMINATE_FAILED" },
      ));
    }));
  });
}

function signalTlsWorkerGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function waitForChildExit(child, timeoutMs = 2_000) {
  if (childExited(child)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.off("close", onClose);
      reject(Object.assign(
        new Error(`TLS worker did not exit after termination (${child.pid})`),
        { code: "ERR_TLS_WORKER_STOP_TIMEOUT" },
      ));
    }, timeoutMs);
    child.once("close", onClose);
  });
}

function childExited(child) {
  return (
    (child?.exitCode !== null && child?.exitCode !== undefined)
    || Boolean(child?.signalCode)
  );
}

function encodeBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8").toString("base64");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8").toString("base64");
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body).toString("base64");
  return Buffer.from(String(body), "utf8").toString("base64");
}

export function rotateProxySession(proxyUrl) {
  const parsed = new URL(proxyUrl);
  const username = decodeURIComponent(parsed.username);
  const rotatedUsername = username.replace(/(^|-)sid-[A-Za-z0-9]+(?=-|$)/, `$1sid-${randomSessionId()}`);
  if (rotatedUsername !== username) {
    parsed.username = rotatedUsername;
    return parsed.toString();
  }

  const password = decodeURIComponent(parsed.password);
  const rotatedPassword = rotateKookeeySession(password);
  if (rotatedPassword !== password) parsed.password = rotatedPassword;
  return parsed.toString();
}

export function proxySupportsSessionRotation(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const username = decodeURIComponent(parsed.username);
    if (/(^|-)sid-[A-Za-z0-9]+(?=-|$)/.test(username)) return true;
    return rotateKookeeySession(decodeURIComponent(parsed.password)) !== decodeURIComponent(parsed.password);
  } catch {
    return false;
  }
}

function rotateKookeeySession(password) {
  const match = /^(.*-[A-Za-z]{2})-([0-9]{8})-(\d+m)$/i.exec(password);
  if (!match) return password;
  return `${match[1]}-${randomNumericSessionId()}-${match[3]}`;
}

function randomSessionId() {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from({ length: 8 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
}

function randomNumericSessionId() {
  return String(Math.floor(10_000_000 + Math.random() * 90_000_000));
}

function normalizeProxyAttemptLimit(value) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 10;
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
  if (mitigated && /challenge/i.test(mitigated)) return true;
  const status = Number(result?.status);
  const contentType = headers.get("content-type") || "";
  const body = result?.body ? Buffer.from(result.body, "base64").toString("utf8") : "";
  const challengePage = /Just a moment|cdn-cgi|challenge-platform|cf-challenge/i.test(body);
  if (status === 403) return /text\/html/i.test(contentType) || challengePage;
  const htmlPage = /text\/html/i.test(contentType) || /<(?:!doctype\s+html|html|head|body)\b/i.test(body);
  return [400, 409].includes(status) && htmlPage && challengePage;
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

function maskSession(proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    const username = decodeURIComponent(parsed.username);
    const password = decodeURIComponent(parsed.password);
    const source = /(^|-)sid-[A-Za-z0-9]+(?=-|$)/.test(username) ? username : password;
    const fingerprint = createHash("sha256").update(source).digest("hex").slice(0, 6);
    if (/(^|-)sid-[A-Za-z0-9]+(?=-|$)/.test(username)) {
      return username.replace(/(sid-)[A-Za-z0-9]+/, `$1<redacted:${fingerprint}>`);
    }
    return `${username || "proxy"}-session-<redacted:${fingerprint}>`;
  } catch {
    return "<redacted>";
  }
}

function redactProxyError(message) {
  return String(message || "").replace(/(https?|socks5h?):\/\/[^\s/]+:[^\s/@]+@/gi, "$1://<redacted>@").slice(0, 220);
}
