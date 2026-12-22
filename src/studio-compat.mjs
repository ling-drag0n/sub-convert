import crypto from "node:crypto";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { validateAuthorizationResult } from "./web-session-result.mjs";
import { normalizeOAuthWorkspaces } from "./oauth-workspaces.mjs";
import { EMAIL_CODE, PHONE_CODE, PHONE_NUMBER } from "../shared/auth-contract.mjs";
import { normalizeAuthorizationMode } from "../shared/authorization-mode.mjs";

const MODES = new Set(["password", "password_2fa", "password_mfa", "email_otp"]);
const TERMINAL = new Set(["completed", "failed", "canceled", "reauth_required", "resume_available"]);
const CHALLENGE_TTL = 10 * 60_000;
const SUPPORTED_ROUTES = new Set([
  "/api/v1/relogin", "/api/v1/relogin/probe", "/api/v1/relogin/probe/recovery",
  "/api/v1/token/refresh", "/api/v1/mfa/lookup", "/api/v1/mfa/codes",
  "/api/v1/studio/capabilities",
]);

function failure(status, code, message, detail = {}) {
  return Object.assign(new Error(message), { status, code, ...detail });
}

function clientKey(req) {
  const value = String(req.headers["x-session-studio-client"] || "");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(value)) {
    throw failure(400, "invalid_client", "页面会话标识无效，请刷新页面后重试");
  }
  return value;
}

function principalScope(principal) {
  return String(principal?.scope || "");
}

function routeModule(pathname) {
  if (pathname === "/api/v1/token/refresh") return "token_refresh";
  if (pathname.startsWith("/api/v1/mfa/")) return "online_mfa";
  if (pathname.startsWith("/api/v1/relogin/probe")) return "probe";
  if (pathname === "/api/v1/relogin") return "authorization";
  return null;
}

