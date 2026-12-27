#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { pathToFileURL } from "node:url";
import {
  browserIdentityForTlsProfile,
  shouldUseTlsTransport,
  TlsFingerprintTransport,
} from "./tls-transport.mjs";
import { browserHeadersForIdentity, createAttemptIdentity } from "./environment-identity.mjs";
import { parseProxyPool } from "../shared/proxy-pool.mjs";
import { normalizeAuthorizationMode } from "../shared/authorization-mode.mjs";
import { normalizeAuthorizationProfile } from "../shared/authorization-profile.mjs";
import {
  readSessionFromEnv,
  runSIWCCallbackLogin,
  validateSIWCLoginOrigins,
} from "./siwc-login.mjs";
import { normalizeSIWCCallbackSession } from "../shared/siwc-contract.mjs";
import { validateOAuthResult } from "./oauth-result.mjs";
import { validateOAuthCallback, validateOAuthCheckpointContext } from "./oauth-transaction.mjs";
import { requestOAuthTokenResponse } from "./oauth-token-request.mjs";
import { withOAuthRefreshLock } from "./oauth-refresh-lock.mjs";
import { normalizeOAuthWorkspaces, selectOAuthWorkspace } from "./oauth-workspaces.mjs";
import { buildWebSessionResult, webSessionAccessToken } from "./web-session-result.mjs";
import { hasWebSessionCookie } from "./web-session-cookies.mjs";
import { runtimeDiagnosticText, runtimeErrorText } from "./runtime-diagnostics.mjs";
import {
  assertNoVerificationPage,
  isExplicitVerificationChallenge,
  verificationFailureCode,
  verificationFailures,
} from "./upstream-verification.mjs";

const DEFAULT_CHATGPT_BASE = "https://chatgpt.com";
const DEFAULT_AUTH_BASE = "https://auth.openai.com";
const DEFAULT_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const DEFAULT_CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
const DEFAULT_OUT = "tmp/chatgpt-protocol-session.json";
const DEFAULT_SUB2API_OUT = "tmp/sub2api-import-oauth.json";
const DEFAULT_TOTP_RESULT = "tmp/chatgpt-totp-setup.json";
const DEFAULT_PASSWORD_ADD_RESULT = "tmp/chatgpt-password-add-result.json";
const DEFAULT_TIMEOUT_MS = 30_000;
const PROFILE_MIN_AGE = 20;
const PROFILE_MAX_AGE = 50;
const PROFILE_FIRST_NAMES = [
  "Alex", "Avery", "Blake", "Cameron", "Casey", "Drew", "Emerson", "Hayden",
  "Jamie", "Jordan", "Logan", "Morgan", "Parker", "Quinn", "Reese", "Taylor",
];
const PROFILE_LAST_NAMES = [
  "Adams", "Baker", "Brooks", "Carter", "Clark", "Collins", "Cooper", "Evans",
  "Foster", "Gray", "Hall", "Hayes", "Morgan", "Perry", "Reed", "Walker",
];
const HAR_ADD_PHONE_COOKIE_NAMES = new Set([
  "oai-login-csrf_dev_3772291445",
  "oai-did",
  "rg_context",
  "iss_context",
  "oaicom-stable-id",
  "_cfuvid",
  "cf_clearance",
  "__cf_bm",
  "auth_provider",
  "login_session",
  "hydra_redirect",
  "oai-client-auth-session",
  "oai-client-auth-info",
  "usc_o1a21GmV3HrblEv81QfM5Rd2",
  "unified_session_manifest",
  "auth-session-minimized",
  "auth-session-minimized-client-checksum",
  "__cflb",
  "oai-sc",
  "_dd_s",
]);
function browserIdentityForTransport(transport) {
  if (transport?.browserIdentity) return transport.browserIdentity;
  const profile = String(transport?.identityProfile || transport?.profile || "").trim();
  if (!profile) {
    if (transport?.enabled) {
      const error = new Error("TLS profile must be explicitly selected from the supported profile catalog");
      error.code = "TLS_PROFILE_REQUIRED";
      throw error;
    }
    return null;
  }
  return browserIdentityForTlsProfile(profile);
}

function browserHeadersForTransport(transport) {
  return browserHeadersForIdentity(browserIdentityForTransport(transport));
}

function resolveClientDeviceId(client, chatgptBase) {
  const deviceId = String(
    client?.jar?.value("oai-did", `${chatgptBase}/`)
    || client?.deviceId
    || client?.browserIdentity?.deviceId
    || "",
  ).trim();
  if (!deviceId) {
    const error = new Error("ENVIRONMENT_DEVICE_ID_REQUIRED: authorization attempt has no device ID");
    error.code = "ENVIRONMENT_DEVICE_ID_REQUIRED";
    throw error;
  }
  client.setDeviceId(deviceId);
  return deviceId;
}

class CookieJar {
  constructor(cookies = []) {
    this.cookies = Array.isArray(cookies)
      ? cookies.filter(isStoredCookie).map((cookie) => ({ ...cookie }))
      : [];
  }

  setFromResponse(url, headers) {
    for (const line of getSetCookie(headers)) {
      const cookie = parseSetCookie(line, url);
      if (!cookie) continue;
      const idx = this.cookies.findIndex(
        (item) =>
          item.name === cookie.name &&
          item.domain === cookie.domain &&
          item.path === cookie.path,
      );
      if (cookie.expires && cookie.expires <= Date.now()) {
        if (idx >= 0) this.cookies.splice(idx, 1);
        continue;
      }
      if (idx >= 0) this.cookies[idx] = cookie;
      else this.cookies.push(cookie);
    }
  }

  headerFor(url) {
    const target = new URL(url);
    const now = Date.now();
    this.cookies = this.cookies.filter((item) => !item.expires || item.expires > now);
    return this.cookies
      .filter((item) => cookieMatches(item, target))
      .map((item) => `${item.name}=${item.value}`)
      .join("; ");
  }

  namesFor(url) {
    const target = new URL(url);
    const now = Date.now();
    this.cookies = this.cookies.filter((item) => !item.expires || item.expires > now);
    return this.cookies
      .filter((item) => cookieMatches(item, target))
      .map((item) => item.name);
  }

  has(name) {
    return this.cookies.some((item) => item.name === name);
  }

  value(name, url = null) {
    const target = url ? new URL(url) : null;
    const found = this.cookies.find((item) => item.name === name && (!target || cookieMatches(item, target)));
    return found?.value || null;
  }

  merge(cookies) {
    for (const rawCookie of Array.isArray(cookies) ? cookies : []) {
      if (!isStoredCookie(rawCookie)) continue;
      const cookie = { ...rawCookie, domain: rawCookie.domain.replace(/^\./, "").toLowerCase() };
      const idx = this.cookies.findIndex(
        (item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path,
      );
      if (cookie.expires && cookie.expires <= Date.now()) {
        if (idx >= 0) this.cookies.splice(idx, 1);
      } else if (idx >= 0) this.cookies[idx] = cookie;
      else this.cookies.push(cookie);
    }
  }

  toJSON() {
    return this.cookies;
  }

  static fromJSON(cookies) {
    return new CookieJar(cookies);
  }
}

class ProtocolClient {
  constructor(options = {}) {
    this.jar = options.jar || new CookieJar();
    this.requestedWorkspaceId = options.requestedWorkspaceId || "";
    this.workspaces = normalizeOAuthWorkspaces(options.workspaces);
    this.oauthRedirectUri = options.oauthRedirectUri || null;
    this.verbose = Boolean(options.verbose);
    this.debugAuth = Boolean(options.debugAuth);
    this.transport = options.transport || null;
    this.browserIdentity = options.browserIdentity || this.transport?.browserIdentity || null;
    const cookieDeviceId = this.jar.value("oai-did");
    this.deviceId = cookieDeviceId
      || String(options.deviceId || "").trim()
      || String(this.browserIdentity?.deviceId || "").trim()
      || null;
    if (!cookieDeviceId && this.deviceId) this.setDeviceId(this.deviceId);
  }

  setDeviceId(deviceId) {
    const normalized = String(deviceId || "").trim();
    if (!normalized) return null;
    this.deviceId = normalized;
    this.jar.merge(["chatgpt.com", "openai.com"].map((domain) => ({
      name: "oai-did",
      value: normalized,
      domain,
      path: "/",
      secure: true,
      expires: null,
    })));
    return normalized;
  }

  async rawFetch(url, options = {}) {
    if (this.transport) return this.transport.fetch(url, { ...options, retryRiskControl: true });
    return fetch(url, options);
  }

  async request(method, url, options = {}) {
    const targetUrl = new URL(url);
    const headers = new Headers(options.headers || {});
    for (const [name, value] of Object.entries(browserHeadersForTransport(this.transport))) {
      headers.set(name, value);
    }
    if (options.userAgent) headers.set("user-agent", options.userAgent);

    if (!headers.has("accept")) {
      headers.set("accept", options.accept || "application/json, text/plain, */*");
    }
    if (options.referer) headers.set("referer", options.referer);
    if (options.origin) headers.set("origin", options.origin);

    const cookie = this.jar.headerFor(url);
    if (cookie) headers.set("cookie", cookie);

    if (
      method !== "GET" &&
      (targetUrl.hostname === "auth.openai.com" || targetUrl.pathname.startsWith("/api/accounts/"))
    ) {
      headers.set("x-access-flow-invocation-id", crypto.randomUUID());
      headers.set("sec-fetch-site", "same-origin");
      headers.set("sec-fetch-mode", "cors");
      headers.set("sec-fetch-dest", "empty");
      headers.set("priority", "u=1, i");
      if (options.json) headers.set("accept", "application/json");
    }

    let body = options.body;
    if (options.json) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    } else if (options.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(options.form).toString();
    }

