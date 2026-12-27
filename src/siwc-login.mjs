import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  normalizeSIWCCallbackSession,
  SIWC_AUTH_ORIGIN,
  validateSIWCCallbackResult,
} from "../shared/siwc-contract.mjs";

const DEFAULT_SIWC_OUTPUT = "tmp/siwc-callback.json";
const SIWC_ALLOWED_LOGIN_ORIGINS = new Set([
  SIWC_AUTH_ORIGIN,
  "https://chatgpt.com",
  "https://chat.openai.com",
]);

/**
 * 执行 SIWC callback-only 授权：由调用方持有 state/nonce/PKCE，worker 只负责
 * 浏览器登录并返回 loopback callback，不调用 /oauth/token，也不保存 checkpoint。
 */
export async function runSIWCCallbackLogin(client, options = {}) {
  const session = normalizeSIWCCallbackSession(options.session || readSessionFromEnv());
  const sessionAuthBase = new URL(session.authorization_url).origin;
  const authBase = String(options.authBase || sessionAuthBase).replace(/\/+$/, "");
  const chatgptBase = String(options.chatgptBase || authBase).replace(/\/+$/, "");
  validateSIWCLoginOrigins({ authBase, chatgptBase, sessionAuthBase });
  const email = String(options.email || "").trim();
  const password = String(options.password || "");
  const totpSecret = String(options.totpSecret || "");
  const outputPath = options.outputPath || DEFAULT_SIWC_OUTPUT;
  const authenticate = options.authenticateLoginPageFn;
  const isLoginPage = options.isAuthLoginPageFn || isAuthLoginPage;
  const deviceId = (options.resolveClientDeviceIdFn || resolveClientDeviceId)(client, authBase);

  client.oauthRedirectUri = session.redirect_uri;
  // 登录 helper 的后续导航也应用同一边界；缺少 state 的异常 callback
  // 仍先截获再校验，绝不带 code 向它发 GET。
  client.oauthCallbackBoundary = (nextUrl) => isCallbackCandidate(nextUrl, session.redirect_uri);
  console.log("[siwc] authorization started");

  let authorized = await client.follow(session.authorization_url, {
    stopAt: (nextUrl) => isCallbackCandidate(nextUrl, session.redirect_uri),
  });

  if (isLoginPage(authorized.finalUrl) || looksLikeAuthStep(authorized.finalUrl, authBase)) {
    if (isInteractionPage(authorized.finalUrl, authorized.last?.text)) {
      throw interactionRequired();
    }
    if (typeof authenticate !== "function") {
      throw Object.assign(new Error("SIWC_LOGIN_HELPER_UNAVAILABLE"), {
        code: "SIWC_LOGIN_HELPER_UNAVAILABLE",
      });
    }
    const auth = await authenticate(client, {
      authBase,
      chatgptBase,
      email,
      // Headless Worker 不等待 stdin；需要补充资料时由上层恢复交互。
      rl: { async question() { throw interactionRequired(); } },
      password,
      totpSecret,
      deviceId,
      directOAuth: true,
      callbackOnly: true,
      siwcSession: session,
      authPage: authorized,
      authRequestStartedAt: new Date().toISOString(),
    });
    if (!auth.continuation) throw interactionRequired();
    authorized = auth.continuation;
  }

  if (isCallbackCandidate(authorized.finalUrl, session.redirect_uri)) {
    const document = validateSIWCCallbackResult({
      type: "siwc-callback",
      version: 1,
      oauth_profile: "siwc",
      result_mode: "callback",
      session_id: session.session_id,
      callback_url: authorized.finalUrl,
    }, session);
    await writeJsonAtomic(outputPath, document, { mode: 0o600 });
    await fs.chmod(outputPath, 0o600);
    console.log("[siwc] callback received");
    return document;
  }

  if (isInteractionPage(authorized.finalUrl, authorized.last?.text)) {
    throw interactionRequired();
  }
  throw Object.assign(new Error("SIWC_AUTHORIZATION_INCOMPLETE"), {
    code: "SIWC_AUTHORIZATION_INCOMPLETE",
  });
}

