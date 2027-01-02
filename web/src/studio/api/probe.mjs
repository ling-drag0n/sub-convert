// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { redactMessage } from "../lib/input-text.mjs";
import { getPageClientId, readReloginResponse } from "./relogin.mjs";
import { describeReloginFailure } from "../domain/relogin-errors.mjs";
import { studioFetch as fetch } from "../../api/studio-client.mjs";
const PROBE_MODELS = Object.freeze([{
  value: "gpt-6-astra",
  label: "gpt-6-astra · 极高"
}, {
  value: "gpt-5.6-sol",
  label: "gpt-5.6-sol · 极高"
}]);
const DEFAULT_PROBE_MODEL = "gpt-6-astra";
const PROBE_REASONING_EFFORT = "xhigh";
const PROBE_TIMEOUT_MS = 123e4;
function normalizeProbeModel(model = DEFAULT_PROBE_MODEL) {
  if (!PROBE_MODELS.some(t => t.value === model)) throw Object.assign(new Error("测活模型不受支持"), {
    code: "invalid_model"
  });
  return model;
}
const PROBE_ERROR_MESSAGES = Object.freeze({
  auth_failed: "认证已失效",
  account_unavailable: "账号已停用、删除或暂停",
  quota_exceeded: "使用额度不足",
  model_unavailable: "测活模型不可用或未开通",
  invalid_model: "测活模型仅支持 gpt-6-astra 或 gpt-5.6-sol",
  rate_limited: "请求限流，请稍后再测",
  access_denied: "访问被拒绝，请核对权限或安全验证",
  upstream_unavailable: "上游服务暂时异常",
  probe_timeout: "测活超时，尚未确认可用",
  network_error: "服务器连接测活上游失败，尚未确认可用",
  upstream_dns_error: "服务器解析上游域名失败",
  upstream_tls_error: "上游 TLS 连接或证书验证失败",
  upstream_timeout: "上游连接或读取超时",
  upstream_response_interrupted: "上游回复尚未完成，连接或读取中断",
  client_network_error: "浏览器未能连接本站测活接口",
  client_read_error: "浏览器读取测活响应时连接中断",
  site_http_error: "本站或代理返回错误，尚未收到有效测活结果",
  site_invalid_response: "本站或代理返回了非预期内容，不是有效测活 JSON",
  client_processing_error: "测活结果处理异常",
  incomplete_response: "模型回复未完成",
  empty_response: "未收到有效文本回复",
  invalid_response: "测活响应格式异常",
  upstream_web_page: "上游返回了网页而非模型回复，本次未确认账号可用",
  probe_busy: "测活名额暂满，请稍后再测",
  probe_client_busy: "当前页面的测活名额已满，请等待或取消后再提交",
  probe_queue_full: "测活等待队列已满，请稍后再测",
  probe_queue_timeout: "排队等待超时，本次尚未调用模型",
  challenge_expired: "验证会话已过期，请重新登录当前账号",
  probe_unavailable: "测活服务正在更新，请稍后再试",
  probe_recovery_owned: "已有页面在处理该账号的认证修复，请等待或手动重登",
  probe_recovery_busy: "自动重登占用名额已满，请稍后或手动重登",
  probe_rejected: "上游拒绝了测活请求",
  relogin_material_missing: "认证失效；登录资料已清理，请重新导入后重登",
  fresh_code_required: "认证失效；请填写新的 MFA / 2FA 验证码后重登"
});
const PROBE_STAGE_LABELS = Object.freeze({
  queue: "测活排队",
  connect: "服务器连接上游",
  response: "服务器读取回复",
  decode: "服务器解析回复",
  client_connect: "浏览器连接本站",
  client_read: "浏览器读取响应",
  client_decode: "浏览器解析响应"
});
const NETWORK_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER"]);
const normalizeHttpStatus = e => Number.isInteger(e) && e >= 100 && e <= 599 ? e : undefined;
const PROBE_RESPONSE_LABELS = Object.freeze({
  sse: "流式事件",
  json: "JSON",
  html: "网页内容",
  unknown: "未识别"
});
const PROBE_CONTENT_TYPES = new Set(["text/event-stream", "application/json", "text/plain", "text/html", "application/x-ndjson", "application/octet-stream", "missing", "other"]);
function describeProbeFailure(error) {
  const t = Object.hasOwn(PROBE_ERROR_MESSAGES, error?.code) ? error.code : "probe_failed";
  return {
    status: "failed",
    code: t,
    message: PROBE_ERROR_MESSAGES[t] || "测活未完成，请稍后再试",
    requiresRelogin: t === "auth_failed" && error?.requiresRelogin === true,
    checkedAt: new Date().toISOString(),
    providerStatus: normalizeHttpStatus(error?.providerStatus),
    httpStatus: normalizeHttpStatus(error?.httpStatus),
    stageLabel: PROBE_STAGE_LABELS[error?.stage] || "",
    diagnosticCode: NETWORK_ERROR_CODES.has(error?.diagnosticCode) ? error.diagnosticCode : undefined,
    responseFormatLabel: Object.hasOwn(PROBE_RESPONSE_LABELS, error?.responseFormat) ? PROBE_RESPONSE_LABELS[error.responseFormat] : "",
    contentType: PROBE_CONTENT_TYPES.has(error?.contentType) ? error.contentType : ""
  };
}
function canRecoverLogin(candidate, allowCode = false) {
  return candidate ? candidate.authMode === "email_otp" ? !!candidate.email : !!(candidate.email && candidate.password && (candidate.mfaSecret || allowCode && (candidate.mfaCode || candidate.mfaLookupCode))) : false;
}
function clearRecoveryCodes(candidate) {
  return {
    ...candidate,
    mfaCode: "",
    mfaLookupCode: "",
    emailCode: "",
    raw: undefined
  };
}
async function probeCredential(credential, options = {}) {
  const n = normalizeProbeModel(options.model),
    o = new AbortController(),
    i = () => o.abort();
  options.signal?.aborted ? o.abort() : options.signal?.addEventListener("abort", i, {
    once: true
  });
  let a = false;
  const s = setTimeout(() => {
    a = true;
    o.abort();
  }, options.timeoutMs || PROBE_TIMEOUT_MS);
  try {
    let c;
    try {
      o.signal.throwIfAborted();
      c = await (options.fetchImpl || fetch)("/api/v1/relogin/probe", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        signal: o.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Session-Studio-Probe": "1",
          "X-Session-Studio-Client": getPageClientId(),
          Accept: "application/x-ndjson, application/json"
        },
        body: JSON.stringify({
          access_token: credential.access_token,
          account_id: credential.account_id || undefined,
          model: n
        })
      });
    } catch {
      throw Object.assign(new Error("连接测活接口失败"), {
        code: "client_network_error",
        stage: "client_connect"
      });
    }
    let u;
    try {
      u = await readReloginResponse(c, options.onProgress);
    } catch (d) {
      throw Object.assign(new Error("读取测活响应失败"), {
        code: c.ok ? d instanceof SyntaxError ? "site_invalid_response" : "client_read_error" : "site_http_error",
        httpStatus: c.status,
        stage: d instanceof SyntaxError ? "client_decode" : "client_read"
      });
    }
    if (!c.ok || u?.error) {
      const d = new Error("测活未完成");
      throw d.code = u?.error?.code || "site_http_error", d.requiresRelogin = d.code === "auth_failed" && u?.error?.requires_relogin === true, d.providerStatus = u?.error?.provider_status, d.httpStatus = c.status, d.stage = u?.error?.stage, d.diagnosticCode = u?.error?.diagnostic_code, d.responseFormat = u?.error?.response_format, d.contentType = u?.error?.content_type, d.recoveryId = typeof u?.error?.recovery_id == "string" && /^[A-Za-z0-9_-]{32,128}$/.test(u.error.recovery_id) ? u.error.recovery_id : undefined, d;
    }
    if (!u || u.status !== "active" || typeof u.answer != "string" || !u.answer.trim()) throw Object.assign(new Error("测活响应格式异常"), {
      code: "site_invalid_response",
      httpStatus: c.status,
      stage: "client_decode"
    });
    return {
      status: "active",
      model: /^[a-zA-Z0-9._-]{1,100}$/.test(u.model || "") ? u.model : "",
      reasoningEffort: u.reasoning_effort === PROBE_REASONING_EFFORT ? PROBE_REASONING_EFFORT : "",
      answer: redactMessage(u.answer.slice(0, 6e3), [credential.access_token, credential.refresh_token, credential.id_token, credential.account_id], 6e3),
      latencyMs: Math.max(0, Math.min(PROBE_TIMEOUT_MS, Number(u.latency_ms) || 0)),
      checkedAt: new Date().toISOString()
    };
  } catch (c) {
    throw options.signal?.aborted ? new DOMException("Aborted", "AbortError") : a ? Object.assign(new Error("测活超时"), {
      code: "probe_timeout"
    }) : c.code ? c : Object.assign(new Error("测活结果处理异常"), {
      code: "client_processing_error"
    });
  } finally {
    clearTimeout(s);
    options.signal?.removeEventListener("abort", i);
  }
}
async function releaseProbeRecovery(recoveryId, options = {}) {
  if (typeof recoveryId != "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(recoveryId)) return;
  const n = new AbortController(),
    o = setTimeout(() => n.abort(), 1e4);
  try {
    await (await (options.fetchImpl || fetch)("/api/v1/relogin/probe/recovery", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      keepalive: true,
      signal: n.signal,
      headers: {
        "Content-Type": "application/json",
        "X-Session-Studio-Probe": "1",
        "X-Session-Studio-Client": getPageClientId()
      },
      body: JSON.stringify({
        recovery_id: recoveryId
      })
    })).body?.cancel?.();
  } finally {
    clearTimeout(o);
  }
}
async function probeWithRecovery(result, options = {}) {
  const n = normalizeProbeModel(options.model),
    o = options.probe || probeCredential;
  let i = result,
    a = false,
    s;
  const c = () => {
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };
  try {
    for (let u = 0; u < 2; u += 1) {
      c();
      options.onStatus?.("probing", a);
      let d;
      try {
        const h = await o(i, {
          signal: options.signal,
          model: n,
          onProgress: options.onProgress
        });
        c();
        return {
          credential: i,
          probe: {
            ...h,
            retried: a
          }
        };
      } catch (h) {
        if (s ||= h?.recoveryId, c(), h?.name === "AbortError") throw h;
        d = {
          ...describeProbeFailure(h),
          model: n,
          reasoningEffort: PROBE_REASONING_EFFORT
        };
      }
      if (!d.requiresRelogin || a || !options.relogin) return {
        credential: i,
        probe: {
          ...d,
          retried: a
        }
      };
      const f = !!options.getCandidate,
        p = f ? await options.getCandidate() : options.candidate,
        g = f ? {
          ...p,
          raw: undefined
        } : clearRecoveryCodes(p);
      try {
        if (c(), !canRecoverLogin(p, f)) return {
          credential: i,
          probe: {
            ...d,
            retried: a,
            recoveryMessage: p?.password ? PROBE_ERROR_MESSAGES.fresh_code_required : PROBE_ERROR_MESSAGES.relogin_material_missing
          }
        };
        a = true;
        options.onStatus?.("reauthorizing", true);
        const h = await options.relogin(g);
        if (c(), i = h.credential, !i?.access_token || !i?.refresh_token || !i?.id_token) throw new Error("重登未返回完整凭据");
        options.onCredential?.(i);
      } catch (h) {
        if (c(), h?.name === "AbortError") throw h;
        return {
          credential: result,
          probe: {
            ...d,
            retried: a,
            recoveryMessage: "自动重登未完成，请检查登录资料后重试",
            recoveryFailure: describeReloginFailure(h, [p?.email, p?.password, p?.mfaSecret, p?.mfaCode, p?.mfaLookupCode, p?.inboxUrl, result.access_token, result.refresh_token, result.id_token])
          }
        };
      } finally {
        for (const h of ["password", "mfaSecret", "mfaCode", "mfaLookupCode", "emailCode"]) g[h] = "";
        if (g.raw = undefined, f && p) {
          for (const h of ["password", "mfaSecret", "mfaCode", "mfaLookupCode", "emailCode"]) p[h] = "";
          p.raw = undefined;
        }
      }
    }
  } finally {
    if (s) try {
      await (options.releaseRecovery || releaseProbeRecovery)(s);
    } catch {}
    s = undefined;
  }
}
export { DEFAULT_PROBE_MODEL, PROBE_MODELS, describeProbeFailure, probeWithRecovery };