    if (this.verbose) {
      console.error(`> ${method} ${safeUrl(url)}`);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await this.rawFetch(url, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      });
      this.jar.setFromResponse(url, res.headers);
      this.jar.merge(res.headers.transportCookies);
      text = await res.text();
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(`${method} ${safeUrl(url)} timed out after ${options.timeoutMs || DEFAULT_TIMEOUT_MS}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    const location = res.headers.get("location");
    if (this.verbose) {
      const suffix = location ? ` -> ${safeUrl(new URL(location, url).toString())}` : "";
      console.error(`< ${method} ${safeUrl(url)} ${res.status}${suffix}`);
    }

    assertNoVerificationPage(res.headers, text, { url, status: res.status });
    if (isRiskControlResponse(res, text)) {
      throw new Error(
        `PROXY_RISK_CONTROL: ${method} ${safeUrl(url)} returned HTTP ${res.status} with a security-check page`,
      );
    }

    return { res, text, location: location ? new URL(location, url).toString() : null, url };
  }

  async follow(url, options = {}) {
    let current = url;
    let last = null;
    for (let i = 0; i < (options.maxRedirects || 12); i += 1) {
      if (isOAuthCallbackUrl(current, this.oauthRedirectUri)
        || this.oauthCallbackBoundary?.(current)) return { finalUrl: current, last };
      last = await this.request("GET", current, {
        accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        referer: options.referer,
      });
      if (last.res.status >= 400) assertOk(last, `GET ${current}`);
      if (![301, 302, 303, 307, 308].includes(last.res.status) || !last.location) {
        return { finalUrl: current, last };
      }
      if (typeof options.stopAt === "function" && options.stopAt(last.location, last)) {
        return { finalUrl: last.location, last };
      }
      current = last.location;
    }
    throw new Error(`Too many redirects from ${url}`);
  }

  async getJson(method, url, options = {}) {
    const result = await this.request(method, url, options);
    assertOk(result, `${method} ${url}`);
    try {
      return { data: JSON.parse(result.text), result };
    } catch {
      throw new Error(`Expected JSON from ${url}, got: ${result.text.slice(0, 160)}`);
    }
  }
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const authorizationMode = normalizeAuthorizationMode(
    args.authorizationMode || (args.webOnly ? "web" : "oauth"),
  );
  for (const key of ["oauthProfile", "resultMode"]) {
    if (Object.hasOwn(args, key) && (typeof args[key] !== "string" || !args[key].trim())) {
      throw new Error(`${key === "oauthProfile" ? "--oauth-profile" : "--result-mode"} requires a value`);
    }
  }
  const oauthProfile = normalizeAuthorizationProfile(
    args.oauthProfile || process.env.SUB_CONVERT_OAUTH_PROFILE,
  );
  const resultMode = String(
    args.resultMode || process.env.SUB_CONVERT_RESULT_MODE || (oauthProfile === "siwc" ? "callback" : "token"),
  ).trim().toLowerCase();
  if (!["token", "callback"].includes(resultMode)) {
    throw new Error("--result-mode must be one of: token, callback");
  }
  if (oauthProfile === "siwc" && resultMode !== "callback") {
    throw new Error("SIWC requires --result-mode callback");
  }
  if (oauthProfile === "siwc" && authorizationMode !== "oauth") {
    throw new Error("SIWC requires --authorization-mode oauth");
  }
  if (oauthProfile === "siwc" && args.refreshSub2api) {
    throw new Error("SIWC does not support --refresh-sub2api");
  }
  if (oauthProfile === "codex" && resultMode === "callback") {
    throw new Error("Codex does not support --result-mode callback");
  }
  if (oauthProfile === "siwc" && (args.setupTotp || args.addPassword || args.resumeCheckpoint || args.checkpoint)) {
    throw new Error("SIWC callback-only mode does not support account setup or reusable checkpoints");
  }
  // 校验先于 transport/proxy 准备，非法或缺失事务不会发出任何上游请求。
  const siwcSession = oauthProfile === "siwc"
    ? normalizeSIWCCallbackSession(readSessionFromEnv()) : null;
  if (Object.hasOwn(args, "workspaceId") && !String(args.workspaceId || "").trim()) {
    throw new Error("WORKSPACE_ID_REQUIRED: 请指定要授权的空间 ID");
  }
  if (args.refreshSub2api && args.workspaceId) {
    throw new Error("WORKSPACE_LOGIN_REQUIRED: 切换空间需要完整登录授权");
  }

  const chatgptBase = trimSlash(args.chatgptBase || process.env.CHATGPT_BASE || DEFAULT_CHATGPT_BASE);
  const authBase = trimSlash(args.authBase || process.env.AUTH_BASE || DEFAULT_AUTH_BASE);
  if (oauthProfile === "siwc") {
    validateSIWCLoginOrigins({
      authBase,
      chatgptBase,
      sessionAuthBase: new URL(siwcSession.authorization_url).origin,
    });
  }
  const outputMode = args.outputMode || "both";
  if (!["both", "session", "sub2api"].includes(outputMode)) {
    throw new Error("--output-mode must be one of: both, session, sub2api");
  }
  const outPath = path.resolve(args.out || DEFAULT_OUT);
  const sub2apiOutPath = path.resolve(args.sub2apiOut || DEFAULT_SUB2API_OUT);
  const proxyTemplate = normalizeProxyUrl(args.proxy || process.env.CHATGPT_PROXY_URL);
  const tlsEnabled = !args.nativeHttp && (Boolean(proxyTemplate) || shouldUseTlsTransport({
    chatgptBase: args.refreshSub2api ? "" : chatgptBase,
    authBase,
    nativeHttp: args.nativeHttp,
  }));
  const tlsProfile = String(
    args.tlsProfile || process.env.TOSUB2_TLS_PROFILE || "",
  ).trim();
  if (tlsEnabled && !tlsProfile) {
    const error = new Error(
      "TLS_PROFILE_REQUIRED: TLS transport requires an explicit --tls-profile or TOSUB2_TLS_PROFILE",
    );
    error.code = "TLS_PROFILE_REQUIRED";
    throw error;
  }
  const environmentAttemptId = String(
    process.env.SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID || "",
  ).trim();
  const environmentProfileId = String(
    process.env.SUB_CONVERT_ENVIRONMENT_PROFILE_ID || tlsProfile || "",
  ).trim();
  const hasConsoleEnvironment = Object.hasOwn(process.env, "SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID")
    || Object.hasOwn(process.env, "SUB_CONVERT_ENVIRONMENT_PROFILE_ID");
  if (hasConsoleEnvironment && (!environmentAttemptId || !environmentProfileId)) {
    const error = new Error(
      "ENVIRONMENT_ATTEMPT_INVALID: console authorization requires an attempt ID and profile",
    );
    error.code = "ENVIRONMENT_ATTEMPT_INVALID";
    throw error;
  }
  if (hasConsoleEnvironment && !proxyTemplate) {
    const error = new Error("PROXY_REQUIRED: console authorization requires an explicit proxy");
    error.code = "PROXY_REQUIRED";
    throw error;
  }
  if (proxyTemplate && !tlsEnabled) {
    const error = new Error("PROXY_TRANSPORT_REQUIRED: native HTTP does not support authorization proxies");
    error.code = "PROXY_TRANSPORT_REQUIRED";
    throw error;
  }
  if (tlsProfile && environmentProfileId && tlsProfile !== environmentProfileId) {
    const error = new Error("TLS_PROFILE_MISMATCH: selected profile does not match the environment profile");
    error.code = "TLS_PROFILE_MISMATCH";
    throw error;
  }
  const attemptId = environmentAttemptId || `standalone-${crypto.randomUUID()}`;
  const environmentIdentity = environmentProfileId
    ? createAttemptIdentity({ attemptId, profile: environmentProfileId })
    : null;
  const attemptDeviceId = environmentIdentity?.deviceId || crypto.randomUUID();
  const transport = new TlsFingerprintTransport({
    enabled: tlsEnabled,
    cloudflareSolver: false,
    attemptId,
    ...(environmentProfileId ? { profile: environmentProfileId } : {}),
    ...(environmentIdentity ? {
      browserIdentity: environmentIdentity,
    } : {}),
    verbose: Boolean(args.verbose),
    sameProxyRiskRetryDelayMs: process.env.CHATGPT_SAME_PROXY_RISK_RETRY_DELAY_MS,
  });
  let operationError;
  try {
    if (args.refreshSub2api) {
      if (proxyTemplate) await transport.prepareProxy(proxyTemplate, `${authBase}/`);
      else await transport.configure(null, { force: true });
      const sourcePath = path.resolve(args.refreshSub2api);
      const targetPath = path.resolve(args.sub2apiOut || sourcePath);
      const refreshed = await refreshSub2apiOauthExport({
        authBase,
        sourcePath,
        targetPath,
        expectedEmail: args.email,
        fallbackClientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
        transport,
      });
      console.log(`[ok] Saved sub2api import: ${targetPath}`);
      console.log(`[ok] Refreshed OAuth account: ${refreshed.email || "<unknown>"}`);
      return;
    }
    const authorizationBase = authorizationMode === "web" || args.addPassword || args.setupTotp
      ? chatgptBase : authBase;
    await transport.prepareProxy(proxyTemplate, `${authorizationBase}/`);
    if (args.addPassword) {
      const resultPath = path.resolve(args.passwordAddResult || DEFAULT_PASSWORD_ADD_RESULT);
      const newPassword = validateNewAccountPassword(process.env.CHATGPT_NEW_PASSWORD || "");
      const rl = readline.createInterface({ input, output });
      try {
        let client = null;
        let web = null;
        let checkpoint = null;
        let email = args.email || "";
        const checkpointPath = args.resumeCheckpoint ? path.resolve(args.resumeCheckpoint) : null;
        if (checkpointPath) {
          try {
            checkpoint = await readProtocolCheckpoint(checkpointPath);
            validateOAuthCheckpointContext(checkpoint, { email, chatgptBase, authBase });
            email = checkpoint.email;
            client = new ProtocolClient({
              verbose: args.verbose,
              jar: CookieJar.fromJSON(checkpoint.cookies),
              transport,
            deviceId: checkpoint.device_id || checkpoint.web?.deviceId,
            });
            web = checkpoint.web || null;
            console.log(`[password-add] Reusing verified login checkpoint from ${checkpoint.stage}.`);
          } catch (error) {
            await handleCheckpointReadError(error, checkpointPath, "password-add");
            checkpoint = null;
            client = null;
          }
        }
        email = email || (await ask(rl, "Email: "));
        if (!email) throw new Error("Email is required");
        if (client) {
          try {
            console.log("[2/4] Start post-login add-password flow with saved login state");
            await addChatgptPassword(client, {
              chatgptBase,
              authBase,
              email,
              rl,
              deviceId: resolveClientDeviceId(client, chatgptBase),
              password: newPassword,
              resultPath,
            });
          } catch (error) {
            if (!isExpiredCheckpointError(error)) throw error;
            console.log("[password-add] Saved login state expired; falling back to a fresh account login.");
            checkpoint = null;
            client = null;
          }
        }
        if (!client) {
          client = new ProtocolClient({
            verbose: args.verbose,
            transport,
            deviceId: attemptDeviceId,
          });
          console.log("[1/4] Sign in to the existing account before adding a password");
          web = await loginChatgptWeb(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            password: process.env.CHATGPT_LOGIN_PASSWORD || "",
            totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
            deviceId: resolveClientDeviceId(client, chatgptBase),
          });
          console.log("[2/4] Start post-login add-password flow");
          await addChatgptPassword(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            deviceId: web.deviceId,
            password: newPassword,
            resultPath,
          });
        }
        if (checkpointPath) {
          const saveCheckpoint = createCheckpointWriter(checkpointPath, {
            client,
            email,
            chatgptBase,
            authBase,
            web,
          });
          await saveCheckpoint("email_verified", {});
          console.log("[checkpoint] Updated verified login state after adding the password.");
        }
      } finally {
        rl.close();
      }
      return;
    }
    if (args.setupTotp) {
      const resultPath = path.resolve(args.totpResult || DEFAULT_TOTP_RESULT);
      const rl = readline.createInterface({ input, output });
      try {
        let client = null;
        let web = null;
        let email = args.email || "";
        const checkpointPath = args.resumeCheckpoint ? path.resolve(args.resumeCheckpoint) : null;
        if (checkpointPath) {
          try {
            const checkpoint = await readProtocolCheckpoint(checkpointPath);
            validateOAuthCheckpointContext(checkpoint, { email, chatgptBase, authBase });
            email = checkpoint.email;
            client = new ProtocolClient({
              verbose: args.verbose,
              jar: CookieJar.fromJSON(checkpoint.cookies),
              transport,
              deviceId: checkpoint.device_id || checkpoint.web?.deviceId,
            });
            web = checkpoint.web || null;
            console.log(`[2fa] Reusing verified login checkpoint from ${checkpoint.stage}.`);
          } catch (error) {
            await handleCheckpointReadError(error, checkpointPath, "2fa");
            client = null;
          }
        }
        email = email || (await ask(rl, "Email: "));
        if (!email) throw new Error("Email is required");
        if (client) {
          try {
            await setupChatgptTotp(client, {
              chatgptBase,
              email,
              rl,
              deviceId: resolveClientDeviceId(client, chatgptBase),
              resultPath,
            });
          } catch (error) {
            if (!isExpiredCheckpointError(error)) throw error;
            console.log("[2fa] Saved login state expired; falling back to a fresh account login.");
            client = null;
          }
        }
        if (!client) {
          client = new ProtocolClient({
            verbose: args.verbose,
            transport,
            deviceId: attemptDeviceId,
          });
          console.log("[1/3] Sign in to verify the account before setting 2FA");
          web = await loginChatgptWeb(client, {
            chatgptBase,
            authBase,
            email,
            rl,
            password: process.env.CHATGPT_LOGIN_PASSWORD || "",
            totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
            deviceId: resolveClientDeviceId(client, chatgptBase),
          });
          await setupChatgptTotp(client, {
            chatgptBase,
            email,
            rl,
            deviceId: web.deviceId,
            resultPath,
          });
        }
        console.log(
          hasWebSessionCookie(client.jar, `${chatgptBase}/`)
            ? "[ok] ChatGPT web session cookie received"
            : "[warn] ChatGPT session cookie not found; continue with auth cookies",
        );
        if (checkpointPath) {
          const saveCheckpoint = createCheckpointWriter(checkpointPath, {
            client,
            email,
            chatgptBase,
            authBase,
            web,
          });
          await saveCheckpoint("email_verified", {});
          console.log("[checkpoint] Updated verified login state after setting 2FA.");
        }
      } finally {
        rl.close();
      }
      return;
    }
    if (oauthProfile === "siwc" && resultMode === "callback") {
      const rl = readline.createInterface({ input, output });
      try {
        const client = new ProtocolClient({
          verbose: args.verbose,
          transport,
          deviceId: attemptDeviceId,
        });
        await runSIWCCallbackLogin(client, {
          session: siwcSession,
          authBase,
          chatgptBase,
          email: args.email,
          password: process.env.CHATGPT_LOGIN_PASSWORD || "",
          totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
          outputPath: sub2apiOutPath,
          rl,
          authenticateLoginPageFn: authenticateLoginPage,
          isAuthLoginPageFn: isAuthLoginPage,
          resolveClientDeviceIdFn: resolveClientDeviceId,
        });
        console.log(`[ok] Saved SIWC callback result: ${sub2apiOutPath}`);
      } finally {
        rl.close();
      }
      return;
    }
    const rl = readline.createInterface({ input, output });
    const authorizationOutPath = path.resolve(
      args.out
        || (authorizationMode === "web" ? (args.sub2apiOut || DEFAULT_OUT) : DEFAULT_OUT),
    );
    const checkpointPath = path.resolve(
      args.checkpoint
        || args.resumeCheckpoint
        || `${authorizationMode === "web" ? authorizationOutPath : sub2apiOutPath}.checkpoint.json`,
    );
    try {
    let client = null;
    let email = args.email || "";
    let web = null;
    let codex = null;
    let requestedWorkspaceId = String(args.workspaceId || "").trim();
    const codexOptions = {
      authBase,
      chatgptBase,
      rl,
      phone: args.phone,
      password: process.env.CHATGPT_LOGIN_PASSWORD || "",
      totpSecret: process.env.CHATGPT_TOTP_SECRET || "",
      codexClientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
      codexRedirectUri: args.codexRedirectUri || DEFAULT_CODEX_REDIRECT_URI,
      debugAuth: Boolean(args.debugAuth),
    };
    let checkpoint = null;

    if (args.resumeCheckpoint) {
      try {
        checkpoint = await readProtocolCheckpoint(path.resolve(args.resumeCheckpoint));
      } catch (error) {
        await handleCheckpointReadError(error, path.resolve(args.resumeCheckpoint), "resume");
        checkpoint = null;
      }
    }
    if (checkpoint && authorizationMode === "web") checkpoint = null;

    if (checkpoint && authorizationMode !== "web") {
      validateOAuthCheckpointContext(checkpoint, { email, chatgptBase, authBase, requestedWorkspaceId });
      requestedWorkspaceId = checkpoint.requested_workspace_id || requestedWorkspaceId;
      email = checkpoint.email || email;
      client = new ProtocolClient({
        verbose: args.verbose,
        jar: CookieJar.fromJSON(checkpoint.cookies),
        transport,
        deviceId: checkpoint.device_id || checkpoint.web?.deviceId,
        requestedWorkspaceId,
        workspaces: checkpoint.workspaces,
      });
      const saveCheckpoint = createCheckpointWriter(checkpointPath, {
        client,
        email,
        chatgptBase,
        authBase,
      });
      console.log(`[resume] Continue saved login flow from ${checkpoint.stage}.`);
      try {
        codex = await resumeCodexOauth(client, { ...codexOptions, email, saveCheckpoint }, checkpoint);
        web = checkpoint.web || null;
      } catch (error) {
        if (isSecurityCheckRequiredError(error)) throw error;
        if (!isExpiredCheckpointError(error)) throw error;
        console.log("[auth-expired] Saved login state expired; restarting account login.");
        await removeProtocolCheckpoint(checkpointPath);
        checkpoint = null;
        client = null;
        codex = null;
        await transport.prepareProxy(proxyTemplate, `${authorizationBase}/`);
      }
    }

    let freshLoginRestartCount = 0;
    while (!checkpoint && !codex) {
      client = new ProtocolClient({
        verbose: args.verbose,
        transport,
        deviceId: attemptDeviceId,
        requestedWorkspaceId,
      });
      email = email || (await ask(rl, "Email: "));
      if (!email) throw new Error("Email is required");

      if (authorizationMode === "web") {
        console.log("[1/3] Start ChatGPT web login");
        web = await loginChatgptWeb(client, {
          chatgptBase,
          authBase,
          email,
          rl,
          password: codexOptions.password,
          totpSecret: codexOptions.totpSecret,
          deviceId: resolveClientDeviceId(client, chatgptBase),
        });
        console.log(
          hasWebSessionCookie(client.jar, `${chatgptBase}/`)
            ? "[ok] ChatGPT web session cookie received"
            : "[warn] ChatGPT session cookie not found; continue with auth cookies",
        );
        const session = await readChatgptWebSession(client, chatgptBase);
        const webResult = buildWebSessionResult({
          session,
          cookies: client.jar.toJSON(),
          web,
          workspaces: client.workspaces,
          email,
          requestedWorkspaceId,
        });
        await writePrivateJson(authorizationOutPath, webResult);
        await removeProtocolCheckpoint(checkpointPath);
        console.log(`[ok] Saved ChatGPT web session data: ${authorizationOutPath}`);
        console.log(`[ok] Web session email: ${webResult.credentials.email || "<unknown>"}`);
        console.log("[ok] Web access token received; complete session saved.");
        break;
      }

      const saveCheckpoint = createCheckpointWriter(checkpointPath, {
        client,
        email,
        chatgptBase,
        authBase,
        web,
      });
      console.log("[1/4] Start OAuth authorization");
      try {
        codex = await runCodexOauth(client, { ...codexOptions, email, saveCheckpoint });
      } catch (error) {
        if (isSecurityCheckRequiredError(error)) throw error;
        if (!isExpiredCheckpointError(error)) throw error;
        await removeProtocolCheckpoint(checkpointPath);
        if (freshLoginRestartCount >= 1) throw error;
        freshLoginRestartCount += 1;
        console.log("[auth-expired] OAuth login state was rejected; restarting authorization once.");
        client = null;
        web = null;
        codex = null;
        await transport.prepareProxy(proxyTemplate, `${authBase}/`);
        continue;
      }
      break;
    }

    if (authorizationMode === "web") {
      return;
    }

    // 先确认回调属于当前事务，再写结果；恢复流程同样经过此边界。
    validateOAuthCallback(codex?.callbackUrl, {
      expectedState: codex?.state,
      redirectUri: codexOptions.codexRedirectUri,
    });

    if (codex?.callbackUrl) {
      console.log("[ok] Codex callback URL:");
      console.log(safeUrl(codex.callbackUrl));
    }
    if (codex?.callbackUrl && codex?.codeVerifier && !args.noSub2apiExport && outputMode !== "session") {
      console.log("[6/6] Convert OAuth callback to sub2api import");
      // 换票可能已被远端处理；先移除可重放的 code，只保留能重新发起 OAuth 的登录状态。
      await createCheckpointWriter(checkpointPath, {
        client, email, chatgptBase, authBase, web,
      })("oauth_ready");
      const sub2apiExport = await buildSub2apiOauthExport({
        authBase,
        callbackUrl: codex.callbackUrl,
        expectedState: codex.state,
        codeVerifier: codex.codeVerifier,
        clientId: args.codexClientId || DEFAULT_CODEX_CLIENT_ID,
        redirectUri: args.codexRedirectUri || DEFAULT_CODEX_REDIRECT_URI,
        expectedEmail: email,
        requestedWorkspaceId: client.requestedWorkspaceId,
        workspaces: codex.workspaces,
        accountName: args.sub2apiName,
        concurrency: args.concurrency,
        priority: args.priority,
        rateMultiplier: args.rateMultiplier,
        transport,
        cookie: client.jar.headerFor(authBase),
      });
      codex.workspaceId = sub2apiExport.account.credentials.chatgpt_account_id;
      codex.workspaceVerified = true;
      await writeJsonAtomic(sub2apiOutPath, sub2apiExport.data);
      await removeProtocolCheckpoint(checkpointPath);
      console.log(`[ok] Saved sub2api import: ${sub2apiOutPath}`);
      console.log(`[ok] Account: ${sub2apiExport.account.name}`);
      console.log(`[ok] Email: ${sub2apiExport.account.credentials.email || "<unknown>"}`);
      console.log(`[ok] chatgpt_account_id: ${mask(sub2apiExport.account.credentials.chatgpt_account_id)}`);
      console.log(`[ok] chatgpt_user_id: ${mask(sub2apiExport.account.extra.chatgpt_user_id)}`);
      console.log("[note] sub2api import JSON contains access_token, refresh_token and id_token. Do not share it.");
    } else if (outputMode === "sub2api") {
      throw new Error("Cannot output only sub2api import without Codex OAuth. Remove --web-only and --no-sub2api-export.");
    }
    // both 模式换票失败时保留旧结果；本次可恢复状态已另存 checkpoint。
    if (outputMode !== "sub2api") {
      await writeJsonAtomic(outPath, {
        generated_at: new Date().toISOString(),
        chatgpt_base: chatgptBase,
        auth_base: authBase,
        warning: "This file contains login cookies and OAuth data. Do not share it.",
        cookies: client.jar.toJSON(),
        web,
        codex,
      });
      console.log(`[ok] Saved session data: ${outPath}`);
    }
    } finally {
      rl.close();
    }
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try {
      await transport.close();
    } catch (error) {
      if (!operationError) throw error;
      console.error(`[runtime-cleanup] ${runtimeErrorText(error)}`);
    }
  }
}

async function addChatgptPassword(client, {
  chatgptBase,
  authBase,
  email,
  rl,
  deviceId,
  password,
  resultPath,
}) {
  const { data: csrf } = await client.getJson("GET", `${chatgptBase}/api/auth/csrf`, {
    referer: `${chatgptBase}/`,
  });
  if (!csrf.csrfToken) throw new Error("ADD_PASSWORD_CSRF_MISSING: ChatGPT did not return a CSRF token");

  const signinUrl = `${chatgptBase}/api/auth/signin/openai?${new URLSearchParams({
    connection: "password",
    login_hint: email,
    reauth: "password",
    post_login_add_password: "true",
    max_age: "0",
    "ext-oai-did": deviceId,
  })}`;
  const { data: signin } = await client.getJson("POST", signinUrl, {
    origin: chatgptBase,
    referer: `${chatgptBase}/`,
    form: {
      callbackUrl: `${chatgptBase}/`,
      csrfToken: csrf.csrfToken,
      json: "true",
    },
  });
  if (!signin.url) throw new Error("ADD_PASSWORD_AUTHORIZE_URL_MISSING: signin/openai did not return a URL");

  const authRequestStartedAt = new Date().toISOString();
  // 认证入口的 302 可能先指向 /email-verification，但这只是当前
  // Auth Session 的下一步，不应先打开邮箱页面再决定是否走密码/TOTP。
  // 先停在目标 URL，让同一会话直接执行 authorize/continue → password → MFA。
  const authPage = await client.follow(signin.url, {
    referer: `${chatgptBase}/`,
    stopAt: (nextUrl) => isEmailVerificationPage(nextUrl),
  });
  let passwordPageUrl = authPage.finalUrl;
  if (isEmailVerificationPage(authPage.finalUrl)) {
    console.log(`[email-otp-requested-at] ${authRequestStartedAt}`);
    console.log("[3/4] Add-password email verification reached. Enter code, or type r to resend.");
    const verified = await verifyAddPasswordEmailOtp(client, {
      authBase,
      rl,
      deviceId,
      referer: authPage.finalUrl,
    });
    passwordPageUrl = getContinueUrl(verified) || `${authBase}/reset-password/new-password`;
    if (!isNewPasswordPage(passwordPageUrl)) {
      throw new Error("ADD_PASSWORD_FLOW_INVALID: Email verification did not advance to the new-password page");
    }
    await client.follow(passwordPageUrl, { referer: authPage.finalUrl });
  } else if (!isNewPasswordPage(authPage.finalUrl)) {
    if (isAuthLoginPage(authPage.finalUrl)) {
      throw new Error("ADD_PASSWORD_LOGIN_REQUIRED: Saved login session has expired");
    }
    let pathname = authPage.finalUrl;
    try {
      pathname = new URL(authPage.finalUrl).pathname;
    } catch {}
    throw new Error(`ADD_PASSWORD_PAGE_INVALID: Expected email verification, received ${pathname}`);
  }

  console.log("[4/4] Submit the new account password");
  const sentinelHeaders = await createSentinelHeaders(client, {
    authBase,
    deviceId,
    flow: "password_reset",
  });
  const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/password/add", {
    password,
  }, {
    referer: passwordPageUrl,
    headers: sentinelHeaders,
  });
  if (data?.page?.type !== "external_url" && !getContinueUrl(data)) {
    throw new Error("ADD_PASSWORD_RESULT_INVALID: Password submission did not complete the flow");
  }

  await writePrivateJson(resultPath, {
    version: 1,
    email,
    password,
    added_at: new Date().toISOString(),
  });
  console.log("[ok] Account password added and saved securely");
}

async function verifyAddPasswordEmailOtp(client, { authBase, rl, deviceId, referer }) {
  for (;;) {
    const emailCode = await askEmailOtp(rl, client, authBase);
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "email_otp_validate",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/email-otp/validate", {
        code: emailCode,
      }, {
        referer,
        headers: sentinelHeaders,
      });
      return data;
    } catch (error) {
      if (!isRejectedEmailOtpError(error)) throw error;
      console.log("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。");
    }
  }
}

async function createSentinelHeaders(client, { authBase, deviceId, flow }) {
  console.log(`[sentinel] Requesting a fresh security token for ${flow}.`);
  const tokens = await dynamicSentinelTokens(client, { authBase, deviceId, flow });
  return {
    "openai-sentinel-token": tokens.token,
    ...(tokens.soToken ? { "openai-sentinel-so-token": tokens.soToken } : {}),
  };
}

async function dynamicSentinelTokens(client, { authBase, deviceId, flow }) {
  if (process.env.NODE_ENV === "test" && process.env.TOSUB2_TEST_SENTINEL_TOKEN) {
    return {
      token: JSON.stringify({ p: "test-proof", t: null, c: process.env.TOSUB2_TEST_SENTINEL_TOKEN, id: deviceId, flow }),
      soToken: process.env.TOSUB2_TEST_SENTINEL_SO_TOKEN || null,
    };
  }
  if (!client.transport?.enabled || typeof client.transport.generateSentinelTokens !== "function") {
    throw new Error("动态 Sentinel 令牌需要启用 Python curl_cffi 传输层");
  }
  return client.transport.generateSentinelTokens({
    flow,
    deviceID: deviceId,
    pageUrl: sentinelPageUrl(authBase, flow),
    includeSessionObserver: true,
  });
}

function sentinelPageUrl(authBase, flow) {
  const pathname = {
    email_otp_validate: "/email-verification",
    oauth_create_account: "/about-you",
    password_reset: "/reset-password/new-password",
    password_verify: "/log-in/password",
    username_password_create: "/create-account/password",
  }[flow] || "/log-in";
  return `${authBase}${pathname}`;
}

function validateNewAccountPassword(value) {
  const password = String(value || "");
  if (password.length < 12 || password.length > 128) {
    throw new Error("CHATGPT_NEW_PASSWORD must contain 12 to 128 characters");
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    throw new Error("CHATGPT_NEW_PASSWORD must include uppercase, lowercase, number, and symbol characters");
  }
  return password;
}

function isNewPasswordPage(value) {
  try {
    return new URL(value).pathname === "/reset-password/new-password";
  } catch {
    return false;
  }
}

async function setupChatgptTotp(client, { chatgptBase, email, rl, deviceId, resultPath }) {
  console.log("[2/3] Check current 2FA status");
  const enablePage = await client.follow(`${chatgptBase}/?action=enable&factor=totp`, {
    referer: `${chatgptBase}/`,
  });
  const accessToken = extractChatgptAccessToken(enablePage.last?.text || "");
  if (!accessToken) {
    throw new Error("TOTP_ACCESS_TOKEN_MISSING: Could not read the current ChatGPT access token");
  }

  const infoUrl = `${chatgptBase}/backend-api/accounts/mfa_info`;
  const { data: currentInfo } = await client.getJson("GET", infoUrl, {
    headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa_info"),
    referer: `${chatgptBase}/`,
  });
  if (hasEnabledTotp(currentInfo)) {
    await writePrivateJson(resultPath, { version: 1, already_enabled: true, email });
    console.log("[2fa-already-enabled] This account already has TOTP 2FA enabled.");
    return;
  }

  const { data: enrollment } = await client.getJson(
    "POST",
    `${chatgptBase}/backend-api/accounts/mfa/enroll`,
    {
      headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa/enroll"),
      origin: chatgptBase,
      referer: `${chatgptBase}/`,
      json: { factor_type: "totp" },
    },
  );
  const secret = normalizeEnrolledTotpSecret(enrollment?.secret);
  const sessionId = typeof enrollment?.session_id === "string" ? enrollment.session_id : "";
  if (!secret || !sessionId) {
    throw new Error("TOTP_ENROLL_INVALID: The 2FA enrollment response did not include a valid key and session ID");
  }
  const otpauthUri = buildTotpUri(email, secret);
  await writePrivateJson(resultPath, {
    version: 1,
    already_enabled: false,
    activation_mode: "automatic",
    activation_succeeded: false,
    email,
    secret,
    otpauth_uri: otpauthUri,
  });
  console.log("[2fa-setup-ready] 2FA key created; activating it automatically.");

  console.log("[3/3] Activate TOTP 2FA");
  let code = generateTotp(secret);
  let generatedFromSecret = true;
  console.log("[2fa] Generated a current 6-digit activation code from the new 2FA key.");
  for (;;) {
    try {
      const { data: activation } = await client.getJson(
        "POST",
        `${chatgptBase}/backend-api/accounts/mfa/user/activate_enrollment`,
        {
          headers: chatgptMfaHeaders({
            chatgptBase,
            accessToken,
            deviceId,
          }, "/backend-api/accounts/mfa/user/activate_enrollment"),
          origin: chatgptBase,
          referer: `${chatgptBase}/`,
          json: { code, factor_type: "totp", session_id: sessionId },
        },
      );
      if (activation?.success === true) {
        await writePrivateJson(resultPath, {
          version: 1,
          already_enabled: false,
          activation_mode: "automatic",
          activation_succeeded: true,
          activated_at: new Date().toISOString(),
          email,
          secret,
          otpauth_uri: otpauthUri,
        });
        break;
      }
      console.log(
        generatedFromSecret
          ? "[warn] The automatically generated 2FA setup code was rejected; enter a current code manually."
          : "[warn] 2FA setup code was rejected; enter a new code or type q to quit.",
      );
    } catch (error) {
      if (!/activate_enrollment failed with HTTP 400/i.test(String(error?.message || ""))) throw error;
      console.log(
        generatedFromSecret
          ? "[warn] The automatically generated 2FA setup code was rejected; enter a current code manually."
          : "[warn] 2FA setup code was rejected; enter a new code or type q to quit.",
      );
    }
    generatedFromSecret = false;
    code = await askSetupTotpOtp(rl);
  }
  try {
    const { data: confirmedInfo } = await client.getJson("GET", infoUrl, {
      headers: chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, "/backend-api/accounts/mfa_info"),
      referer: `${chatgptBase}/`,
    });
    if (!hasEnabledTotp(confirmedInfo)) {
      console.log("[warn] 2FA activation succeeded, but the follow-up status response did not confirm it.");
    }
  } catch (error) {
    console.log(`[warn] 2FA activation succeeded, but the follow-up status check failed: ${error.message}`);
  }
  console.log("[ok] 2FA setup activated");
}

function chatgptMfaHeaders({ chatgptBase, accessToken, deviceId }, targetPath) {
  return {
    authorization: `Bearer ${accessToken}`,
    "oai-device-id": deviceId,
    "oai-session-id": crypto.randomUUID(),
    "oai-language": "zh-CN",
    "x-openai-target-path": targetPath,
    "x-openai-target-route": targetPath,
    origin: chatgptBase,
  };
}

function extractChatgptAccessToken(html) {
  const sources = [String(html || ""), decodeHtml(String(html || ""))];
  for (const source of sources) {
    const match = /["']accessToken["']\s*:\s*"((?:\\.|[^"\\])+)"/.exec(source);
    if (!match) continue;
    try {
      const value = JSON.parse(`"${match[1]}"`);
      if (typeof value === "string" && value.length >= 20) return value;
    } catch {}
  }
  return null;
}

function normalizeEnrolledTotpSecret(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  return /^[A-Z2-7]{16,128}$/.test(normalized) ? normalized : "";
}

function buildTotpUri(email, secret) {
  const label = encodeURIComponent(`OpenAI:${email}`);
  const query = new URLSearchParams({ secret, issuer: "OpenAI", algorithm: "SHA1", digits: "6", period: "30" });
  return `otpauth://totp/${label}?${query.toString()}`;
}

function hasEnabledTotp(info) {
  return Boolean(
    info?.mfa_enabled_v2
    && Array.isArray(info?.factors?.totp)
    && info.factors.totp.some((factor) => factor?.factor_type === "totp" || factor?.id),
  );
}

async function askSetupTotpOtp(rl) {
  for (;;) {
    const value = await ask(rl, "2FA setup OTP (6 digits, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before 2FA setup activation");
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] 2FA setup OTP should be exactly 6 digits.");
  }
}

async function loginChatgptWeb(client, {
  chatgptBase,
  authBase,
  email,
  rl,
  password,
  totpSecret,
  deviceId: attemptDeviceId,
}) {
  if (!client.deviceId && attemptDeviceId) client.setDeviceId(attemptDeviceId);
  await client.follow(`${chatgptBase}/`, { referer: `${chatgptBase}/` });
  await client.getJson("GET", `${chatgptBase}/api/auth/providers`, {
    referer: `${chatgptBase}/`,
  });
  const { data: csrf } = await client.getJson("GET", `${chatgptBase}/api/auth/csrf`, {
    referer: `${chatgptBase}/`,
  });
  if (!csrf.csrfToken) throw new Error("Missing csrfToken");
  if (!client.jar.has("__Host-next-auth.csrf-token")) {
    throw new Error("Missing __Host-next-auth.csrf-token cookie; open the ChatGPT home page first or retry.");
  }
  const deviceId = resolveClientDeviceId(client, chatgptBase);
  const authSessionLoggingId = crypto.randomUUID();
  const signinUrl =
    `${chatgptBase}/api/auth/signin/openai?` +
    new URLSearchParams({
      prompt: "login",
      "ext-oai-did": deviceId,
      auth_session_logging_id: authSessionLoggingId,
      screen_hint: "login_or_signup",
      login_hint: email,
      ...(password ? { connection: "password" } : {}),
    }).toString();

  const { data: signin } = await client.getJson("POST", signinUrl, {
    origin: chatgptBase,
    referer: `${chatgptBase}/`,
    form: {
      callbackUrl: `${chatgptBase}/`,
      csrfToken: csrf.csrfToken,
      json: "true",
    },
  });
  if (!signin.url) throw new Error("signin/openai did not return url");

  const authRequestStartedAt = new Date().toISOString();
  // OAuth authorize 可能先把同一认证事务重定向到邮箱验证页。
  // 该 302 只是状态提示，不是要求立刻提交邮箱验证码；先停在目标 URL，
  // 让当前 Auth Session 继续执行 authorize/continue → password → MFA。
  const authPage = await client.follow(signin.url, {
    referer: `${chatgptBase}/`,
    stopAt: (nextUrl) => isEmailVerificationPage(nextUrl),
  });
  const result = await authenticateLoginPage(client, {
    authBase, chatgptBase, email, rl, password, totpSecret, deviceId,
    authPage, authRequestStartedAt,
  });
  return {
    deviceId,
    authSessionLoggingId,
    callbackUrl: result.continuation?.finalUrl || null,
    emailVerified: true,
    loginMethod: result.loginMethod,
    mfaVerified: result.mfaVerified,
  };
}

async function authenticateLoginPage(client, {
  authBase, chatgptBase, email, rl, password, totpSecret, deviceId, authPage,
  authRequestStartedAt = new Date().toISOString(), directOAuth = false,
  resumeAuth = null, saveAuthState = null, callbackOnly = false, siwcSession = null,
}) {
  console.log(`[info] Auth page: ${safeUrl(authPage.finalUrl)}`);
  if (authPage.last?.text) {
    console.log(`[info] Page text: ${summarizeHtml(authPage.last.text)}`);
  }

  let authenticated = resumeAuth?.payload || { continue_url: authPage.finalUrl };
  let loginMethod = resumeAuth?.loginMethod || null;
  if (!directOAuth && isCompletedChatgptLoginPage(authPage.finalUrl, chatgptBase, client)) {
    loginMethod = "existing_session";
    console.log("[3/5] Existing ChatGPT web session accepted.");
  } else if (!authenticationStep(authenticated, authBase)
    && !(directOAuth && (isAuthLoginPage(authPage.finalUrl) || resumeAuth?.payload))) {
    let pathname = authPage.finalUrl;
    try {
      pathname = new URL(authPage.finalUrl).pathname;
    } catch {}
    throw new Error(`UNEXPECTED_LOGIN_PAGE: Expected password or email verification, received ${pathname}`);
  }

  let passwordAttempted = resumeAuth?.passwordAttempted === true;
  let totpSecretAttempted = resumeAuth?.totpSecretAttempted === true;
  let totpPreferenceAttempted = resumeAuth?.totpPreferenceAttempted === true;
  let totpSessionSynchronized = resumeAuth?.totpSessionSynchronized === true;
  let mfaVerified = resumeAuth?.mfaVerified === true;
  let directOAuthIdentified = resumeAuth?.identified === true;
  let currentPageUrl = resumeAuth?.currentPageUrl || authPage.finalUrl;
  const saveState = () => saveAuthState?.({
    payload: authenticated, currentPageUrl, authRequestStartedAt, loginMethod,
    passwordAttempted, totpSecretAttempted, totpPreferenceAttempted,
    totpSessionSynchronized, mfaVerified, identified: directOAuthIdentified,
  });
  await saveState();
  if (directOAuth && !directOAuthIdentified
    && isAuthLoginPage(authPage.finalUrl)
    && !isPasswordLoginPage(authPage.finalUrl)) {
    console.log("[login] Identifying the account for direct OAuth authorization.");
    const headers = await createSentinelHeaders(client, { authBase, deviceId, flow: "authorize_continue" });
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/authorize/continue", {
      username: { kind: "email", value: email },
    }, { referer: `${authBase}/log-in?usernameKind=email`, headers });
    authenticated = data;
    directOAuthIdentified = true;
    await saveState();
  }
  // 密码优先是实际提交凭据，不以初始页面或 HTML 链接决定是否尝试。
  if (password && !passwordAttempted && loginMethod !== "existing_session"
    && (!directOAuth || authenticationStep(authenticated, authBase)?.type === "password")) {
    if (!isPasswordLoginPage(authPage.finalUrl) && !directOAuthIdentified) {
      console.log("[login] Identifying the account for password-first authentication on the current session.");
      const headers = await createSentinelHeaders(client, { authBase, deviceId, flow: "authorize_continue" });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/authorize/continue", {
        username: { kind: "email", value: email },
      }, { referer: `${authBase}/log-in?usernameKind=email`, headers });
      authenticated = data;
    }
    if (isChatgptLoginCallback(authenticated, chatgptBase)
      || (directOAuth && (isOAuthCallbackUrl(getContinueUrl(authenticated), client.oauthRedirectUri)
        || hasWorkspace(authenticated) || isPhoneBindingRequired(authenticated)))) {
      loginMethod = "existing_session";
      console.log("[login] Upstream already issued the login callback; do not replay credentials.");
    } else {
      console.log("[login] Password-first: submitting configured password on the current authentication session.");
      passwordAttempted = true;
      const result = await verifyPassword(client, {
        authBase, rl, deviceId, password,
        referer: `${authBase}/log-in/password`,
        fallbackPayload: authenticationStep(authenticated, authBase)?.type === "password" ? null : authenticated,
      });
      authenticated = result.payload;
      if (result.verified) loginMethod = "password";
    }
  }

  // 自动凭据最多使用一次；切换认证方式始终沿用当前 Session。
  for (let step = 0; ; step += 1) {
    await saveState();
    const next = authenticationStep(authenticated, authBase);
    if (isMfaChallengePayload(authenticated) && next?.type !== "mfa") {
      throw new Error("MFA_CHALLENGE_INVALID: Upstream MFA challenge does not point to the authentication origin");
    }
    mfaVerified ||= [authenticated, authenticated?.page, authenticated?.page?.payload]
      .some((state) => state?.mfa_verified === true || state?.totp_verified === true);
    if (mfaVerified && next?.type === "mfa") {
      throw new Error("MFA_STATE_UNCONFIRMED: TOTP is already verified but upstream still points to the same MFA challenge");
    }
    const preferTotp = passwordAttempted && totpSecret && !totpSecretAttempted
      && !totpPreferenceAttempted && !mfaVerified
      && (next?.type === "email_otp" || (!getContinueUrl(authenticated) && !authenticated?.page?.type));
    if (step >= 8 && (next || preferTotp)) {
      throw new Error("AUTHENTICATION_FLOW_LOOP: Upstream repeated login challenges without completing authentication");
    }
    if (next?.type === "mfa" || preferTotp) {
      totpPreferenceAttempted = true;
      let factor = pickTotpFactor(authenticated) || loginCookieTotpFactor(client, authBase);
      if (!factor && !totpSessionSynchronized) {
        totpSessionSynchronized = true;
        const session = await synchronizeLoginAuthSession(client, {
          authBase, deviceId, referer: currentPageUrl,
        });
        factor = pickTotpFactor(session) || loginCookieTotpFactor(client, authBase);
      }
      if (factor) {
        const result = await verifyTotpMfa(client, {
          authBase, rl, deviceId, payload: authenticated, factor,
          totpSecret: totpSecretAttempted ? "" : totpSecret,
          referer: next?.type === "mfa" ? next.url : `${authBase}/log-in/password`,
          fallbackPayload: preferTotp ? authenticated : null,
        });
        totpSecretAttempted ||= result.codeSubmitted;
        mfaVerified ||= result.verified;
        authenticated = result.payload;
        continue;
      }
      if (next?.type === "mfa") {
        throw new Error("MFA_FACTOR_MISSING: Upstream requires TOTP but the current auth session has no TOTP factor");
      }
      console.log("[login] Current auth session has no available TOTP factor; continue the upstream verification.");
    }
    if (!next) break;
    if (next.type !== "mfa" && next.url !== currentPageUrl) {
      const opened = await client.follow(next.url, { referer: currentPageUrl });
      currentPageUrl = opened.finalUrl;
      if (authenticationStep({ continue_url: currentPageUrl }, authBase)?.type !== next.type) {
        authenticated = { continue_url: currentPageUrl };
        continue;
      }
    }
    if (next.type === "password") {
      console.log("[3/5] Password login page reached.");
      const result = await verifyPassword(client, {
        authBase, rl, deviceId,
        password: passwordAttempted ? "" : password,
        referer: currentPageUrl,
      });
      passwordAttempted = true;
      authenticated = result.payload;
      if (result.verified) loginMethod = "password";
    } else if (next.type === "email_otp") {
      loginMethod ||= "email_otp";
      console.log(`[email-otp-requested-at] ${authRequestStartedAt}`);
      console.log("[3/5] Email OTP page reached. Enter code, or type r to resend.");
      authenticated = await verifyEmailOtp(client, { authBase, rl, deviceId, referer: currentPageUrl });
    }
  }
  authenticated = await completeAccountProfileIfNeeded(client, {
    authBase,
    deviceId,
    payload: authenticated,
  });
  if (!directOAuth || callbackOnly) {
    authenticated = await selectChatgptLoginWorkspaceIfNeeded(client, {
      authBase, deviceId, siwcSession,
      payload: authenticated,
    });
  }
  const callback = directOAuth && !callbackOnly && (hasWorkspace(authenticated) || isPhoneBindingRequired(authenticated))
    ? null : await continueFlow(client, authenticated);
  return {
    payload: authenticated,
    continuation: callback,
    loginMethod,
    mfaVerified,
  };
}