export function validateSIWCLoginOrigins({ authBase, chatgptBase, sessionAuthBase }) {
  if (authBase !== sessionAuthBase || authBase !== SIWC_AUTH_ORIGIN) {
    throw Object.assign(new Error("SIWC_AUTH_BASE_MISMATCH"), { code: "SIWC_AUTH_BASE_MISMATCH" });
  }
  assertTrustedLoginOrigin(chatgptBase);
}

export function readSessionFromEnv() {
  const raw = String(process.env.SUB_CONVERT_SIWC_SESSION || "").trim();
  if (!raw) {
    throw Object.assign(new Error("SIWC_SESSION_REQUIRED"), { code: "SIWC_SESSION_REQUIRED" });
  }
  if (Buffer.byteLength(raw, "utf8") > 32 * 1024) {
    throw Object.assign(new Error("SIWC_SESSION_INVALID"), { code: "SIWC_SESSION_INVALID" });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("SIWC_SESSION_INVALID"), { code: "SIWC_SESSION_INVALID" });
  }
}

function isCallbackCandidate(value, redirectUri) {
  let parsed;
  let expected;
  try {
    parsed = new URL(value);
    expected = new URL(redirectUri);
  } catch {
    return false;
  }
  return (parsed.origin === expected.origin && parsed.pathname === expected.pathname)
    || parsed.searchParams.has("code")
    || parsed.searchParams.has("error");
}

function looksLikeAuthStep(value, authBase) {
  try {
    const parsed = new URL(value);
    return parsed.origin === authBase
      && (parsed.pathname.startsWith("/log-in") || parsed.pathname.startsWith("/api/accounts/"));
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

function resolveClientDeviceId(client, chatgptBase) {
  const deviceId = String(
    client?.jar?.value?.("oai-did", `${chatgptBase}/`)
      || client?.deviceId
      || client?.browserIdentity?.deviceId
      || "",
  ).trim();
  if (!deviceId) {
    throw Object.assign(new Error("ENVIRONMENT_DEVICE_ID_REQUIRED"), {
      code: "ENVIRONMENT_DEVICE_ID_REQUIRED",
    });
  }
  client.setDeviceId?.(deviceId);
  return deviceId;
}

async function writeJsonAtomic(filePath, data, options = {}) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, options.mode ? { mode: options.mode } : undefined);
    JSON.parse(await fs.readFile(tempPath, "utf8"));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function isInteractionPage(value, html = "") {
  let pathname = "";
  try {
    pathname = new URL(value).pathname.toLowerCase();
  } catch {}
  // 登录页的 HTML 往往会包含服务条款、授权说明等“consent”文案。
  // 这里必须先按认证路由排除，不能把普通登录页误判成需要人工交互的
  // consent/challenge 页面，否则账密和 2FA helper 根本不会被调用。
  if (pathname === "/log-in"
    || pathname.startsWith("/log-in/")) {
    return false;
  }
  if (["/choose-an-account", "/consent", "/authorize/consent", "/security-check", "/challenge"]
    .some((item) => pathname === item || pathname.startsWith(`${item}/`))) {
    return true;
  }
  // Auth pages ship a large client-side bundle. Searching the raw HTML makes
  // words such as "consent" or "challenge" inside scripts look like a
  // visible user-interaction page and aborts the password/TOTP helper before
  // it can submit the configured credentials. Only inspect rendered text.
  const text = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ");
  return /choose\s+(?:an\s+)?account|select\s+(?:an\s+)?account|consent|additional\s+(?:security\s+)?verification|security\s+check|challenge/i.test(text);
}

function interactionRequired() {
  return Object.assign(new Error("SIWC_INTERACTION_REQUIRED"), {
    code: "SIWC_INTERACTION_REQUIRED",
  });
}

function assertTrustedLoginOrigin(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw Object.assign(new Error("SIWC_CHATGPT_BASE_MISMATCH"), { code: "SIWC_CHATGPT_BASE_MISMATCH" });
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/"
    || parsed.search || parsed.hash || !SIWC_ALLOWED_LOGIN_ORIGINS.has(parsed.origin)) {
    throw Object.assign(new Error("SIWC_CHATGPT_BASE_MISMATCH"), { code: "SIWC_CHATGPT_BASE_MISMATCH" });
  }
}
