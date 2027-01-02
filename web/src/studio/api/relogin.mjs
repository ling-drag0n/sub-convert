// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { createRequestPacer } from "../lib/request-pacer.mjs";
import { ONLINE_MFA_MODE, PASSWORD_MFA_MODE, PASSWORD_MODE, PHONE_CHANNELS, isReloginFailurePayload, normalizePhoneNumber, normalizePhoneVerificationCode, normalizeVerificationCode, resolveLoginMode } from "../domain/relogin-input.mjs";
import { normalizeReloginError } from "../domain/relogin-errors.mjs";
import { studioFetch as fetch } from "../../api/studio-client.mjs";
import { normalizeAuthorizationMode } from "../../../../shared/authorization-mode.mjs";
import { normalizeAuthorizationProfile } from "../../../../shared/authorization-profile.mjs";
const RELOGIN_ENDPOINT = "/api/v1/relogin";
const defaultReloginPacer = createRequestPacer();
let pageClientId;

function decorateTransportError(error) {
  if (!error || error.code || error.name === "AbortError") return error;
  const message = String(error.message || "");
  if (/(?:timeout|timed\s*out|超时)/i.test(message)) {
    Object.assign(error, {
      code: "task_timeout",
      errorCode: "task_timeout",
      retryable: true,
      stage: "timeout",
    });
  } else if (/(?:network error|failed to fetch|fetch failed|econn(?:reset|refused)|enotfound|eai_again|tls|dns)/i.test(message)) {
    Object.assign(error, {
      code: "upstream_network_error",
      errorCode: "upstream_network_error",
      retryable: true,
      stage: "worker",
    });
  }
  return error;
}
function getPageClientId() {
  pageClientId ||= globalThis.crypto.randomUUID();
  return pageClientId;
}
function responseContentType(response) {
  return String(response?.headers?.get?.("Content-Type") || "").trim();
}
function responseFormat(contentType) {
  const normalized = String(contentType || "").toLowerCase();
  if (normalized.includes("html")) return "html";
  if (normalized.includes("json")) return "json";
  if (normalized.includes("text/plain")) return "text";
  return "unknown";
}
function invalidReloginResponse(response, format, contentType) {
  const status = Number(response?.status);
  return {
    code: "invalid_response",
    message: Number.isInteger(status) ? `重登响应格式异常（HTTP ${status}）` : "重登响应格式异常",
    ...(Number.isInteger(status) ? { http_status: status } : {}),
    diagnostics: {
      response_format: format,
      ...(contentType ? { content_type: contentType } : {}),
      ...(Number.isInteger(status) ? { http_status: status } : {})
    }
  };
}
async function readReloginJsonResponse(response) {
  const contentType = responseContentType(response);
  try {
    return await response.json();
  } catch (error) {
    if (error?.name === "AbortError" || !(error instanceof SyntaxError)) throw error;
    return invalidReloginResponse(response, responseFormat(contentType), contentType);
  }
}
async function readReloginResponse(response, onProgress) {
  const contentType = responseContentType(response);
  if (!contentType.toLowerCase().includes("application/x-ndjson")) return readReloginJsonResponse(response);
  const n = response.body.getReader(),
    o = new TextDecoder();
  let i = "",
    a = 0,
    s,
    c = false;
  try {
    for (;;) {
      const {
        value: u,
        done: d
      } = await n.read();
      if (a += u?.byteLength || 0, a > 4 * 1024 * 1024) throw new Error("重登响应体积超过限制");
      i += d ? o.decode() : o.decode(u, {
        stream: true
      });
      d && i.trim() && (i += `
`);
      let f;
      for (; (f = i.indexOf(`
`)) >= 0;) {
        const p = i.slice(0, f).trim();
        if (i = i.slice(f + 1), !p) continue;
        const g = JSON.parse(p);
        if (c) throw new Error("重登响应包含重复或乱序结果");
        g.type === "result" && (s = g.payload, c = true);
        g.type === "progress" && ["queued", "running"].includes(g.status) && onProgress?.({
          status: g.status,
          stage: typeof g.stage === "string" ? g.stage : typeof g.phase === "string" ? g.phase : "",
          phase: typeof g.phase === "string" ? g.phase : typeof g.stage === "string" ? g.stage : "",
          message: typeof g.message === "string" ? g.message : "",
          mailStatus: typeof g.mail_status === "string" ? g.mail_status : "",
          autoEmailOtp: g.auto_email_otp === true,
          mailPollAttempts: Math.max(0, Math.trunc(Number(g.mail_poll_attempts)) || 0),
          mailApiError: typeof g.mail_api_error === "string" ? g.mail_api_error : "",
          mailLastCheckedAt: typeof g.mail_last_checked_at === "string" ? g.mail_last_checked_at : "",
          position: Math.max(1, Math.min(128, Math.trunc(Number(g.position)) || 1)),
          waitingSeconds: Math.max(0, Math.min(1800, Math.trunc(Number(g.waiting_seconds)) || 0))
        });
      }
      if (d) {
        if (c) return s;
        throw new Error("重登连接已结束，但尚未返回结果");
      }
    }
  } finally {
    await n.cancel().catch(() => {});
    n.releaseLock();
  }
}
async function requestRelogin(body, options = {}) {
  const n = options.fetchImpl || fetch,
    o = new AbortController(),
    i = () => o.abort(options.signal?.reason);
  options.signal?.aborted ? i() : options.signal?.addEventListener("abort", i, {
    once: true
  });
  let a = false;
  const s = setTimeout(() => {
    a = true;
    o.abort();
  }, options.timeoutMs || (body.action === "start" ? 156e4 : 93e4));
  try {
    let c;
    try {
      c = await n(options.url || RELOGIN_ENDPOINT, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        keepalive: !!options.keepalive,
        headers: {
          "Content-Type": "application/json",
          "X-Session-Studio-Relogin": "1",
          "X-Session-Studio-Client": getPageClientId(),
          Accept: "application/x-ndjson, application/json"
        },
        body: JSON.stringify(body),
        signal: o.signal
      });
    } catch (d) {
      if (a && !options.signal?.aborted) {
        const f = new Error("重登请求等待超时");
        throw f.code = "task_timeout", f.errorCode = "task_timeout", f.retryable = true, f.stage = "timeout", f.detail = "", f;
      }
      throw d;
    }
    body.action === "start" && options.onRatePolicy?.(Number(c.headers?.get?.("X-Session-Studio-Start-Limit")), Number(c.headers?.get?.("X-Session-Studio-Start-Window")));
    const u = await readReloginResponse(c, options.onProgress);
    if (!c.ok || isReloginFailurePayload(u)) {
      const d = normalizeReloginError(
        c.status ? { ...u, http_status: c.status } : u,
        options.sensitiveValues || []
      ),
        f = new Error(d.message || d.detail || (c.ok ? "重登流程未完成" : `重登服务返回 HTTP ${c.status}`));
      throw f.code = d.code, f.errorCode = d.code, f.retryable = d.retryable, f.stage = d.stage, f.detail = d.detail, f.diagnostics = d.diagnostics, f.rateLimit = d.rateLimit, f.retryAfterSeconds = d.retryAfterSeconds, f.httpStatus = c.status, f;
    }
    return u;
  } catch (c) {
    if (a && !options.signal?.aborted) {
      const u = new Error("重登请求等待超时");
      throw Object.assign(u, {
        code: "task_timeout",
        errorCode: "task_timeout",
        retryable: true,
        stage: "timeout",
        detail: ""
      }), u;
    }
    throw decorateTransportError(c);
  } finally {
    clearTimeout(s);
    options.signal?.removeEventListener("abort", i);
  }
}
async function startRelogin(candidate, options = {}) {
  const n = resolveLoginMode(candidate?.authMode, candidate?.inboxUrl),
    authorizationMode = normalizeAuthorizationMode(options.authorizationMode),
    authorizationProfile = normalizeAuthorizationProfile(options.authorizationProfile),
    o = options.startPacer || defaultReloginPacer,
    i = Date.now(),
    a = n === ONLINE_MFA_MODE ? normalizeVerificationCode(candidate.mfaLookupCode) : [PASSWORD_MODE, PASSWORD_MFA_MODE].includes(n) ? normalizeVerificationCode(candidate.mfaCode) : "",
    s = () => requestRelogin({
      action: "start",
      email: candidate.email,
      auth_mode: n,
      password: [PASSWORD_MODE, PASSWORD_MFA_MODE, ONLINE_MFA_MODE].includes(n) ? candidate.password : undefined,
      mfa_secret: [PASSWORD_MODE, PASSWORD_MFA_MODE].includes(n) && candidate.mfaSecret || undefined,
      mfa_code: n === ONLINE_MFA_MODE ? normalizeVerificationCode(candidate.mfaLookupCode) || undefined : [PASSWORD_MODE, PASSWORD_MFA_MODE].includes(n) && normalizeVerificationCode(candidate.mfaCode) || undefined,
      inbox_url: candidate.inboxUrl || undefined,
      account_id: candidate.accountId || undefined,
      proxy_url: options.proxyUrl || null,
      integrations: options.integrations || undefined,
      authorization_mode: authorizationMode,
      ...(authorizationProfile !== "codex" ? { oauth_profile: authorizationProfile } : {}),
      ...(authorizationProfile === "siwc" ? {
        result_mode: "callback",
        oauth_session: options.oauthSession || undefined,
      } : {}),
      ...(candidate.phoneBindingMode || options.phoneBindingMode ? {
        phone_binding_mode: candidate.phoneBindingMode || options.phoneBindingMode
      } : {})
    }, {
      ...options,
      onRatePolicy: options.rateAware ? o.policy : undefined,
      sensitiveValues: [candidate.email, candidate.password, candidate.mfaSecret, candidate.mfaCode, candidate.mfaLookupCode, candidate.emailCode, candidate.inboxUrl, options.proxyUrl]
    }),
    c = await (options.rateAware ? o.run(s, {
      signal: options.signal,
      onWait: options.onRateWait,
      onStart: options.onRateStart,
      beforeStart() {
        if (a && Date.now() - i >= 15e3) throw Object.assign(new Error("等待提交较久，请获取最新 MFA / 2FA 验证码后手动继续"), {
          code: "queue_code_expired",
          stage: "admission",
          retryable: true
        });
      }
    }) : s());
  if (c?.status === "challenge_required" && c?.challenge?.id) return c;
  validateReloginResult(c, authorizationMode, authorizationProfile);
  return c;
}
async function resumeEmailCode(challengeId, code, options = {}) {
  const o = normalizeVerificationCode(code);
  const authorizationProfile = normalizeAuthorizationProfile(options.authorizationProfile);
  if (!o) throw new Error("邮箱验证码必须是 6 位数字");
  const i = await requestRelogin({
    action: "resume",
    challenge_id: String(challengeId || ""),
    email_code: o,
    authorization_mode: normalizeAuthorizationMode(options.authorizationMode),
    ...(authorizationProfile !== "codex" ? { oauth_profile: authorizationProfile } : {})
  }, {
    ...options,
    sensitiveValues: [challengeId, o]
  });
  if (i?.status === "challenge_required" && i?.challenge?.id) return i;
  validateReloginResult(i, normalizeAuthorizationMode(options.authorizationMode), authorizationProfile);
  return i;
}
async function resumePhoneChallenge(challengeId, type, input, options = {}) {
  const i = String(type || "").trim().toLowerCase();
  const authorizationProfile = normalizeAuthorizationProfile(options.authorizationProfile);
  let a,
    s = [challengeId];
  if (i === "phone_number") {
    const u = normalizePhoneNumber(input?.phone_number ?? input?.phone ?? input);
    if (!u) throw new Error("手机号必须是 E.164 格式，例如 +14155552671");
    const d = String(input?.channel || "sms").trim().toLowerCase();
    if (!PHONE_CHANNELS.includes(d)) throw new Error("手机号验证方式不受支持");
    a = {
      action: "resume",
      challenge_id: String(challengeId || ""),
      challenge_type: "phone_number",
      phone_number: u,
      phone_channel: d,
      authorization_mode: normalizeAuthorizationMode(options.authorizationMode),
      ...(authorizationProfile !== "codex" ? { oauth_profile: authorizationProfile } : {})
    };
    s.push(u);
  } else if (i === "phone_otp") {
    const u = normalizePhoneVerificationCode(input?.phone_code ?? input?.code ?? input);
    if (!u) throw new Error("手机号验证码必须是 4–8 位数字");
    a = {
      action: "resume",
      challenge_id: String(challengeId || ""),
      challenge_type: "phone_otp",
      phone_code: u,
      authorization_mode: normalizeAuthorizationMode(options.authorizationMode),
      ...(authorizationProfile !== "codex" ? { oauth_profile: authorizationProfile } : {})
    };
    s.push(u);
  } else throw new Error("不支持的手机号验证挑战");
  const c = await requestRelogin(a, {
    ...options,
    sensitiveValues: s
  });
  if (c?.status === "challenge_required" && c?.challenge?.id) return c;
  validateReloginResult(c, normalizeAuthorizationMode(options.authorizationMode), authorizationProfile);
  return c;
}
async function cancelReloginChallenge(challengeId, options = {}) {
  challengeId && (await requestRelogin({
    action: "cancel",
    challenge_id: String(challengeId)
  }, {
    ...options,
    keepalive: options.keepalive ?? true,
    sensitiveValues: [challengeId],
    timeoutMs: options.timeoutMs || 1e4
  }));
}
async function switchReloginWorkspace(jobId, workspaceId, options = {}) {
  const normalizedJobId = String(jobId || "").trim();
  const normalizedWorkspaceId = String(workspaceId || "").trim();
  const authorizationProfile = normalizeAuthorizationProfile(options.authorizationProfile);
  if (!normalizedJobId) throw new Error("空间切换缺少原重登任务标识");
  if (!normalizedWorkspaceId) throw new Error("空间切换缺少工作区标识");
  const response = await requestRelogin({
    action: "workspace",
    job_id: normalizedJobId,
    workspace_id: normalizedWorkspaceId,
    proxy_url: options.proxyUrl || undefined,
    integrations: options.integrations || undefined,
    authorization_mode: normalizeAuthorizationMode(options.authorizationMode),
    ...(authorizationProfile !== "codex" ? { oauth_profile: authorizationProfile } : {})
  }, {
    ...options,
    sensitiveValues: [
      normalizedJobId,
      normalizedWorkspaceId,
      options.proxyUrl
    ]
  });
  if (response?.status === "challenge_required" && response?.challenge?.id) {
    return response;
  }
  if (String(response?.workspace_id || "").trim() !== normalizedWorkspaceId) {
    throw new Error("工作区切换响应与请求目标不一致");
  }
  validateReloginResult(response, normalizeAuthorizationMode(options.authorizationMode), authorizationProfile);
  return response;
}
function validateReloginResult(response, expectedMode = "oauth", expectedProfile = "codex") {
  expectedProfile = normalizeAuthorizationProfile(expectedProfile);
  const mode = normalizeAuthorizationMode(
    response?.authorization_mode || response?.authorizationMode || expectedMode
  );
  if (mode !== expectedMode) {
    throw new Error(`重登响应授权方式不一致：请求 ${expectedMode}，响应 ${mode}`);
  }
  const responseProfile = normalizeAuthorizationProfile(
    response?.oauth_profile || response?.authorization_profile || expectedProfile
  );
  if (responseProfile !== expectedProfile) {
    throw new Error(`重登响应授权协议不一致：请求 ${expectedProfile}，响应 ${responseProfile}`);
  }
  if (expectedProfile === "siwc") {
    if (
      mode !== "oauth" ||
      response?.status !== "callback_ready" ||
      !String(response?.session_id || "").trim() ||
      !String(response?.callback_url || "").trim()
    ) {
      throw new Error("重登响应缺少完整 SIWC 回调");
    }
    return response;
  }
  if (mode === "web") {
    const bundle = response?.web_session;
    const session = bundle?.session;
    const sessionToken = session?.accessToken || session?.access_token
      || session?.credentials?.access_token || session?.credentials?.accessToken
      || session?.tokens?.access_token || session?.tokens?.accessToken;
    if (
      !response?.credential?.access_token ||
      bundle?.type !== "chatgpt-web-session" ||
      bundle?.authorization_mode !== "web" ||
      !session || typeof session !== "object" || Array.isArray(session) ||
      !Object.keys(session).length || !Array.isArray(bundle.cookies) ||
      sessionToken !== response.credential.access_token ||
      bundle.credentials?.access_token !== response.credential.access_token ||
      ["refresh_token", "refreshToken", "id_token", "idToken"].some((key) => response.credential[key])
    ) {
      throw new Error("重登响应缺少完整 Web Session");
    }
    return response;
  }
  if (
    !response?.credential?.access_token ||
    !response?.credential?.refresh_token ||
    !response?.credential?.id_token
  ) {
    throw new Error("重登响应缺少完整 OAuth 凭据");
  }
  return response;
}
export {
  cancelReloginChallenge,
  getPageClientId,
  readReloginResponse,
  resumeEmailCode,
  resumePhoneChallenge,
  startRelogin,
  switchReloginWorkspace,
  validateReloginResult
};