async function selectChatgptLoginWorkspaceIfNeeded(client, { authBase, deviceId, siwcSession, payload }) {
  if (!isWorkspaceSelectionPayload(payload)) return payload;
  // MFA verify 的 workspace 响应把可选项放在 page.payload.workspaces；
  // 旧版响应才会把它复制到顶层或 oai-client-auth-session。必须优先
  // 读取页面 payload，否则会把真实 workspace 页当成“无可选项”，
  // 随后 GET /workspace 返回登录交互页并误报 SIWC_INTERACTION_REQUIRED。
  const workspaces = normalizeOAuthWorkspaces(
    payload?.page?.payload?.workspaces
      || payload?.workspaces
      || payload?.["oai-client-auth-session"]?.workspaces,
  );
  if (workspaces.length) client.workspaces = workspaces;
  const workspaceId = workspaces.length
    ? selectOAuthWorkspace(workspaces, client.requestedWorkspaceId)?.id
    : null;
  if (!workspaceId) {
    console.log("[web] Workspace page did not include a selectable workspace; skipping selection.");
    return payload;
  }
  const workspaceUrl = getContinueUrl(payload) || `${authBase}/workspace`;
  console.log("[web] Select ChatGPT login workspace");
  const headers = await createSentinelHeaders(client, {
    authBase,
    deviceId,
    flow: "authorize_continue",
  });
  const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/workspace/select", {
    workspace_id: workspaceId,
  }, { referer: workspaceUrl, headers });
  return completeSIWCConsentIfNeeded(client, { authBase, deviceId, siwcSession, payload: data });
}