export function createStudioCompat({
  readJson, sendJson, withEmailJobLock, startStudio, startWorkspace: startWorkspaceJob, submitJobInput, cancelJob,
  publicJob, network, sanitize = (value) => String(value),
  access,
  pollIntervalMs = 150, maxWaitMs = 25 * 60_000,
  challengeTtlMs = CHALLENGE_TTL,
  sweepIntervalMs = 30_000,
}) {
  if (!access || typeof access.require !== "function") {
    throw new TypeError("studio compatibility requires access.require");
  }
  const sessions = new Map();
  const activeRequests = new Set();
  let closed = false;
  const ownsJob = (session) => (
    session.operationId === session.job.operationId
    && (!session.scope || !session.job.scope || session.scope === String(session.job.scope))
  );
  const lockedInput = (session, body) => withEmailJobLock(session.job.email, () => {
    if (!ownsJob(session) || sessions.get(session.id) !== session) {
      throw failure(410, "challenge_expired", "当前验证已失效，请重新开始");
    }
    return submitJobInput(session.job, body, session.principal);
  });
  const lockedCancel = async (session) => {
    if (!ownsJob(session)) return "superseded";
    return cancelJob(session.job, session.principal, session.operationId);
  };
  const expiryTimer = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.expiresAt <= Date.now() && !session.busy) {
        sessions.delete(session.id);
        void lockedCancel(session).catch(() => {});
      }
    }
  }, sweepIntervalMs);
  expiryTimer.unref();

  function sessionFor(req, id, principal) {
    const session = sessions.get(String(id || ""));
    if (
      !session
      || session.client !== clientKey(req)
      || session.expiresAt <= Date.now()
      || !ownsJob(session)
      || (session.scope && session.scope !== principalScope(principal))
    ) {
      throw failure(410, "challenge_expired", "登录会话已过期，请重新开始");
    }
    return session;
  }

  function errorPayload(error) {
    const message = sanitize(error.message || "本地服务处理失败").slice(0, 500);
    return { status: "failed", error: {
      code: error.code || "local_service_error",
      message,
      retryable: Boolean(error.retryable),
      ...(error.requires_relogin !== undefined ? { requires_relogin: error.requires_relogin } : {}),
      ...(error.provider_status ? { provider_status: error.provider_status } : {}),
      ...(error.recovery_id ? { recovery_id: error.recovery_id } : {}),
      ...(error.stage ? { stage: error.stage } : {}),
      ...(error.diagnostic_code ? { diagnostic_code: error.diagnostic_code } : {}),
    } };
  }

  function challenge(session, type) {
    session.expiresAt = Date.now() + challengeTtlMs;
    session.challengeType = type;
    const web = session.authorizationMode === "web";
    const reason = type === "email_otp" && session.job.emailOtpRejected
      ? web ? "invalid_code" : "oauth_invalid_code"
      : web ? "web_session_required" : "oauth_required";
    return {
      status: "challenge_required",
      job_id: session.job.id,
      authorization_mode: session.authorizationMode,
      challenge: {
        id: session.id,
        type,
        reason,
        expires_in: Math.max(1, Math.floor(challengeTtlMs / 1000)),
        attempts_left: 3,
        ...(type.startsWith("phone") ? {
          channels: ["sms", "whatsapp"],
          channel: session.phoneChannel || "sms",
        } : {}),
      },
    };
  }

  async function completed(session) {
    const data = JSON.parse(await fs.readFile(session.job.outputPath, "utf8"));
    const validated = validateAuthorizationResult(data, {
      authorizationMode: session.authorizationMode,
      email: session.job.email,
      accountId: session.accountId,
      requireComplete: session.authorizationMode !== "web",
    });
    const { credentials } = validated;
    sessions.delete(session.id);
    const result = {
      status: "completed",
      job_id: session.job.id,
      workspace_id: session.job.workspaceId || null,
      authorization_mode: session.authorizationMode,
      workspaces: normalizeOAuthWorkspaces(validated.workspaces || session.job.workspaces),
      credential: {
        ...credentials,
        type: session.authorizationMode === "web" ? "web_session" : "codex",
        email: credentials.email || session.job.email,
        last_refresh: new Date().toISOString(),
      },
    };
    if (session.authorizationMode === "web") {
      result.web_session = data;
    }
    return result;
  }

  async function waitForResult(session, signal, progress) {
    const started = Date.now();
    let lastProgress = "";
    while (Date.now() - started < maxWaitMs) {
      signal.throwIfAborted();
      if (!ownsJob(session)) throw failure(410, "challenge_expired", "原任务已被新的授权操作替换");
      const job = session.job;
      if (job.status === "completed" && job.resultSaved) return completed(session);
      if (TERMINAL.has(job.status)) {
        const code = job.status === "canceled" ? "cancelled" : job.verificationFailure || "relogin_failed";
        throw failure(422, code,
          job.lastError || job.prompt || "授权未完成，请检查资料后重试");
      }
      if (job.status === "mfa_otp") {
        if (!session.mfaCode) throw failure(422, "fresh_code_required", "需要最新的 MFA 验证码，请补充资料后重试");
        const code = session.mfaCode;
        session.mfaCode = "";
        await lockedInput(session, { action: "mfa_otp", value: code });
      } else if (job.status === "password") {
        throw failure(422, "password_required", "需要账号密码，请补充密码后重试");
      } else if (job.status === "email_otp" && (!job.mailApiUrl || job.mailStatus === "error")) {
        return challenge(session, "email_otp");
      } else if (job.status === "phone") {
        return challenge(session, "phone_number");
      } else if (job.status === "phone_otp") {
        return challenge(session, "phone_otp");
      }
      const visible = publicJob(job);
      const state = job.status === "queued" ? "queued" : "running";
      const progressKey = `${state}:${visible.queuePosition || 1}`;
      if (progressKey !== lastProgress) {
        progress({ status: state, position: visible.queuePosition || 1, waiting_seconds: Math.floor((Date.now() - started) / 1000) });
        lastProgress = progressKey;
      }
      await delay(pollIntervalMs, undefined, { signal });
    }
    throw failure(504, "task_timeout", "本地授权任务等待超时，请稍后重试", { retryable: true });
  }

  async function start(req, body, principal) {
    if (closed) throw failure(503, "service_closed", "本地授权服务正在关闭");
    const client = clientKey(req);
    const scope = principalScope(principal);
    access.require(principal, "authorization");
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw failure(400, "invalid_email", "请输入有效邮箱");
    if (!MODES.has(body.auth_mode)) throw failure(400, "invalid_auth_mode", "登录方式无效");
    const hasAuthorizationMode = Object.hasOwn(body, "authorization_mode")
      || Object.hasOwn(body, "authorizationMode");
    const requestedAuthorizationMode = hasAuthorizationMode
      ? normalizeAuthorizationMode(body.authorization_mode ?? body.authorizationMode)
      : null;
    const password = typeof body.password === "string" ? body.password : "";
    const mfaCode = String(body.mfa_code || "").trim();
    if (body.auth_mode !== "email_otp" && !password) throw failure(400, "password_required", "当前登录方式需要密码");
    if (mfaCode && !/^\d{6}$/.test(mfaCode)) throw failure(400, "invalid_mfa_code", "MFA 验证码必须是 6 位数字");
    const credentials = {
      password: body.auth_mode === "email_otp" ? "" : password,
      totpSecret: body.auth_mode === "email_otp" ? "" : String(body.mfa_secret || ""),
      mailApiUrl: String(body.inbox_url || ""),
    };
    const requestedWorkspaceId = String(body.account_id || "").trim();
    const job = await startStudio(email, credentials, principal, {
      proxyUrl: body.proxy_url, integrations: body.integrations,
      ...(requestedAuthorizationMode ? { authorizationMode: requestedAuthorizationMode } : {}),
      ...(requestedWorkspaceId ? { requestedWorkspaceId } : {}),
    });
    // 新任务由 job-service 默认 OAuth；已有终态任务未显式传模式时沿用原任务模式。
    const authorizationMode = normalizeAuthorizationMode(
      job?.authorizationMode ?? requestedAuthorizationMode,
    );
    const session = {
      id: crypto.randomBytes(32).toString("base64url"), client, scope, principal, job,
      authorizationMode,
      accountId: requestedWorkspaceId, mfaCode,
      operationId: job.operationId,
      expiresAt: Date.now() + maxWaitMs, busy: false,
    };
    sessions.set(session.id, session);
    return session;
  }

  async function startWorkspaceSession(req, body, principal) {
    if (typeof startWorkspaceJob !== "function") {
      throw failure(503, "workspace_switch_unavailable", "当前服务未启用空间切换");
    }
    const client = clientKey(req);
    const scope = principalScope(principal);
    access.require(principal, "authorization");
    const jobId = String(body.job_id || "").trim();
    const workspaceId = String(body.workspace_id || "").trim();
    if (!jobId) throw failure(400, "job_id_required", "缺少任务 ID");
    if (!workspaceId) throw failure(400, "workspace_id_required", "缺少目标空间 ID");
    const hasAuthorizationMode = Object.hasOwn(body, "authorization_mode")
      || Object.hasOwn(body, "authorizationMode");
    const requestedAuthorizationMode = hasAuthorizationMode
      ? normalizeAuthorizationMode(body.authorization_mode ?? body.authorizationMode)
      : null;
    const job = await startWorkspaceJob(jobId, workspaceId, principal, {
      ...(Object.hasOwn(body, "proxy_url") ? { proxyUrl: body.proxy_url } : {}),
      ...(Object.hasOwn(body, "integrations") ? { integrations: body.integrations } : {}),
      ...(requestedAuthorizationMode ? { authorizationMode: requestedAuthorizationMode } : {}),
    });
    const authorizationMode = normalizeAuthorizationMode(
      job?.authorizationMode ?? requestedAuthorizationMode,
    );
    const session = {
      id: crypto.randomBytes(32).toString("base64url"),
      client, scope, principal, job,
      authorizationMode,
      accountId: workspaceId, workspaceId,
      operationId: job.operationId,
      expiresAt: Date.now() + maxWaitMs, busy: false,
    };
    sessions.set(session.id, session);
    return session;
  }

  async function resume(session, body) {
    if ((Object.hasOwn(body, "authorization_mode") || Object.hasOwn(body, "authorizationMode"))
      && normalizeAuthorizationMode(body.authorization_mode ?? body.authorizationMode) !== session.authorizationMode) {
      throw failure(409, "authorization_mode_mismatch", "当前验证期间不能切换授权方式");
    }
    if (body.challenge_type === "phone_number") {
      if (session.challengeType !== "phone_number") throw failure(409, "challenge_mismatch", "当前会话未等待手机号");
      const channel = String(body.phone_channel || "sms");
      if (!["sms", "whatsapp"].includes(channel)) throw failure(400, "invalid_channel", "手机号验证通道无效");
      if (typeof body.phone_number !== "string" || !PHONE_NUMBER.test(body.phone_number)) {
        throw failure(400, "invalid_phone_number", "手机号必须为 E.164 格式");
      }
      await lockedInput(session, { action: "phone", value: body.phone_number, phoneChannel: channel });
      session.phoneChannel = channel;
    } else if (body.challenge_type === "phone_otp") {
      if (session.challengeType !== "phone_otp") throw failure(409, "challenge_mismatch", "当前会话未等待手机验证码");
      if (typeof body.phone_code !== "string" || !PHONE_CODE.test(body.phone_code)) {
        throw failure(400, "invalid_phone_code", "手机验证码必须为 4–8 位数字");
      }
      await lockedInput(session, { action: "phone_otp", value: body.phone_code });
    } else {
      if (body.challenge_type !== undefined && body.challenge_type !== "email_otp") {
        throw failure(400, "invalid_challenge_type", "验证类型无效");
      }
      if (session.challengeType !== "email_otp") throw failure(409, "challenge_mismatch", "当前会话未等待邮箱验证码");
      if (typeof body.email_code !== "string" || !EMAIL_CODE.test(body.email_code)) {
        throw failure(400, "invalid_email_code", "邮箱验证码必须为 6 位数字");
      }
      await lockedInput(session, { action: "email_otp", value: body.email_code });
    }
    session.expiresAt = Date.now() + maxWaitMs;
    return session;
  }

  async function handle(req, res, url, principal = null) {
    const pathname = url.pathname;
    if (!pathname.startsWith("/api/v1/")) return false;
    if (!SUPPORTED_ROUTES.has(pathname)) return false;
    const abort = new AbortController();
    activeRequests.add(abort);
    const disconnect = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", disconnect);
    let session;
    let ownsOperation = false;
    let inputsAccepted = false;
    let sensitiveValues = [];
    try {
      if (closed) throw failure(503, "service_closed", "本地授权服务正在关闭");
      res.setHeader("Cache-Control", "no-store");
      const module = routeModule(pathname);
      if (module) access.require(principal, module);
      if (pathname === "/api/v1/studio/capabilities" && req.method === "GET") {
        sendJson(res, 200, network.capabilities(principal));
        return true;
      }
      if (req.method !== "POST") throw failure(405, "method_not_allowed", "此接口需要 POST 请求");
      const body = await readJson(req);
      abort.signal.throwIfAborted();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw failure(400, "invalid_body", "请求内容必须为 JSON 对象");
      }
      sensitiveValues = Object.entries(body)
        .filter(([key, value]) => /password|secret|token|code|inbox_url|proxy_url/i.test(key) && typeof value === "string")
        .map(([, value]) => value).filter(Boolean);
      if (pathname === "/api/v1/token/refresh") {
        sendJson(res, 200, await network.refresh(body, { signal: abort.signal, principal }));
      } else if (pathname.startsWith("/api/v1/mfa/")) {
        sendJson(res, 200, await network.lookup(body, { signal: abort.signal, principal }));
      } else if (pathname === "/api/v1/relogin/probe/recovery") {
        sendJson(res, 200, await network.releaseRecovery(body, {
          clientId: clientKey(req), signal: abort.signal, principal,
        }));
      } else if (pathname === "/api/v1/relogin/probe") {
        sendJson(res, 200, await network.probe(body, {
          signal: abort.signal, clientId: clientKey(req), principal,
        }));
      } else if (body.action === "cancel") {
        session = sessionFor(req, body.challenge_id, principal);
        const state = await lockedCancel(session);
        sessions.delete(session.id);
        if (state !== "canceled") {
          throw failure(409, state === "completed" ? "already_completed" : "already_terminal",
            "当前任务已经结束，未执行取消");
        }
        sendJson(res, 200, { status: "cancelled" });
      } else {
        if (!["start", "resume", "workspace"].includes(body.action)) {
          throw failure(400, "invalid_action", "重登操作无效");
        }
        session = body.action === "start"
          ? await start(req, body, principal)
          : body.action === "workspace"
            ? await startWorkspaceSession(req, body, principal)
            : sessionFor(req, body.challenge_id, principal);
        if (session.busy) throw failure(409, "challenge_busy", "当前验证步骤正在处理，请等待");
        session.busy = true;
        ownsOperation = true;
        if (body.action === "resume") await resume(session, body);
        inputsAccepted = true;
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "X-Accel-Buffering": "no",
          "X-Session-Studio-Start-Limit": "20",
          "X-Session-Studio-Start-Window": "60",
        });
        const progress = (event) => { if (!res.destroyed) res.write(`${JSON.stringify({ type: "progress", ...event })}\n`); };
        const result = await waitForResult(session, abort.signal, progress);
        if (!res.destroyed) res.end(`${JSON.stringify({ type: "result", payload: result })}\n`);
      }
    } catch (error) {
      if (session && ownsOperation && (inputsAccepted || abort.signal.aborted)) {
        sessions.delete(session.id);
        await lockedCancel(session).catch(() => {});
      }
      if (!res.destroyed && !res.writableEnded) {
        let message = String(error.message || "本地服务处理失败");
        for (const value of sensitiveValues) message = message.split(value).join("[已隐藏]");
        error.message = message;
        const payload = errorPayload(error);
        if (res.headersSent) res.end(`${JSON.stringify({ type: "result", payload })}\n`);
        else {
          const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
            ? error.status : error.code === "timeout" ? 504 : error.name === "AbortError" ? 499 : 502;
          sendJson(res, status, payload);
        }
      }
    } finally {
      activeRequests.delete(abort);
      sensitiveValues = [];
      if (session && ownsOperation) {
        session.busy = false;
        session.mfaCode = "";
      }
      res.off("close", disconnect);
    }
    return true;
  }

  return {
    handle,
    async close() {
      closed = true;
      clearInterval(expiryTimer);
      for (const request of activeRequests) request.abort();
      await Promise.allSettled([...sessions.values()].map((session) => lockedCancel(session)));
      sessions.clear();
    },
  };
}