async function completeSIWCConsentIfNeeded(client, { authBase, deviceId, siwcSession, payload }) {
  if (!isSIWCConsentPayload(payload)) return payload;
  const consentUrl = getContinueUrl(payload) || `${authBase}/sign-in-with-chatgpt/consent`;
  // Open the consent route first so the current auth session has the same
  // server-side state as the browser flow before granting the dynamic agent.
  const consentPage = await client.follow(consentUrl, {
    referer: getContinueUrl(payload) || `${authBase}/workspace`,
  });
  // A previously granted dynamic client can advance directly to the loopback
  // callback. Preserve that URL and let the SIWC contract validate it; do not
  // issue another session-dump or consent-grant request after the callback.
  if (client.oauthCallbackBoundary?.(consentPage.finalUrl)
    || isOAuthCallbackUrl(consentPage.finalUrl, client.oauthRedirectUri)) {
    return { continue_url: consentPage.finalUrl };
  }
  const dumpHeaders = await createSentinelHeaders(client, {
    authBase,
    deviceId,
    flow: "authorize_continue",
  });
  const { data: dump } = await authJsonStep(client, authBase, "GET", "/api/accounts/client_auth_session_dump", undefined, {
    referer: consentUrl,
    headers: {
      ...dumpHeaders,
      ...(deviceId ? { "oai-device-id": deviceId } : {}),
    },
  });
  const session = dump?.client_auth_session || dump?.["oai-client-auth-session"] || dump;
  const authSessionId = String(session?.session_id || dump?.session_id || "").trim();
  const agentName = String(
    siwcSession?.agent_name_hint
      || session?.pending_agent_registration?.agent_name_hint
      || session?.agent_name_hint
      || "Sub2API",
  ).trim();
  if (!authSessionId || !agentName) {
    throw new Error("SIWC_CONSENT_SESSION_INVALID: consent session is missing auth_session_id or agent name");
  }
  const headers = await createSentinelHeaders(client, { authBase, deviceId, flow: "authorize_continue" });
  const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/dynamic-agent-clients/consent/grant", {
    auth_session_id: authSessionId,
    agent_name: agentName,
  }, { referer: consentUrl, headers });
  return data;
}

function isSIWCConsentPayload(payload) {
  if (payload?.page?.type === "sign_in_with_chatgpt_consent") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname === "/sign-in-with-chatgpt/consent";
  } catch {
    return false;
  }
}

async function verifyPassword(client, { authBase, rl, deviceId, password, referer, fallbackPayload = null }) {
  let nextPassword = password;
  for (;;) {
    const value = nextPassword || (await ask(rl, "Password (q=quit): "));
    nextPassword = "";
    if (!value || value.toLowerCase() === "q") throw new Error("Stopped before password validation");
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "password_verify",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/password/verify", {
        password: value,
      }, { referer, headers: sentinelHeaders });
      console.log("[ok] Password accepted");
      return { payload: data, verified: true };
    } catch (error) {
      if (isAuthenticationRouteUnavailable(error)) {
        const next = authenticationStep(error.data, authBase);
        const alternative = next && next.type !== "password" ? error.data : fallbackPayload;
        if (alternative) {
          console.log("[login] Password route unavailable; continue the original upstream authentication flow.");
          return { payload: alternative, verified: false };
        }
      }
      if (!isRejectedPasswordError(error)) throw error;
      console.log("[warn] Password was rejected. Enter it again, or q to quit.");
    }
  }
}

async function verifyTotpMfa(client, {
  authBase, rl, deviceId, payload, totpSecret, referer,
  factor: suppliedFactor, fallbackPayload = null,
}) {
  const factor = suppliedFactor || pickTotpFactor(payload);
  if (!factor?.id) throw new Error("2FA is required, but the response does not contain a TOTP factor ID");

  console.log("[mfa] TOTP 2FA challenge reached.");
  try {
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/mfa/issue_challenge", {
      type: "totp",
      id: factor.id,
      force_fresh_challenge: false,
    }, { referer });
    if (authenticationStep(data, authBase)?.type === "email_otp") {
      console.log("[login] Upstream selected email verification instead of the TOTP challenge.");
      return { payload: data, verified: false, codeSubmitted: false };
    }
  } catch (error) {
    if (!fallbackPayload || !isAuthenticationRouteUnavailable(error)) throw error;
    console.log("[login] Preferred TOTP route unavailable; continue the original upstream verification.");
    return { payload: fallbackPayload, verified: false, codeSubmitted: false };
  }

  let code;
  let generatedFromSecret = false;
  if (totpSecret) {
    code = generateTotp(totpSecret);
    generatedFromSecret = true;
    console.log("[mfa] Generated a 6-digit code from the configured 2FA key.");
  } else {
    code = await askTotpOtp(rl);
  }
  const challenge = authenticationStep(payload, authBase);
  const challengeUrl = challenge?.type === "mfa"
    ? challenge.url
    : new URL(`/mfa-challenge/${encodeURIComponent(factor.id)}`, authBase).href;
  for (;;) {
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "password_verify",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/mfa/verify", {
        type: "totp",
        id: factor.id,
        code,
      }, { referer: challengeUrl, headers: sentinelHeaders });
      if (authenticationStep(data, authBase)?.type === "email_otp") {
        console.log("[login] Upstream requires email verification after the TOTP submission.");
        return { payload: data, verified: false, codeSubmitted: true };
      }
      console.log("[ok] 2FA verification accepted");
      return { payload: data, verified: true, codeSubmitted: true };
    } catch (error) {
      if (fallbackPayload && isAuthenticationRouteUnavailable(error)) {
        console.log("[login] Preferred TOTP route unavailable; continue the original upstream verification.");
        return { payload: fallbackPayload, verified: false, codeSubmitted: true };
      }
      if (!isRejectedTotpError(error)) throw error;
      console.log(
        generatedFromSecret
          ? "[warn] The code generated from the configured 2FA key was rejected; enter a current code manually."
          : "[warn] The 2FA code was rejected; enter a new code.",
      );
      generatedFromSecret = false;
      code = await askTotpOtp(rl);
    }
  }
}

function isRejectedPasswordError(error) {
  return [400, 401, 403, 422].includes(error.status)
    && /(?:invalid|incorrect|wrong)[_\s-]*(?:password|credentials)|(?:password|credentials)[_\s-]*(?:invalid|incorrect|wrong|rejected)/i.test(
    authenticationErrorText(error),
  );
}

function isRejectedTotpError(error) {
  return [400, 401, 403, 422].includes(error.status)
    && /(?:invalid|incorrect|wrong)[_\s-]*(?:totp|otp|code)|(?:totp|otp|code)[_\s-]*(?:invalid|incorrect|wrong)/i.test(
    authenticationErrorText(error),
  );
}

function authenticationErrorText(error) {
  return [error.data?.error?.code, error.data?.error?.message, error.message]
    .filter((value) => typeof value === "string").join(" ");
}

function isAuthenticationRouteUnavailable(error) {
  if (![200, 400, 404, 405, 409, 422].includes(error.status)) return false;
  const code = String(error.data?.error?.code || "").toLowerCase();
  if (/invalid_credentials|invalid_password|incorrect_password|wrong_password|invalid_totp|invalid_code|invalid_auth_session|invalid_state|account_disabled|account_blocked|access_denied/.test(code)) {
    return false;
  }
  return [404, 405].includes(error.status) || [
    "invalid_auth_step", "unexpected_auth_step", "password_not_set", "password_not_supported",
    "password_login_unavailable", "password_login_not_available", "passwordless_required",
    "unsupported_auth_method", "auth_method_not_supported",
  ].includes(code);
}

function isPasswordLoginPage(url) {
  try {
    return new URL(url).pathname === "/log-in/password";
  } catch {
    return false;
  }
}

function isEmailVerificationPage(url) {
  try {
    return new URL(url).pathname === "/email-verification";
  } catch {
    return false;
  }
}

function authenticationStep(payload, authBase) {
  const value = getContinueUrl(payload);
  const pageType = payload?.page?.type;
  const pagePath = isMfaChallengePayload(payload) ? "/mfa-challenge/"
    : ["email_verification", "email_otp_verification"].includes(pageType) ? "/email-verification"
    : ["password", "login_password"].includes(pageType) ? "/log-in/password" : "";
  if (!value && !pagePath) return null;
  let url;
  try {
    url = new URL(value || pagePath, authBase);
  } catch {
    return null;
  }
  if (url.origin !== new URL(authBase).origin) return null;
  if (isPasswordLoginPage(url.href)) return { type: "password", url: url.href };
  if (isEmailVerificationPage(url.href)) return { type: "email_otp", url: url.href };
  if (isMfaChallengePayload(payload)) return { type: "mfa", url: url.href };
  return null;
}

function isCompletedChatgptLoginPage(url, chatgptBase, client) {
  try {
    const current = new URL(url);
    const expected = new URL(chatgptBase);
    return current.origin === expected.origin
      && current.pathname === "/"
      && hasWebSessionCookie(client.jar, `${chatgptBase}/`);
  } catch {
    return false;
  }
}

function isChatgptLoginCallback(payload, chatgptBase) {
  try {
    const url = new URL(getContinueUrl(payload));
    return url.origin === new URL(chatgptBase).origin
      && url.pathname === "/api/auth/callback/openai"
      && Boolean(url.searchParams.get("code")) && Boolean(url.searchParams.get("state"));
  } catch {
    return false;
  }
}

function isMfaChallengePayload(payload) {
  if (payload?.page?.type === "mfa_challenge") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname.startsWith("/mfa-challenge/");
  } catch {
    return false;
  }
}

function isWorkspaceSelectionPayload(payload) {
  if (payload?.page?.type === "workspace") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname === "/workspace";
  } catch {
    return false;
  }
}

function isAccountProfileRequired(payload) {
  if (payload?.page?.type === "about_you") return true;
  try {
    return new URL(getContinueUrl(payload)).pathname === "/about-you";
  } catch {
    return false;
  }
}

async function completeAccountProfileIfNeeded(client, { authBase, deviceId, payload }) {
  if (!isAccountProfileRequired(payload)) return payload;

  const profile = generateAccountProfile();
  const profileUrl = getContinueUrl(payload) || `${authBase}/about-you`;
  console.log(
    `[profile] Account profile is incomplete; generating a name and an age between ${PROFILE_MIN_AGE} and ${PROFILE_MAX_AGE}.`,
  );
  console.log("[sentinel] Requesting a fresh security token for account profile creation.");
  let sentinelHeaders;
  try {
    const tokens = await dynamicSentinelTokens(client, {
      authBase,
      deviceId,
      flow: "oauth_create_account",
    });
    sentinelHeaders = {
      "openai-sentinel-token": tokens.token,
      ...(tokens.soToken ? { "openai-sentinel-so-token": tokens.soToken } : {}),
    };
    console.log(`[sentinel] Dynamic SDK token ready${tokens.soToken ? " with Session Observer token" : " without Session Observer token"}.`);
  } catch (error) {
    throw new Error(
      `[profile-security-check-required] Could not generate the Sentinel security token: ${error.message}`,
    );
  }

  let data;
  try {
    ({ data } = await authJsonStep(
      client,
      authBase,
      "POST",
      "/api/accounts/create_account",
      profile,
      {
        referer: profileUrl,
        headers: sentinelHeaders,
      },
    ));
  } catch (error) {
    if (/registration_disallowed/i.test(String(error?.message || ""))) {
      throw new Error(
        "[profile-security-check-required] Account profile creation was rejected after Sentinel verification.",
      );
    }
    throw error;
  }
  if (isAccountProfileRequired(data)) {
    throw new Error("ACCOUNT_PROFILE_REQUIRED: Account profile submission did not advance the login flow.");
  }
  const continueUrl = getContinueUrl(data);
  let profileCompleted = data?.page?.type === "external_url";
  try {
    const target = new URL(continueUrl);
    const authHost = new URL(authBase).hostname;
    const expectedHost = authHost === "auth.openai.com" ? "chatgpt.com" : authHost;
    profileCompleted = profileCompleted
      && target.hostname === expectedHost
      && target.pathname === "/api/auth/callback/openai";
  } catch {
    profileCompleted = false;
  }
  if (!profileCompleted) {
    throw new Error("ACCOUNT_PROFILE_RESULT_INVALID: Profile submission did not return the ChatGPT callback.");
  }
  console.log("[ok] Account profile completed");
  return data;
}

function generateAccountProfile(now = new Date()) {
  const firstName = PROFILE_FIRST_NAMES[crypto.randomInt(PROFILE_FIRST_NAMES.length)];
  const lastName = PROFILE_LAST_NAMES[crypto.randomInt(PROFILE_LAST_NAMES.length)];
  return {
    name: `${firstName} ${lastName}`,
    birthdate: generateBirthdate(PROFILE_MIN_AGE, PROFILE_MAX_AGE, now),
  };
}

function generateBirthdate(minAge, maxAge, now) {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const latest = new Date(todayUtc);
  latest.setUTCFullYear(latest.getUTCFullYear() - minAge);

  const earliest = new Date(todayUtc);
  earliest.setUTCFullYear(earliest.getUTCFullYear() - maxAge - 1);
  earliest.setUTCDate(earliest.getUTCDate() + 1);

  const dayMs = 24 * 60 * 60 * 1000;
  const dayCount = Math.floor((latest.getTime() - earliest.getTime()) / dayMs);
  const selected = new Date(earliest.getTime() + crypto.randomInt(dayCount + 1) * dayMs);
  return selected.toISOString().slice(0, 10);
}

function pickTotpFactor(payload) {
  const sources = [
    payload?.page?.payload, payload, payload?.["oai-client-auth-session"],
    payload?.client_auth_session, payload?.["auth-session-minimized"],
  ];
  for (const source of sources) {
    for (const key of ["mfa_challenge_factors", "mfa_factors", "factors"]) {
      const factors = source?.[key];
      if (!Array.isArray(factors)) continue;
      const factor = factors.find((item) =>
        (item?.factor_type || item?.type) === "totp"
        && ![true, "true", 1, "1"].includes(item.is_recovery)
        && typeof item.id === "string" && item.id.trim());
      if (factor) return { ...factor, id: factor.id.trim() };
    }
  }
  return null;
}

function loginCookieTotpFactor(client, authBase) {
  const url = `${authBase}/api/accounts/client_auth_session_dump`;
  for (const name of ["oai-client-auth-session", "auth-session-minimized"]) {
    const value = client.jar.value(name, url);
    if (!value) continue;
    try {
      const decoded = decodeURIComponent(value);
      const json = decoded.startsWith("{") ? decoded : Buffer.from(decoded.split(".")[0], "base64url").toString("utf8");
      const factor = pickTotpFactor(JSON.parse(json));
      if (factor) return factor;
    } catch {}
  }
  return null;
}

async function synchronizeLoginAuthSession(client, { authBase, deviceId, referer }) {
  console.log("[mfa] Synchronizing the current auth session to discover a TOTP factor.");
  let data;
  try {
    ({ data } = await authJsonStep(client, authBase, "GET", "/api/accounts/client_auth_session_dump", undefined, {
      referer, headers: { "oai-device-id": deviceId },
    }));
  } catch (error) {
    if ([404, 405].includes(error.status) && isAuthenticationRouteUnavailable(error)) {
      console.log("[mfa] Auth session synchronization is unavailable.");
      return null;
    }
    throw error;
  }
  const wrapper = ["client_auth_session", "oai-client-auth-session", "auth-session-minimized"]
    .find((key) => data && Object.hasOwn(data, key));
  const session = wrapper ? data[wrapper] : data;
  const fields = ["mfa_factors", "mfa_challenge_factors", "factors", "workspaces"];
  if (!session || typeof session !== "object" || Array.isArray(session)
    || data?.success === false || session.error || session.success === false
    || !fields.some((key) => Array.isArray(session[key]))
    || fields.some((key) => Object.hasOwn(session, key) && !Array.isArray(session[key]))) {
    throw new Error("AUTH_SESSION_RESPONSE_INVALID: Session synchronization did not return a confirmed auth session");
  }
  return data;
}

async function askTotpOtp(rl) {
  for (;;) {
    const value = await ask(rl, "2FA OTP (6 digits, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before 2FA validation");
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] 2FA OTP should be exactly 6 digits.");
  }
}

function generateTotp(secret, timestamp = Date.now()) {
  const key = decodeBase32Secret(secret);
  const counter = BigInt(Math.floor(timestamp / 30_000));
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(counter);
  const digest = crypto.createHmac("sha1", key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

function decodeBase32Secret(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) {
    throw new Error("2FA key must be a Base32 string containing only A-Z and 2-7");
  }
  let bits = "";
  for (const char of normalized) {
    const index = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += index.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Buffer.from(bytes);
}

async function runCodexOauth(client, options) {
  client.oauthRedirectUri = options.codexRedirectUri;
  const codeVerifier = base64Url(crypto.randomBytes(48));
  const codeChallenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(24));
  const deviceId = resolveClientDeviceId(client, options.authBase);
  const authSessionLoggingId = crypto.randomUUID();
  const authUrl =
    `${options.authBase}/oauth/authorize?` +
    new URLSearchParams({
      client_id: options.codexClientId,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      codex_cli_simplified_flow: "true",
      id_token_add_organizations: "true",
      redirect_uri: options.codexRedirectUri,
      response_type: "code",
      scope: "openid profile email offline_access",
      state,
      device_id: deviceId,
      "ext-oai-did": deviceId,
      auth_session_logging_id: authSessionLoggingId,
      ...(options.email ? { login_hint: options.email } : {}),
      ...(options.password ? { connection: "password" } : {}),
    }).toString();

  const authRequestStartedAt = new Date().toISOString();
  await options.saveCheckpoint?.("oauth_authorizing", {
    oauth: {
      codeVerifier,
      state,
      clientId: options.codexClientId,
      redirectUri: options.codexRedirectUri,
      authorizationUrl: authUrl,
      authRequestStartedAt,
    },
  });
  const authorized = await client.follow(authUrl);
  return completeCodexAuthorization(client, options, authorized, {
    codeVerifier, state, clientId: options.codexClientId, redirectUri: options.codexRedirectUri,
    authRequestStartedAt,
  });
}

async function completeCodexAuthorization(client, options, initialPage, oauthTransaction) {
  const { codeVerifier, state, authState } = oauthTransaction;
  const deviceId = resolveClientDeviceId(client, options.authBase);
  let authorized = initialPage;
  if (authState || isAuthLoginPage(authorized.finalUrl)
    || authenticationStep({ continue_url: authorized.finalUrl }, options.authBase)) {
    const auth = await authenticateLoginPage(client, {
      authBase: options.authBase,
      chatgptBase: options.chatgptBase || options.authBase,
      email: options.email,
      rl: options.rl,
      password: options.password,
      totpSecret: options.totpSecret,
      deviceId,
      directOAuth: true,
      authPage: authorized,
      resumeAuth: authState,
      authRequestStartedAt: authState?.authRequestStartedAt
        || oauthTransaction.authRequestStartedAt || new Date().toISOString(),
      saveAuthState: (nextState) => options.saveCheckpoint?.("oauth_auth", {
        oauth: { ...oauthTransaction, authState: nextState },
      }),
    });
    if (hasWorkspace(auth.payload) || isPhoneBindingRequired(auth.payload)) {
      return continueCodexAuthorization(client, options, auth.payload, { codeVerifier, state });
    }
    authorized = auth.continuation || authorized;
  }
  if (isOAuthCallbackUrl(authorized.finalUrl, options.codexRedirectUri)) {
    validateOAuthCallback(authorized.finalUrl, {
      expectedState: state,
      redirectUri: options.codexRedirectUri,
    });
    const result = {
      callbackUrl: authorized.finalUrl,
      codeVerifier,
      state,
      clientId: options.codexClientId,
      redirectUri: options.codexRedirectUri,
      workspaceId: null,
      requestedWorkspaceId: client.requestedWorkspaceId || null,
      workspaceVerified: false,
      workspaces: client.workspaces,
    };
    await options.saveCheckpoint?.("callback_ready", { oauth: result });
    return result;
  }

  const html = authorized.last?.text || "";
  const sessionId = extractFirstSessionId(html);
  if (!sessionId) {
    if (isAuthLoginPage(authorized.finalUrl)) {
      throw new Error("CODEX_AUTH_LOGIN_REQUIRED: OAuth authentication did not advance beyond the login page.");
    }
    throw new Error(
      "SESSION_SELECTION_INVALID: Could not find a us_ account session on choose-account page. " +
        "The authorization page may require a browser security check.",
    );
  }
  if (options.debugAuth || client.verbose) {
    console.log(`[debug] selected account session_id: ${maskSessionId(sessionId)}`);
  }

  const { data: selected } = await authJsonStep(client, options.authBase, "POST", "/api/accounts/session/select", {
    session_id: sessionId,
  }, { referer: `${options.authBase}/choose-an-account` });
  const addPhoneUrl = getContinueUrl(selected);
  const oauth = {
    codeVerifier, state, sessionId, addPhoneUrl,
    clientId: options.codexClientId, redirectUri: options.codexRedirectUri,
  };
  if (options.debugAuth) {
    logAuthSnapshot(client, "session/select", `${options.authBase}/api/accounts/session/select`, HAR_ADD_PHONE_COOKIE_NAMES);
    console.log(`[debug] session/select continue_url: ${addPhoneUrl || "<none>"}`);
  }
  return continueCodexAuthorization(client, options, selected, oauth);
}

async function continueCodexAuthorization(client, options, selected, oauth) {
  oauth = { ...oauth, clientId: options.codexClientId, redirectUri: options.codexRedirectUri };
  let current = selected;
  const addPhoneUrl = getContinueUrl(selected);
  if (addPhoneUrl) oauth = { ...oauth, addPhoneUrl };
  if (isPhoneBindingRequired(current)) {
    await options.saveCheckpoint?.("phone_required", { oauth });
    current = await bindPhoneIfNeeded(client, { ...options, checkpointOauth: oauth }, current, addPhoneUrl);
  } else if (hasWorkspace(current)) {
    console.log("[4/5] Existing workspace/session selected; phone binding was not requested");
  } else if (isOAuthCallbackUrl(getContinueUrl(current), options.codexRedirectUri)) {
    console.log("[4/5] Account selected; phone binding and workspace selection were not requested");
  } else {
    throw unexpectedSessionSelectionError(current);
  }

  await options.saveCheckpoint?.("oauth_continue", { oauth: { ...oauth, current } });
  return finishCodexOauth(client, options, current, oauth);
}

async function resumeCodexOauth(client, options, checkpoint) {
  client.oauthRedirectUri = options.codexRedirectUri;
  if (["email_verified", "oauth_ready"].includes(checkpoint.stage)) {
    console.log("[resume] Reusing authentication cookies to start a new OAuth transaction.");
    return runCodexOauth(client, options);
  }

  const oauth = checkpoint.oauth || {};
  if (!oauth.codeVerifier || !oauth.state) throw new Error("CHECKPOINT_INVALID: missing OAuth PKCE state");
  if ((oauth.clientId && oauth.clientId !== options.codexClientId)
    || (oauth.redirectUri && oauth.redirectUri !== options.codexRedirectUri)) {
    throw new Error("CHECKPOINT_OAUTH_MISMATCH: saved OAuth client or redirect URI does not match this authorization");
  }
  if (checkpoint.stage === "oauth_authorizing") {
    if (!oauth.authorizationUrl) throw new Error("CHECKPOINT_INVALID: missing OAuth authorization URL");
    const authorized = await client.follow(oauth.authorizationUrl);
    return completeCodexAuthorization(client, options, authorized, {
      ...oauth,
      authRequestStartedAt: oauth.authRequestStartedAt || checkpoint.updated_at,
    });
  }
  if (checkpoint.stage === "oauth_auth") {
    if (!oauth.authState?.payload || !oauth.authState.currentPageUrl) {
      throw new Error("CHECKPOINT_INVALID: missing OAuth authentication step");
    }
    let savedPage;
    try {
      savedPage = new URL(oauth.authState.currentPageUrl);
    } catch {
      throw new Error("CHECKPOINT_INVALID: invalid OAuth authentication page");
    }
    if (savedPage.origin !== new URL(options.authBase).origin) {
      throw new Error("CHECKPOINT_BASE_MISMATCH: saved OAuth authentication page belongs to another origin");
    }
    return completeCodexAuthorization(client, options, { finalUrl: savedPage.href, last: null }, oauth);
  }
  if (checkpoint.stage === "callback_ready" && oauth.callbackUrl) {
    const workspaces = normalizeOAuthWorkspaces(oauth.workspaces || checkpoint.workspaces);
    const workspaceVerified = oauth.workspaceVerified === true
      && workspaces.some((item) => item.id === oauth.workspaceId);
    return {
      callbackUrl: oauth.callbackUrl,
      codeVerifier: oauth.codeVerifier,
      state: oauth.state,
      clientId: options.codexClientId,
      redirectUri: options.codexRedirectUri,
      workspaceId: workspaceVerified ? oauth.workspaceId : null,
      requestedWorkspaceId: client.requestedWorkspaceId || null,
      workspaceVerified,
      workspaces,
    };
  }

  if (checkpoint.stage === "oauth_continue" && oauth.current) {
    return finishCodexOauth(client, options, oauth.current, oauth);
  }

  if (["phone_required", "phone_otp"].includes(checkpoint.stage)) {
    if (!isPhoneBindingUrl(oauth.addPhoneUrl)) {
      throw new Error("SESSION_SELECTION_INVALID: saved phone checkpoint does not point to an add-phone page");
    }
    console.log("[resume] Email verification already completed; continuing phone binding.");
    const current = await bindPhoneIfNeeded(
      client,
      {
        ...options,
        checkpointOauth: oauth,
        resumePhone: checkpoint.stage === "phone_otp"
          ? { phone: oauth.phone, phoneReferer: oauth.phoneReferer, phoneChannel: oauth.phoneChannel }
          : null,
      },
      null,
      oauth.addPhoneUrl,
    );
    await options.saveCheckpoint?.("oauth_continue", { oauth: { ...oauth, current, phone: null, phoneReferer: null } });
    return finishCodexOauth(client, options, current, oauth);
  }

  throw new Error(`CHECKPOINT_INVALID: unsupported stage ${checkpoint.stage || "unknown"}`);
}

async function finishCodexOauth(client, options, initial, oauth) {
  let current = initial;

  const workspaces = normalizeOAuthWorkspaces(current?.["oai-client-auth-session"]?.workspaces);
  if (workspaces.length) client.workspaces = workspaces;
  const workspaceId = workspaces.length
    ? selectOAuthWorkspace(workspaces, client.requestedWorkspaceId)?.id
    : null;
  if (workspaceId) {
    console.log("[5/5] Select workspace");
    const consentUrl = getContinueUrl(current);
    const consentReferer = consentUrl || `${options.authBase}/sign-in-with-chatgpt/codex/consent`;
    const selectedWorkspace = await authJsonStep(client, options.authBase, "POST", "/api/accounts/workspace/select", {
      workspace_id: workspaceId,
    }, { referer: consentReferer });
    current = selectedWorkspace.data;
  }

  const continued = await continueFlow(client, current);
  const result = {
    callbackUrl: continued?.finalUrl || current?.continue_url || null,
    codeVerifier: oauth.codeVerifier,
    state: oauth.state,
    clientId: options.codexClientId,
    redirectUri: options.codexRedirectUri,
    workspaceId: workspaceId || null,
    requestedWorkspaceId: client.requestedWorkspaceId || null,
    workspaceVerified: Boolean(workspaceId),
    workspaces: client.workspaces,
  };
  validateOAuthCallback(result.callbackUrl, {
    expectedState: oauth.state,
    redirectUri: options.codexRedirectUri,
  });
  await options.saveCheckpoint?.("callback_ready", { oauth: result });
  return result;
}

async function bindPhoneIfNeeded(client, options, current, addPhoneUrl) {
  console.log("[4/5] Phone binding is required");
  const addPhonePageUrl = addPhoneUrl || `${options.authBase}/add-phone`;
  const addPhoneReferer = await prepareAddPhonePage(client, addPhonePageUrl);
  if (options.debugAuth) {
    console.log(`[debug] add-phone referer: ${addPhoneReferer}`);
    logAuthSnapshot(client, "before add-phone/send", `${options.authBase}/api/accounts/add-phone/send`, HAR_ADD_PHONE_COOKIE_NAMES);
    const sessionKeys = Object.keys(current?.["oai-client-auth-session"] || {});
    console.log(`[debug] session keys: ${sessionKeys.join(", ")}`);
  }

  let nextPhone = options.phone || "";
  let resumePhone = options.resumePhone || null;
  for (;;) {
    let phone;
    let phoneReferer;
    if (resumePhone?.phone && resumePhone?.phoneReferer) {
      phone = resumePhone.phone;
      phoneReferer = resumePhone.phoneReferer;
      options.phoneChannel = resumePhone.phoneChannel || "sms";
      resumePhone = null;
      console.log(`[resume] Continue waiting for the SMS sent to ${phone}.`);
    } else {
      const phoneInput = nextPhone || (await ask(options.rl, "Phone number, E.164 format (p=quit): "));
      const [submittedPhone, submittedChannel = "sms"] = phoneInput.split("\t");
      phone = submittedPhone;
      options.phoneChannel = ["sms", "whatsapp"].includes(submittedChannel) ? submittedChannel : "sms";
      nextPhone = "";
      if (!phone || phone.toLowerCase() === "p" || phone.toLowerCase() === "q") {
        throw new Error("Stopped before phone binding");
      }

      const sent = await trySendPhoneOtp(client, options.authBase, phone, addPhoneReferer, options.phoneChannel);
      if (!sent.ok) {
        if (isInvalidPhoneAuthorizationStepError(sent.message)) {
          throw new Error(sent.message);
        }
        console.log(`[warn] Could not send SMS to ${phone}: ${sent.message}`);
        console.log("[info] Enter another phone number, or q to quit.");
        continue;
      }
      const phoneUrl = getContinueUrl(sent.data);
      phoneReferer = phoneUrl || `${options.authBase}/phone-verification`;
      await options.saveCheckpoint?.("phone_otp", {
        oauth: { ...options.checkpointOauth, phone, phoneReferer, phoneChannel: options.phoneChannel },
      });
    }
    for (;;) {
      const phoneCode = await ask(options.rl, "Phone OTP (r=resend, p=change phone, q=quit): ");
      const lower = phoneCode.toLowerCase();
      if (lower === "q") throw new Error("Stopped before phone OTP validation");
      if (lower === "p") {
        console.log("[info] Change phone number.");
        await options.saveCheckpoint?.("phone_required", { oauth: options.checkpointOauth });
        break;
      }
      if (lower === "r") {
        const resent = await trySendPhoneOtp(client, options.authBase, phone, addPhoneReferer, options.phoneChannel);
        if (resent.ok) {
          console.log("[ok] SMS resend request accepted.");
        } else {
          console.log(`[warn] SMS resend failed: ${resent.message}`);
          console.log("[info] Use p to change phone number, or q to quit.");
        }
        continue;
      }
      if (!/^\d{4,8}$/.test(phoneCode)) {
        console.log("[warn] Phone OTP should be digits, or type r/p/q.");
        continue;
      }

      const validated = await tryValidatePhoneOtp(client, options.authBase, phoneCode, phoneReferer);
      if (validated.ok) {
        console.log("[ok] Phone OTP validated");
        return validated.data;
      }
      if (isExpiredCheckpointError(new Error(validated.message))) {
        throw new Error(validated.message);
      }

      console.log(`[warn] Phone OTP validation failed: ${validated.message}`);
      console.log("[info] Enter another code, r to resend, p to change phone, or q to quit.");
    }
  }
}

async function trySendPhoneOtp(client, authBase, phone, referer, channel = "sms") {
  const primary = await postAddPhoneSend(client, authBase, phone, referer, {
    phone_number: phone,
    channel,
  });
  if (primary.ok) return primary;

  if (channel === "sms" && shouldRetryAddPhoneWithoutChannel(primary.message)) {
    const fallback = await postAddPhoneSend(client, authBase, phone, referer, {
      phone_number: phone,
    });
    if (fallback.ok) {
      console.log("[info] add-phone/send accepted without channel field.");
      return fallback;
    }
    return {
      ok: false,
      message: `${primary.message}; fallback without channel also failed: ${fallback.message}`,
    };
  }

  return primary;
}

async function postAddPhoneSend(client, authBase, phone, referer, payload) {
  try {
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/add-phone/send", payload, { referer });
    return { ok: true, data };
  } catch (error) {
    if (verificationFailureCode(error) || isProxyRiskControlError(error)) throw error;
    return { ok: false, message: error.message };
  }
}

async function tryValidatePhoneOtp(client, authBase, code, referer) {
  try {
    const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/phone-otp/validate", {
      code,
    }, { referer });
    return { ok: true, data };
  } catch (error) {
    if (verificationFailureCode(error) || isProxyRiskControlError(error)) throw error;
    return { ok: false, message: error.message };
  }
}

async function authJsonStep(client, authBase, method, pathname, body, options = {}) {
  const response = await client.getJson(method, `${authBase}${pathname}`, {
    origin: authBase,
    referer: options.referer || `${authBase}/`,
    headers: options.headers,
    json: body,
  });
  if (response.data?.error) {
    const detail = response.data.error;
    const error = new Error(`AUTHENTICATION_REJECTED: ${detail.code || detail.message || String(detail)}`);
    error.status = response.result.res.status;
    error.data = response.data;
    throw error;
  }
  return response;
}

async function prepareAddPhonePage(client, addPhoneUrl) {
  const opened = await client.follow(addPhoneUrl, { referer: addPhoneUrl });
  return opened.finalUrl || addPhoneUrl;
}

async function buildSub2apiOauthExport({
  authBase,
  callbackUrl,
  expectedState,
  codeVerifier,
  clientId,
  redirectUri,
  expectedEmail,
  requestedWorkspaceId,
  workspaces,
  accountName,
  concurrency,
  priority,
  rateMultiplier,
  transport,
  cookie,
}) {
  const { code } = validateOAuthCallback(callbackUrl, { expectedState, redirectUri });

  const tokenSet = await exchangeOAuthCode({
    authBase,
    clientId,
    code,
    codeVerifier,
    redirectUri,
    transport,
    cookie,
  });

  // 会话 sid 与账号 ID 是不同身份，导出和发布共用同一套账号校验。
  const identity = validateOAuthResult(tokenSet, {
    email: expectedEmail,
    accountId: requestedWorkspaceId,
  });
  if (!identity.account_id) throw new Error("授权结果缺少真实的账号 ID");
  const claims = decodeJwtPayload(tokenSet.id_token);
  const authClaims = claims["https://api.openai.com/auth"] || {};
  const email = identity.email;
  const chatgptAccountId = identity.account_id;
  const chatgptUserId = authClaims.user_id || claims.sub || "";
  const account = {
    name: accountName || buildAccountName(email),
    platform: "openai",
    type: "oauth",
    credentials: {
      access_token: tokenSet.access_token,
      chatgpt_account_id: chatgptAccountId,
      email,
      id_token: tokenSet.id_token,
      refresh_token: tokenSet.refresh_token,
    },
    extra: {
      account_id: chatgptAccountId,
      chatgpt_account_id: chatgptAccountId,
      chatgpt_user_id: chatgptUserId,
      client_id: clientId,
      email,
      workspace_id: identity.account_id,
      workspaces: normalizeOAuthWorkspaces(workspaces),
      openai_long_context_billing_enabled: false,
      openai_oauth_responses_websockets_v2_enabled: false,
      openai_oauth_responses_websockets_v2_mode: "off",
      privacy_mode: "training_set_failed",
    },
    concurrency: Number(concurrency || 10),
    priority: Number(priority || 1),
    rate_multiplier: Number(rateMultiplier || 1),
    auto_pause_on_expired: true,
  };

  return {
    account,
    data: {
      type: "sub2api-data",
      version: 1,
      exported_at: new Date().toISOString(),
      proxies: [],
      accounts: [account],
    },
  };
}

async function exchangeOAuthCode({ authBase, clientId, code, codeVerifier, redirectUri, transport, cookie }) {
  const { res, text } = await requestOAuthTokenResponse({
    url: `${authBase}/oauth/token`,
    transport,
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  assertNoVerificationPage(res.headers, text);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Token endpoint returned non-JSON HTTP ${res.status}`);
  }
  if (!res.ok) {
    const message = data?.error_description || data?.error || JSON.stringify(data).slice(0, 180);
    throw new Error(`Token exchange failed with HTTP ${res.status}: ${message}`);
  }
  for (const key of ["access_token", "refresh_token", "id_token"]) {
    if (!data[key]) throw new Error(`Token response missing ${key}.`);
  }
  return data;
}

async function refreshSub2apiOauthExport({ authBase, sourcePath, targetPath, expectedEmail, fallbackClientId, transport }) {
  let data;
  let sourceText;
  try {
    sourceText = await fs.readFile(sourcePath, "utf8");
    data = JSON.parse(sourceText);
  } catch (error) {
    throw new Error(`REFRESH_TOKEN_INVALID: 无法读取原 sub2api 文件：${error.message}`);
  }
  const account = data?.accounts?.[0];
  const credentials = account?.credentials;
  const refreshToken = credentials?.refresh_token;
  const clientId = account?.extra?.client_id || fallbackClientId;
  if (data?.type !== "sub2api-data" || !account || !refreshToken) {
    throw new Error("REFRESH_TOKEN_INVALID: 原文件缺少 OAuth 账号或 refresh_token");
  }

  const originalIdentity = validateOAuthResult(account, { email: expectedEmail });
  return withOAuthRefreshLock({
    endpoint: `${authBase}/oauth/token`,
    clientId,
    refreshToken,
    paths: [sourcePath, targetPath],
  }, async ({ markRequestStarted, markRejected }) => {
    if (await fs.readFile(sourcePath, "utf8") !== sourceText) {
      throw Object.assign(new Error("OAUTH_REFRESH_SOURCE_CHANGED: Refresh source changed before request"), {
        code: "OAUTH_REFRESH_SOURCE_CHANGED",
      });
    }
    const previousTarget = await readOptionalText(targetPath);
    let tokenSet;
    markRequestStarted();
    try {
      tokenSet = await refreshOAuthToken({ authBase, clientId, refreshToken, transport });
    } catch (error) {
      if (error?.status >= 400 && error.status < 500 && error.status !== 408) markRejected();
      throw error;
    }
    const refreshedCredentials = {
      ...credentials,
      access_token: tokenSet.access_token,
      refresh_token: tokenSet.refresh_token || refreshToken,
      id_token: tokenSet.id_token || credentials.id_token,
    };
    const identity = validateOAuthResult(refreshedCredentials, {
      email: originalIdentity.email,
      accountId: originalIdentity.account_id,
    });
    if (!identity.account_id) throw new Error("授权结果缺少真实的账号 ID");
    const claims = decodeJwtPayload(refreshedCredentials.id_token);
    const authClaims = claims["https://api.openai.com/auth"] || {};
    account.credentials = {
      ...refreshedCredentials,
      chatgpt_account_id: identity.account_id,
      email: identity.email,
    };
    account.extra = {
      ...(account.extra || {}),
      account_id: identity.account_id,
      chatgpt_account_id: identity.account_id,
      chatgpt_user_id: authClaims.user_id || claims.sub || account?.extra?.chatgpt_user_id || "",
      client_id: clientId,
      email: identity.email,
    };
    if (identity.email) account.name = buildAccountName(identity.email);

    data.type = "sub2api-data";
    data.version = 1;
    data.exported_at = new Date().toISOString();
    if (!Array.isArray(data.proxies)) data.proxies = [];
    if (await readOptionalText(targetPath) !== previousTarget) {
      throw Object.assign(new Error("OAUTH_REFRESH_OUTPUT_CHANGED: Refresh output changed during the request"), {
        code: "OAUTH_REFRESH_OUTPUT_CHANGED",
      });
    }
    await writeJsonAtomic(targetPath, data);
    return { email: identity.email || "" };
  });
}

async function readOptionalText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function refreshOAuthToken({ authBase, clientId, refreshToken, transport }) {
  const { res, text } = await requestOAuthTokenResponse({
    url: `${authBase}/oauth/token`,
    transport,
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      ...browserHeadersForTransport(transport),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  assertNoVerificationPage(res.headers, text);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`REFRESH_TOKEN_INVALID: OAuth 刷新接口返回非 JSON，HTTP ${res.status}`);
  }
  if (!res.ok) {
    const message = data?.error_description || data?.error?.message || data?.error || "刷新令牌已失效";
    throw Object.assign(
      new Error(`REFRESH_TOKEN_INVALID: OAuth 刷新失败，HTTP ${res.status}：${String(message).slice(0, 180)}`),
      { status: res.status },
    );
  }
  if (!data.access_token) throw new Error("REFRESH_TOKEN_INVALID: OAuth 刷新响应缺少 access_token");
  return data;
}

async function askEmailOtp(rl, client, authBase) {
  for (;;) {
    const value = await ask(rl, "Email OTP (r=resend, q=quit): ");
    if (value.toLowerCase() === "q") throw new Error("Stopped before email OTP validation");
    if (value.toLowerCase() === "r") {
      console.log("[info] Resending email OTP...");
      await resendEmailOtp(client, authBase);
      console.log("[ok] Resend request accepted. Check inbox and spam folder.");
      continue;
    }
    if (/^\d{6}$/.test(value)) return value;
    console.log("[warn] Email OTP should be 6 digits, or type r to resend.");
  }
}

async function verifyEmailOtp(client, { authBase, rl, deviceId, referer }) {
  for (;;) {
    const emailCode = await askEmailOtp(rl, client, authBase);
    try {
      const sentinelHeaders = await createSentinelHeaders(client, {
        authBase,
        deviceId,
        flow: "email_otp_validate",
      });
      const { data } = await authJsonStep(client, authBase, "POST", "/api/accounts/email-otp/validate", {
        code: emailCode,
      }, { referer, headers: sentinelHeaders });
      return data;
    } catch (error) {
      if (!isRejectedEmailOtpError(error)) throw error;
      console.log("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。");
    }
  }
}

function isRejectedEmailOtpError(error) {
  return /wrong_email_otp_code|wrong code|invalid (?:email )?(?:otp )?code|incorrect (?:email )?(?:otp )?code/i.test(
    String(error?.message || ""),
  );
}

async function resendEmailOtp(client, authBase) {
  const requestStartedAt = new Date().toISOString();
  const result = await client.request("POST", `${authBase}/api/accounts/email-otp/resend`, {
    origin: authBase,
    referer: `${authBase}/email-verification`,
    headers: {
      accept: "application/json, text/plain, */*",
    },
    json: {},
  });
  if (result.res.status === 429) {
    throw new Error("Too many email OTP resend attempts. Wait a while before retrying.");
  }
  assertOk(result, `POST ${authBase}/api/accounts/email-otp/resend`);
  console.log(`[email-otp-requested-at] ${requestStartedAt}`);
}

async function continueFlow(client, payload) {
  const url = payload?.continue_url || payload?.page?.payload?.url;
  if (!url) return null;
  if (isOAuthCallbackUrl(url, client.oauthRedirectUri)) return { finalUrl: url, last: null };
  return client.follow(url);
}

async function readChatgptWebSession(client, chatgptBase) {
  const { res, text } = await client.request("GET", `${chatgptBase}/api/auth/session`, {
    referer: `${chatgptBase}/`,
  });
  // Session 响应可能含完整凭据，错误路径只记录状态，不回显响应正文。
  if (res.status < 200 || res.status >= 300) {
    throw Object.assign(new Error(`WEB_SESSION_READ_FAILED: /api/auth/session 返回 HTTP ${res.status}`), {
      code: "WEB_SESSION_READ_FAILED",
      status: res.status,
    });
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("WEB_SESSION_INVALID: /api/auth/session 返回了无效 JSON"), {
      code: "WEB_SESSION_INVALID",
    });
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) {
    throw Object.assign(new Error("WEB_SESSION_INVALID: /api/auth/session 返回了空响应"), {
      code: "WEB_SESSION_INVALID",
    });
  }
  if (!webSessionAccessToken(data)) {
    throw Object.assign(new Error("WEB_SESSION_ACCESS_TOKEN_MISSING: /api/auth/session 缺少可识别的 access_token"), {
      code: "WEB_SESSION_ACCESS_TOKEN_MISSING",
    });
  }
  return data;
}

function getContinueUrl(payload) {
  return payload?.continue_url || payload?.page?.payload?.url || null;
}

function logAuthSnapshot(client, label, url, expectedNames) {
  const actualNames = new Set(client.jar.namesFor(url));
  const actualSorted = [...actualNames].sort();
  const missing = [...expectedNames].filter((name) => !actualNames.has(name)).sort();
  const extra = actualSorted.filter((name) => !expectedNames.has(name)).sort();
  console.log(`[debug] ${label} cookie names: ${actualSorted.join(", ")}`);
  console.log(`[debug] ${label} missing vs HAR: ${missing.length ? missing.join(", ") : "<none>"}`);
  console.log(`[debug] ${label} extra vs HAR: ${extra.length ? extra.join(", ") : "<none>"}`);
  console.log(`[debug] ${label} target: ${url}`);
}

function extractFirstSessionId(html) {
  const text = decodeHtml(html);
  return (
    /"session_id"\s*:\s*"(us_[^"]+)"/.exec(text)?.[1] ||
    /session_id\\",\\"(us_[^"\\]+)/.exec(text)?.[1] ||
    /name="session_id"[^>]+value="(us_[^"]+)"/.exec(text)?.[1] ||
    /value="(us_[^"]+)"[^>]+name="session_id"/.exec(text)?.[1] ||
    /\bus_[A-Za-z0-9_-]{10,}\b/.exec(text)?.[0] ||
    null
  );
}

function maskSessionId(value) {
  if (!value || value.length <= 10) return "<redacted>";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function mask(value) {
  if (!value) return "<none>";
  if (value.length <= 12) return "<redacted>";
  return `${value.slice(0, 8)}...${value.slice(-4)}`;
}

function decodeJwtPayload(jwt) {
  const [, payload] = String(jwt).split(".");
  if (!payload) throw new Error("Invalid id_token JWT.");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function buildAccountName(email) {
  return email ? `oauth---${email}` : `oauth---${new Date().toISOString()}`;
}

function hasWorkspace(payload) {
  const workspaces = payload?.["oai-client-auth-session"]?.workspaces;
  return Array.isArray(workspaces) && workspaces.length > 0;
}

function isPhoneBindingRequired(payload) {
  return payload?.page?.type === "add_phone" || isPhoneBindingUrl(getContinueUrl(payload));
}

function isPhoneBindingUrl(value) {
  try {
    return new URL(value).pathname === "/add-phone";
  } catch {
    return false;
  }
}

function unexpectedSessionSelectionError(payload) {
  let continuePath = "<none>";
  try {
    continuePath = new URL(getContinueUrl(payload)).pathname;
  } catch {}
  const pageType = payload?.page?.type || "<none>";
  return new Error(
    `SESSION_SELECTION_INVALID: session/select returned page=${pageType}, continue_path=${continuePath}; ` +
      "the selected account session is not ready for Codex authorization",
  );
}

function assertOk(result, label) {
  const { res, text } = result;
  if (res.status >= 200 && res.status < 300) return;
  const body = text.replace(/\s+/g, " ").slice(0, 220);
  const error = new Error(`${label} failed with HTTP ${res.status}: ${body}`);
  error.status = res.status;
  try { error.data = JSON.parse(text); } catch {}
  throw error;
}

function isRiskControlResponse(res, text) {
  const status = Number(res?.status);
  if (![400, 403, 409].includes(status)) return false;
  return isExplicitVerificationChallenge(res?.headers, text, { status });
}

function getSetCookie(headers) {
  if (Array.isArray(headers.rawSetCookie)) return headers.rawSetCookie;
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = headers.get("set-cookie");
  if (!combined) return [];
  return combined.split(/,(?=\s*[^;,=\s]+=)/g).map((item) => item.trim());
}

function parseSetCookie(line, requestUrl) {
  const target = new URL(requestUrl);
  const parts = line.split(";").map((part) => part.trim());
  const [nameValue, ...attrs] = parts;
  const splitAt = nameValue.indexOf("=");
  if (splitAt <= 0) return null;
  const cookie = {
    name: nameValue.slice(0, splitAt),
    value: nameValue.slice(splitAt + 1),
    domain: target.hostname,
    path: "/",
    secure: false,
    expires: null,
  };
  for (const attr of attrs) {
    const [rawKey, ...rawValue] = attr.split("=");
    const key = rawKey.toLowerCase();
    const value = rawValue.join("=");
    if (key === "domain" && value) cookie.domain = value.replace(/^\./, "").toLowerCase();
    if (key === "path" && value) cookie.path = value;
    if (key === "secure") cookie.secure = true;
    if (key === "expires" && value) {
      const expires = Date.parse(value);
      if (!Number.isNaN(expires)) cookie.expires = expires;
    }
    if (key === "max-age" && value) {
      const seconds = Number(value);
      if (Number.isFinite(seconds)) cookie.expires = Date.now() + seconds * 1000;
    }
  }
  return cookie;
}

function cookieMatches(cookie, target) {
  const domain = cookie.domain.toLowerCase();
  const host = target.hostname.toLowerCase();
  const domainOk = host === domain || host.endsWith(`.${domain}`);
  const pathOk = target.pathname.startsWith(cookie.path || "/");
  const secureOk = !cookie.secure || target.protocol === "https:";
  return domainOk && pathOk && secureOk;
}

function isStoredCookie(cookie) {
  return Boolean(
    cookie &&
    typeof cookie === "object" &&
    typeof cookie.name === "string" &&
    typeof cookie.value === "string" &&
    typeof cookie.domain === "string" &&
    (!cookie.expires || Number.isFinite(Number(cookie.expires))),
  );
}

function createCheckpointWriter(checkpointPath, context) {
  return async (stage, payload = {}) => {
    const environment = checkpointEnvironmentIdentity();
    const data = {
      version: 1,
      stage,
      updated_at: new Date().toISOString(),
      email: context.email,
      device_id: context.client.deviceId,
      chatgpt_base: context.chatgptBase,
      auth_base: context.authBase,
      environment_attempt_id: environment.attemptId,
      environment_profile_id: environment.profileId,
      requested_workspace_id: context.client.requestedWorkspaceId,
      workspaces: context.client.workspaces,
      warning: "This file contains login cookies and OAuth state. Do not share it.",
      cookies: context.client.jar.toJSON(),
      web: context.web || null,
      ...payload,
    };
    await writePrivateJson(checkpointPath, data);
  };
}

async function readProtocolCheckpoint(checkpointPath) {
  const text = await fs.readFile(checkpointPath, "utf8");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("CHECKPOINT_INVALID: malformed login checkpoint JSON"), {
      code: "CHECKPOINT_INVALID",
    });
  }
  if (
    data?.version !== 1 ||
    typeof data.stage !== "string" ||
    typeof data.email !== "string" ||
    !Array.isArray(data.cookies)
  ) {
    throw Object.assign(new Error("CHECKPOINT_INVALID: malformed login checkpoint"), {
      code: "CHECKPOINT_INVALID",
    });
  }
  validateCheckpointEnvironment(data);
  return data;
}

async function handleCheckpointReadError(error, checkpointPath, label) {
  if (error?.code === "ENOENT") return;
  if (!["CHECKPOINT_ENVIRONMENT_INVALID", "CHECKPOINT_ENVIRONMENT_MISMATCH"].includes(error?.code)) {
    throw error;
  }
  // 新 Attempt 不复用旧认证环境，但也不删除用户原有的可恢复状态。
  const stat = await fs.lstat(checkpointPath);
  if (!stat.isFile()) throw error;
  const archivedPath = `${checkpointPath}.incompatible-${crypto.randomUUID()}.json`;
  await fs.rename(checkpointPath, archivedPath);
  await fs.chmod(archivedPath, 0o600);
  console.log(`[${label}] Saved login checkpoint cannot be reused: ${error.message}`);
  console.log(`[checkpoint] Preserved previous login state: ${path.basename(archivedPath)}`);
}

function checkpointEnvironmentIdentity() {
  const attemptId = String(process.env.SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID || "").trim();
  const profileId = String(process.env.SUB_CONVERT_ENVIRONMENT_PROFILE_ID || "").trim();
  const hasAttemptVariable = Object.hasOwn(process.env, "SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID");
  const hasProfileVariable = Object.hasOwn(process.env, "SUB_CONVERT_ENVIRONMENT_PROFILE_ID");
  const inConsoleEnvironment = hasAttemptVariable || hasProfileVariable;
  if (inConsoleEnvironment && (!attemptId || !profileId)) {
    const error = new Error(
      "CHECKPOINT_INVALID: Console environment requires both SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID and SUB_CONVERT_ENVIRONMENT_PROFILE_ID",
    );
    error.code = "CHECKPOINT_ENVIRONMENT_INVALID";
    throw error;
  }
  return {
    attemptId,
    profileId,
    inConsoleEnvironment,
  };
}

function validateCheckpointEnvironment(data) {
  const environment = checkpointEnvironmentIdentity();
  if (!environment.inConsoleEnvironment) return;
  if (
    data.environment_attempt_id !== environment.attemptId
    || data.environment_profile_id !== environment.profileId
  ) {
    const error = new Error(
      "CHECKPOINT_INVALID: checkpoint environment identity does not match current Console attempt/profile",
    );
    error.code = "CHECKPOINT_ENVIRONMENT_MISMATCH";
    throw error;
  }
}

async function writePrivateJson(filePath, data) {
  if (process.env.SUB_CONVERT_OPERATION_ID
    && (Object.hasOwn(data, "activation_succeeded") || Object.hasOwn(data, "already_enabled")
      || Object.hasOwn(data, "password"))) {
    data = {
      ...data,
      operation_id: process.env.SUB_CONVERT_OPERATION_ID,
      scope: process.env.SUB_CONVERT_JOB_SCOPE,
    };
  }
  await writeJsonAtomic(filePath, data, { mode: 0o600 });
  await fs.chmod(filePath, 0o600);
}

async function writeJsonAtomic(filePath, data, options = {}) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      tempPath,
      `${JSON.stringify(data, null, 2)}\n`,
      options.mode ? { mode: options.mode } : undefined,
    );
    JSON.parse(await fs.readFile(tempPath, "utf8"));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function removeProtocolCheckpoint(checkpointPath) {
  try {
    await fs.unlink(checkpointPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function isExpiredCheckpointError(error) {
  return /CHECKPOINT_INVALID|SESSION_SELECTION_INVALID|CODEX_AUTH_LOGIN_REQUIRED|TOTP_ACCESS_TOKEN_MISSING|invalid_state|no longer valid|session.+(?:invalid|expired)|expired.+session/i.test(
    String(error?.message || ""),
  );
}

function shouldRetryAddPhoneWithoutChannel(message) {
  const text = String(message || "");
  return (
    text.includes("/api/accounts/add-phone/send") &&
    /HTTP (400|409)/i.test(text) &&
    /channel|invalid_state|no longer valid|session/i.test(text)
  );
}

function isInvalidPhoneAuthorizationStepError(message) {
  const text = String(message || "");
  return (
    text.includes("/api/accounts/add-phone/send")
    && /(?:invalid_auth_step|Invalid authorization step)/i.test(text)
  );
}

function securityCheckRequiredError() {
  return new Error(
    "[security-check-required] Phone binding was rejected because the browser security-check state is missing. " +
      "The verified email checkpoint was kept, but repeating email login will not fix this response.",
  );
}

function isSecurityCheckRequiredError(error) {
  return String(error?.message || "").includes("[security-check-required]");
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--help" || item === "-h") args.help = true;
    else if (item === "--verbose" || item === "-v") args.verbose = true;
    else if (item === "--debug-auth") args.debugAuth = true;
    else if (item === "--web-only") args.webOnly = true;
    else if (item.startsWith("--oauth-profile=")) args.oauthProfile = item.slice("--oauth-profile=".length);
    else if (item === "--oauth-profile") args.oauthProfile = argv[++i];
    else if (item.startsWith("--result-mode=")) args.resultMode = item.slice("--result-mode=".length);
    else if (item === "--result-mode") args.resultMode = argv[++i];
    else if (item.startsWith("--authorization-mode=")) {
      args.authorizationMode = item.slice("--authorization-mode=".length);
    } else if (item === "--authorization-mode") {
      args.authorizationMode = argv[++i];
    }
    else if (item === "--setup-totp") args.setupTotp = true;
    else if (item === "--add-password") args.addPassword = true;
    else if (item.startsWith("--password-add-result=")) args.passwordAddResult = item.slice("--password-add-result=".length);
    else if (item === "--password-add-result") args.passwordAddResult = argv[++i];
    else if (item.startsWith("--totp-result=")) args.totpResult = item.slice("--totp-result=".length);
    else if (item === "--totp-result") args.totpResult = argv[++i];
    else if (item.startsWith("--email=")) args.email = item.slice("--email=".length);
    else if (item === "--email") args.email = argv[++i];
    else if (item.startsWith("--workspace-id=")) args.workspaceId = item.slice("--workspace-id=".length);
    else if (item === "--workspace-id") args.workspaceId = argv[++i];
    else if (item.startsWith("--phone=")) args.phone = item.slice("--phone=".length);
    else if (item === "--phone") args.phone = argv[++i];
    else if (item.startsWith("--out=")) args.out = item.slice("--out=".length);
    else if (item === "--out") args.out = argv[++i];
    else if (item.startsWith("--sub2api-out=")) args.sub2apiOut = item.slice("--sub2api-out=".length);
    else if (item === "--sub2api-out") args.sub2apiOut = argv[++i];
    else if (item.startsWith("--output-mode=")) args.outputMode = item.slice("--output-mode=".length);
    else if (item === "--output-mode") args.outputMode = argv[++i];
    else if (item === "--no-sub2api-export") args.noSub2apiExport = true;
    else if (item.startsWith("--refresh-sub2api=")) args.refreshSub2api = item.slice("--refresh-sub2api=".length);
    else if (item === "--refresh-sub2api") args.refreshSub2api = argv[++i];
    else if (item.startsWith("--checkpoint=")) args.checkpoint = item.slice("--checkpoint=".length);
    else if (item === "--checkpoint") args.checkpoint = argv[++i];
    else if (item.startsWith("--resume-checkpoint=")) args.resumeCheckpoint = item.slice("--resume-checkpoint=".length);
    else if (item === "--resume-checkpoint") args.resumeCheckpoint = argv[++i];
    else if (item.startsWith("--sub2api-name=")) args.sub2apiName = item.slice("--sub2api-name=".length);
    else if (item === "--sub2api-name") args.sub2apiName = argv[++i];
    else if (item.startsWith("--concurrency=")) args.concurrency = item.slice("--concurrency=".length);
    else if (item === "--concurrency") args.concurrency = argv[++i];
    else if (item.startsWith("--priority=")) args.priority = item.slice("--priority=".length);
    else if (item === "--priority") args.priority = argv[++i];
    else if (item.startsWith("--rate-multiplier=")) args.rateMultiplier = item.slice("--rate-multiplier=".length);
    else if (item === "--rate-multiplier") args.rateMultiplier = argv[++i];
    else if (item.startsWith("--proxy=")) args.proxy = item.slice("--proxy=".length);
    else if (item === "--proxy") args.proxy = argv[++i];
    else if (item.startsWith("--tls-profile=")) args.tlsProfile = item.slice("--tls-profile=".length);
    else if (item === "--tls-profile") args.tlsProfile = argv[++i];
    else if (item === "--native-http") args.nativeHttp = true;
    else if (item.startsWith("--chatgpt-base=")) args.chatgptBase = item.slice("--chatgpt-base=".length);
    else if (item === "--chatgpt-base") args.chatgptBase = argv[++i];
    else if (item.startsWith("--auth-base=")) args.authBase = item.slice("--auth-base=".length);
    else if (item === "--auth-base") args.authBase = argv[++i];
    else if (item.startsWith("--codex-client-id=")) args.codexClientId = item.slice("--codex-client-id=".length);
    else if (item === "--codex-client-id") args.codexClientId = argv[++i];
    else if (item.startsWith("--codex-redirect-uri=")) {
      args.codexRedirectUri = item.slice("--codex-redirect-uri=".length);
    } else if (item === "--codex-redirect-uri") args.codexRedirectUri = argv[++i];
    else throw new Error(`Unknown argument: ${item}`);
  }
  return args;
}

async function ask(rl, prompt) {
  return (await rl.question(prompt)).trim();
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function normalizeProxyUrl(value) {
  const pool = parseProxyPool(value);
  if (pool.length > 1) throw new Error("协议进程只接受 Console 为当前 Attempt 分配的一条代理");
  return pool[0] || null;
}

function base64Url(buffer) {
  return Buffer.from(buffer)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function safeUrl(url) {
  try {
    const parsed = new URL(url);
    for (const key of parsed.searchParams.keys()) {
      if (/code|token|state|csrf|nonce|otp|email|phone|login_hint|challenge|auth_page|auth_session_logging_id|device_id|ext-oai-did/i.test(key)) {
        parsed.searchParams.set(key, "<redacted>");
      }
    }
    return parsed.toString();
  } catch {
    return String(url);
  }
}

function summarizeHtml(html) {
  const title = /<title[^>]*>(.*?)<\/title>/is.exec(html)?.[1];
  const heading = /<h1[^>]*>.*?<span[^>]*>(.*?)<\/span>.*?<\/h1>/is.exec(html)?.[1];
  const text = decodeHtml((heading || title || "").replace(/<[^>]*>/g, "").trim());
  if (text) return text;
  return "HTML page";
}

function decodeHtml(text) {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function isOAuthCallbackUrl(url, redirectUri = null) {
  try {
    const parsed = new URL(url);
    if (redirectUri) {
      const expected = new URL(redirectUri);
      if (parsed.origin === expected.origin && parsed.pathname === expected.pathname) return true;
      // 异常回调也停在导航边界，由完整 state/redirect 校验拒绝，避免携带 code 发出 GET。
      if (parsed.searchParams.has("state")
        && (parsed.searchParams.has("code") || parsed.searchParams.has("error"))) return true;
    }
    return (
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      parsed.pathname === "/auth/callback"
    );
  } catch {
    return false;
  }
}

function isAuthLoginPage(value) {
  try {
    return ["/log-in", "/log-in/password", "/log-in-or-create-account"].includes(new URL(value).pathname);
  } catch {
    return false;
  }
}

function printHelp() {
  console.log(`Usage:
  node src/protocol-login.mjs [options]

Options:
  --email <email>                 Email address. If omitted, prompt manually.
  --workspace-id <id>             Authorize the specified workspace instead of the default.
  --phone <phone>                 Phone number in E.164 format. If omitted, prompt when needed.
  --web-only                      Only complete ChatGPT web login, skip Codex OAuth.
  --authorization-mode <mode>     oauth (default) or web (ChatGPT session only).
  --oauth-profile <profile>       codex (default) or siwc.
  --result-mode <mode>            token (default for codex) or callback (SIWC).
  --setup-totp                    Sign in and set up TOTP 2FA; skip Codex OAuth.
  --totp-result <file>            Private 2FA setup result. Default: ${DEFAULT_TOTP_RESULT}
  --add-password                  Sign in and add a password to a passwordless account.
  --password-add-result <file>    Private add-password result. Default: ${DEFAULT_PASSWORD_ADD_RESULT}
  --out <file>                    Output JSON path. Default: ${DEFAULT_OUT}
  --sub2api-out <file>            sub2api import JSON path. Default: ${DEFAULT_SUB2API_OUT}
  --output-mode <mode>            both, session, or sub2api. Default: both
  --no-sub2api-export             Do not exchange OAuth code or write sub2api import JSON.
  --refresh-sub2api <file>        Refresh an existing sub2api OAuth file without email login.
  --checkpoint <file>             Save resumable login state after email verification.
  --resume-checkpoint <file>      Resume a saved login state before requesting a new email code.
  --sub2api-name <name>           Account name in sub2api. Default: oauth---<email>
  --concurrency <number>          sub2api concurrency. Default: 10
  --priority <number>             sub2api priority. Default: 1
  --rate-multiplier <number>      sub2api rate_multiplier. Default: 1
  --proxy <url>                   Account proxy; supports http, socks5 and socks5h.
  --tls-profile <name>            Explicit curl_cffi browser profile (required for ChatGPT/Auth TLS transport)
  --native-http                   Disable the Python TLS fingerprint transport.
  --chatgpt-base <url>            Default: ${DEFAULT_CHATGPT_BASE}
  --auth-base <url>               Default: ${DEFAULT_AUTH_BASE}
  --codex-client-id <id>          Default: ${DEFAULT_CODEX_CLIENT_ID}
  --codex-redirect-uri <url>      Default: ${DEFAULT_CODEX_REDIRECT_URI}
  --verbose                       Print HTTP request status lines.
  --debug-auth                    Print auth cookie/page state diagnostics.

Notes:
  Set CHATGPT_LOGIN_PASSWORD for password login, CHATGPT_TOTP_SECRET for automatic
  6-digit TOTP generation, and CHATGPT_NEW_PASSWORD for --add-password. These values
  are read from the environment and are not logged.
  Existing phone-bound accounts are supported. If session/select returns workspaces,
  the script skips add-phone/send and goes directly to workspace selection.
  OAuth code can only be exchanged once; rerun login if token exchange fails with invalid_grant.
`);
}

export {
  run,
  ProtocolClient,
  CookieJar,
  authenticateLoginPage,
  isAuthLoginPage,
  isOAuthCallbackUrl,
  resolveClientDeviceId,
  writeJsonAtomic,
};

const isMainModule = process.argv[1]
  && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) run().catch((error) => {
  const diagnosticOptions = { sensitiveValues: [
    process.env.CHATGPT_LOGIN_PASSWORD, process.env.CHATGPT_TOTP_SECRET,
    process.env.CHATGPT_NEW_PASSWORD, process.env.CHATGPT_PROXY_URL,
  ] };
  const verificationCode = verificationFailureCode(error);
  if (verificationCode) {
    const status = Number.isInteger(error.verificationHttpStatus) ? `HTTP ${error.verificationHttpStatus} ` : "";
    console.error(`[verification-stopped:${verificationCode}] ${status}${verificationFailures[verificationCode].message}`);
  } else if (isProxyRiskControlError(error)) {
    console.error(`[proxy-risk-retry] ${runtimeErrorText(error, diagnosticOptions)}`);
  } else {
    console.error(`[error] ${runtimeErrorText(error, diagnosticOptions)}`);
    const details = runtimeDiagnosticText(error, diagnosticOptions);
    if (details) console.error(`[runtime] ${details}`);
  }
  process.exitCode = 1;
});

function isProxyRiskControlError(error) {
  if (/^(?:PYTHON_|TLS_|SENTINEL_|ENVIRONMENT_|ERR_)/.test(String(error?.code || ""))) return false;
  return /PROXY_RISK_CONTROL|PROXY_CONNECTION_RETRY/i.test(String(error?.message || ""));
}
