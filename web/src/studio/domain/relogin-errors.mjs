// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { redactMessage } from "../lib/input-text.mjs";
import { diagnosticText, firstLoginValue, isLoginObject, loginText, normalizeDiagnosticCode } from "../lib/login-values.mjs";
import { accountFailureCode } from "../../../../shared/account-failure.mjs";
const RELOGIN_STAGE_LABELS = Object.freeze({
  admission: "本站提交限频（尚未登录）",
  verification_admission: "本站验证码提交限频",
  queue: "等待执行",
  initializing: "初始化",
  csrf: "登录初始化",
  authorize: "账号授权",
  password: "密码验证",
  mfa: "MFA / 2FA 验证",
  email_otp: "邮箱验证码",
  email_otp_baseline: "收件箱初始检查",
  email_otp_poll: "收件箱验证码获取",
  email_otp_manual: "手动邮箱验证码",
  email_otp_verify: "邮箱验证码验证",
  phone_number: "手机号绑定",
  phone_number_submit: "提交手机号",
  phone_code_send: "发送短信 / WhatsApp 验证码",
  phone_code_verify: "校验手机号验证码",
  phone_otp: "手机号验证码",
  phone: "手机号验证",
  workspace: "账号上下文选择",
  callback: "登录回调",
  session: "新会话读取",
  oauth_authorize: "Codex OAuth 授权",
  complete: "结果生成",
  timeout: "执行超时",
  worker: "重登服务",
  exception: "重登执行"
});
const GENERIC_FAILURE_PATTERN = /^(?:重登(?:流程)?未完成|重登失败|登录失败|认证失败|请求失败|未知错误|网络错误|network error|failed to fetch|fetch failed|请求超时|超时|timeout|timed out|relogin[_ -]?failed|login[_ -]?failed|authentication[_ -]?failed|request[_ -]?failed|error|failed)[。.!！]?$/iu;
const RELOGIN_ERROR_ALIASES = Object.freeze({
  password_incorrect: "password_invalid",
  credentials_rejected: "credentials_invalid",
  password_verification_failed: "password_failed",
  mfa_code_incorrect: "mfa_code_invalid",
  mfa_code_expired: "mfa_code_expired",
  mfa_required: "mfa_required",
  mfa_verification_failed: "mfa_failed",
  email_otp_incorrect: "email_code_invalid",
  email_otp_expired: "email_code_expired",
  email_otp_verification_failed: "email_code_failed",
  email_otp_flow_incomplete: "email_flow_incomplete",
  email_otp_timeout: "email_otp_timeout",
  account_deleted: "account_deleted",
  account_deactivated: "account_deactivated",
  account_suspended: "account_suspended",
  account_unavailable: "account_unavailable",
  account_not_found: "account_not_found",
  security_challenge_required: "security_challenge",
  security_verification_incomplete: "security_verification_incomplete",
  rate_limited: "rate_limited",
  local_rate_limited: "local_rate_limited",
  local_verification_rate_limited: "local_verification_rate_limited",
  local_rate_wait_timeout: "local_rate_wait_timeout",
  network_error: "upstream_network_error",
  session_invalid: "session_invalid",
  upstream_timeout: "timeout",
  upstream_network_error: "upstream_network_error",
  upstream_unavailable: "upstream_unavailable",
  upstream_rejected: "upstream_rejected",
  authorization_failed: "authorization_failed",
  workspace_selection_failed: "workspace_failed",
  callback_failed: "callback_failed",
  session_fetch_failed: "session_failed",
  oauth_authorization_incomplete: "oauth_failed",
  oauth_token_exchange_failed: "oauth_token_exchange_failed",
  oauth_output_missing: "oauth_output_missing",
  oauth_login_required: "oauth_login_required",
  oauth_mfa_challenge_invalid: "oauth_mfa_challenge_invalid",
  oauth_email_verification_required: "oauth_email_verification_required",
  oauth_workspace_selection_failed: "oauth_workspace_selection_failed",
  oauth_organization_selection_failed: "oauth_organization_selection_failed",
  oauth_account_selection_failed: "oauth_account_selection_failed",
  oauth_callback_code_missing: "oauth_callback_code_missing",
  oauth_state_mismatch: "oauth_state_mismatch",
  oauth_pkce_missing: "oauth_pkce_missing",
  oauth_redirect_limit: "oauth_redirect_limit",
  oauth_page_unhandled: "oauth_page_unhandled",
  oauth_request_rejected: "oauth_request_rejected",
  oauth_response_invalid: "oauth_response_invalid",
  oauth_additional_step_required: "oauth_additional_step_required",
  oauth_upstream_error: "oauth_upstream_error",
  phone_otp_incorrect: "phone_code_invalid",
  phone_verification_failed: "phone_failed",
  phone_number_submit_failed: "phone_number_submit_failed",
  phone_code_send_failed: "phone_code_send_failed",
  phone_code_verify_failed: "phone_code_verify_failed",
  phone_channel_unsupported: "phone_channel_unsupported",
  phone_request_rejected: "phone_request_rejected",
  phone_response_invalid: "phone_response_invalid",
  phone_step_unexpected: "phone_step_unexpected",
  phone_country_unsupported: "phone_country_unsupported",
  phone_number_in_use: "phone_number_in_use",
  phone_number_invalid: "phone_number_invalid",
  phone_number_unsupported: "phone_number_unsupported",
  challenge_cancelled: "challenge_cancelled",
  runtime_unavailable: "runtime_unavailable",
  invalid_input: "invalid_input",
  task_timeout: "timeout",
  invalid_response: "invalid_response",
  challenge_closed: "challenge_cancelled",
  challenge_expired: "challenge_expired",
  challenge_not_found: "challenge_expired",
  invalid_request: "invalid_request",
  origin_mismatch: "origin_mismatch",
  payload_too_large: "payload_too_large",
  challenge_busy: "challenge_busy",
  pending_limit: "service_busy",
  server_busy: "service_busy",
  queue_full: "queue_full",
  queue_timeout: "queue_timeout",
  queue_code_expired: "queue_code_expired",
  temporary_storage_unavailable: "storage_unavailable"
});
const RELOGIN_ERROR_CLASSIFICATIONS = Object.freeze({
  account_blocked: "account_disabled",
  account_disabled: "account_disabled",
  account_locked: "account_disabled",
  bad_credentials: "credentials_invalid",
  bad_password: "password_invalid",
  captcha_required: "human_verification",
  connection_error: "upstream_unavailable",
  credentials_invalid: "credentials_invalid",
  deleted_account: "account_deleted",
  deleted_user: "account_deleted",
  email_does_not_exist: "account_not_found",
  email_not_found: "account_not_found",
  expired_email_otp_code: "email_code_expired",
  expired_mfa_code: "mfa_code_expired",
  expired_totp: "mfa_code_expired",
  human_verification_required: "human_verification",
  inbox_failed: "inbox_failed",
  incorrect_credentials: "credentials_invalid",
  incorrect_mfa_code: "mfa_code_invalid",
  incorrect_password: "password_invalid",
  incorrect_totp: "mfa_code_invalid",
  invalid_credentials: "credentials_invalid",
  invalid_mfa_code: "mfa_code_invalid",
  invalid_password: "password_invalid",
  invalid_phone_otp: "phone_code_invalid",
  invalid_phone_otp_code: "phone_code_invalid",
  invalid_response: "invalid_response",
  invalid_totp: "mfa_code_invalid",
  invalid_totp_code: "mfa_code_invalid",
  mailbox_failed: "inbox_failed",
  network_error: "upstream_unavailable",
  no_such_account: "account_not_found",
  password_change_required: "password_reset_required",
  password_incorrect: "password_invalid",
  password_invalid: "password_invalid",
  password_mismatch: "password_invalid",
  password_reset_required: "password_reset_required",
  phone_binding_required: "phone_required",
  phone_country_not_supported: "phone_country_unsupported",
  phone_number_required: "phone_required",
  phone_otp_invalid: "phone_code_invalid",
  phone_region_not_supported: "phone_country_unsupported",
  phone_verification_required: "phone_required",
  rate_limit_exceeded: "rate_limited",
  session_expired: "challenge_expired",
  session_invalid: "challenge_expired",
  timed_out: "timeout",
  timeout: "timeout",
  too_many_attempts: "rate_limited",
  too_many_requests: "rate_limited",
  totp_expired: "mfa_code_expired",
  totp_invalid: "mfa_code_invalid",
  unknown_account: "account_not_found",
  unknown_user: "account_not_found",
  unsupported_phone_country: "phone_country_unsupported",
  unsupported_phone_region: "phone_country_unsupported",
  upstream_error: "upstream_unavailable",
  user_blocked: "account_disabled",
  user_deactivated: "account_deactivated",
  user_deleted: "account_deleted",
  user_disabled: "account_disabled",
  user_locked: "account_disabled",
  user_not_found: "account_not_found",
  user_suspended: "account_suspended",
  wrong_email_otp_code: "email_code_invalid",
  wrong_mfa_code: "mfa_code_invalid",
  wrong_password: "password_invalid",
  wrong_phone_otp: "phone_code_invalid",
  wrong_phone_otp_code: "phone_code_invalid",
  wrong_totp: "mfa_code_invalid",
  wrong_totp_code: "mfa_code_invalid"
});
const PHONE_ERROR_LABELS = Object.freeze({
  invalid_number: "号码无效",
  number_in_use: "号码已被使用",
  number_unsupported: "号码类型不支持",
  country_unsupported: "号码地区不支持",
  invalid_code: "验证码被明确拒绝",
  channel_unsupported: "发码通道不支持",
  session_invalid: "会话失效",
  rate_limited: "请求受限",
  security_rejected: "安全验证或风控拒绝",
  request_rejected: "请求被拒绝，具体原因未确认",
  upstream_unavailable: "上游服务异常",
  unrecognized_error: "上游原因尚未识别",
  malformed_response: "返回格式异常",
  unexpected_step: "验证步骤未推进",
  transport_error: "请求执行异常"
});
const RESPONSE_FORMAT_LABELS = Object.freeze({
  json: "JSON",
  html: "网页",
  text: "普通文本",
  empty: "空内容",
  unknown: "未识别"
});
const OAUTH_STAGE_LABELS = Object.freeze({
  authorize: "授权入口",
  login: "重新登录要求",
  password: "授权阶段密码验证",
  mfa: "授权阶段 MFA 验证",
  email_code_send: "授权阶段邮箱发码",
  email_code_verify: "授权阶段邮箱验证",
  workspace: "工作区选择",
  organization: "组织 / 项目选择",
  account_select: "账号会话选择",
  consent: "授权确认",
  callback: "授权回调",
  token_exchange: "令牌交换",
  unknown: "步骤尚未识别"
});
const OAUTH_DIAGNOSTIC_LABELS = Object.freeze({
  login_required: "要求再次登录",
  mfa_required: "缺少 MFA 验证材料",
  mfa_challenge_missing: "MFA 挑战信息缺失",
  email_code_required: "邮箱验证尚未完成",
  workspace_missing: "工作区信息缺失",
  organization_missing: "组织或项目缺失",
  account_session_missing: "账号会话标识缺失",
  callback_code_missing: "回调缺少授权码",
  state_mismatch: "授权会话校验不一致",
  pkce_missing: "交换校验信息缺失",
  redirect_limit: "授权跳转达到上限",
  page_unhandled: "页面暂未适配",
  provider_error: "上游错误页",
  provider_blocked: "上游阻止继续",
  http_rejected: "接口拒绝请求",
  response_invalid: "返回格式异常",
  additional_step: "仍需额外操作",
  transport_error: "请求或处理异常",
  unknown: "具体原因未确认"
});
function stageDiagnosticFields(stage, details) {
  return stage !== "oauth_authorize" ? phoneDiagnosticFields(stage, details) : isLoginObject(details) ? {
    ...(Number.isInteger(details.provider_status) && details.provider_status >= 100 && details.provider_status <= 599 ? {
      provider_status: details.provider_status
    } : {}),
    ...(typeof details.oauth_step == "string" && Object.hasOwn(OAUTH_STAGE_LABELS, details.oauth_step) ? {
      oauth_step: details.oauth_step
    } : {}),
    ...(typeof details.oauth_reason == "string" && Object.hasOwn(OAUTH_DIAGNOSTIC_LABELS, details.oauth_reason) ? {
      oauth_reason: details.oauth_reason
    } : {}),
  } : {};
}
function phoneDiagnosticFields(stage, details) {
  return !["phone_number_submit", "phone_code_send", "phone_code_verify"].includes(stage) || !isLoginObject(details) ? {} : {
    ...(Number.isInteger(details.provider_status) && details.provider_status >= 100 && details.provider_status <= 599 ? {
      provider_status: details.provider_status
    } : {}),
    ...(Object.hasOwn(PHONE_ERROR_LABELS, details.provider_error) ? {
      provider_error: details.provider_error
    } : {}),
  };
}
function normalizeReloginError(payload, sensitiveValues = []) {
  const outer = isLoginObject(payload) ? payload : {};
  const inner = isLoginObject(outer.error) ? outer.error : {};
  const rawCode = normalizeDiagnosticCode(loginText(
    inner.error_code, inner.errorCode, inner.code, outer.error_code, outer.errorCode, outer.code,
  ), "");
  const httpStatus = Number(inner.status ?? outer.http_status ?? outer.httpStatus ?? outer.status_code ?? outer.status);
  const messages = [...new Set([
    inner.message, inner.error_description, inner.reason, inner.failure_reason, inner.lastError,
    outer.message, outer.error_description, outer.reason, outer.failure_reason, outer.lastError,
    typeof outer.error === "string" ? outer.error : "",
  ].map((value) => loginText(value)).filter(Boolean))];
  const rawMessage = messages.find((value) => !GENERIC_FAILURE_PATTERN.test(value)) || messages[0] || "";
  const rawDetail = [...new Set([
    diagnosticText(inner.detail, outer.detail),
    ...messages.filter((value) => value !== rawMessage && !GENERIC_FAILURE_PATTERN.test(value)),
  ].filter(Boolean))].join("\n");
  const category = categoryForCode(rawCode);
  // 只用文字细化笼统错误；明确的密码、账号状态、邮箱/排队超时等代码优先。
  const inferFromMessage = !category || [
    "relogin_failed", "upstream_network_error", "upstream_unavailable", "upstream_rejected",
    "authorization_failed", "oauth_upstream_error",
  ].includes(category);
  const rawStage = normalizeDiagnosticCode(loginText(inner.stage, outer.stage));
  const text = `${rawMessage} ${rawDetail}`;
  const inferredTimeout = inferFromMessage && (httpStatus === 408 || httpStatus === 504
    || rawStage === "timeout" || /(?:timed?\s*out|timeout|超时)/iu.test(text));
  const messageCode = inferFromMessage ? accountStatusErrorCode(text) : "";
  const code = inferredTimeout ? "task_timeout" : messageCode || rawCode
    || (/\b(?:network error|fetch failed|failed to fetch|connection reset|connection refused|dns|tls handshake|网络错误|连接失败|代理错误)\b/iu.test(text)
      ? "upstream_network_error" : "relogin_failed");
  const timedOut = categoryForCode(code) === "timeout";
  const stage = timedOut && !rawStage ? "timeout" : rawStage;
  const retryable = firstLoginValue(inner.retryable, outer.retryable);
  const retryAfter = Number(inner.retry_after_seconds ?? outer.retry_after_seconds ?? outer.retryAfterSeconds);
  const diagnostics = {
    ...outer,
    ...(isLoginObject(outer.diagnostics) ? outer.diagnostics : {}),
    ...inner,
    ...(isLoginObject(inner.diagnostics) ? inner.diagnostics : {}),
  };
  return {
    code,
    stage,
    message: redactMessage(rawMessage, sensitiveValues).trim(),
    detail: redactMessage(rawDetail, sensitiveValues).trim(),
    diagnostics: {
      ...stageDiagnosticFields(stage, diagnostics),
      ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
        ? { http_status: httpStatus } : {}),
      ...(Object.hasOwn(RESPONSE_FORMAT_LABELS, diagnostics.response_format)
        ? { response_format: diagnostics.response_format } : {}),
      ...(typeof diagnostics.content_type === "string"
        ? { content_type: redactMessage(diagnostics.content_type, sensitiveValues).trim().slice(0, 160) } : {})
    },
    rateLimit: normalizeRateLimit(code, inner.rate_limit ?? outer.rate_limit ?? outer.rateLimit),
    ...(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600 ? { retryAfterSeconds: retryAfter } : {}),
    retryable: !accountFailureCode(categoryForCode(code) || code) && (timedOut || retryable === true || retryable === 1 || retryable === "true")
  };
}
function normalizeRateLimit(code, details) {
  if (!(!["local_rate_limited", "local_verification_rate_limited"].includes(code) || !isLoginObject(details)) && !(details.source !== "site" || !["page", "ip", "verification"].includes(details.scope) || !Number.isInteger(details.retry_after_seconds) || details.retry_after_seconds < 1 || details.retry_after_seconds > 60)) return {
    source: "site",
    scope: details.scope,
    retry_after_seconds: details.retry_after_seconds,
    not_started: code === "local_rate_limited" && details.not_started === true
  };
}
function failureCodeForStage(stage) {
  return stage === "password" ? "password_failed" : stage === "mfa" ? "mfa_failed" : stage.startsWith("email_otp") ? stage === "email_otp_poll" || stage === "email_otp_baseline" ? "inbox_failed" : "email_code_failed" : stage === "phone_number_submit" ? "phone_number_submit_failed" : stage === "phone_code_send" ? "phone_code_send_failed" : stage === "phone_code_verify" ? "phone_code_verify_failed" : stage.startsWith("phone") ? "phone_failed" : stage === "workspace" ? "workspace_failed" : stage === "oauth_authorize" ? "oauth_failed" : stage === "callback" ? "callback_failed" : stage === "session" ? "session_failed" : stage === "timeout" ? "timeout" : stage === "authorize" || stage === "csrf" || stage === "initializing" ? "authorization_failed" : "";
}
function categoryForCode(code) {
  return RELOGIN_ERROR_ALIASES[code] || RELOGIN_ERROR_CLASSIFICATIONS[code]
    || (Object.hasOwn(RELOGIN_ERROR_MESSAGES, code) ? code : "");
}
function classifyReloginError(error) {
  const t = error.code,
    n = error.stage;
  const category = categoryForCode(t);
  if (category) return category;
  const message = `${error.message || ""} ${error.detail || ""}`.toLowerCase();
  if (/(?:network error|failed to fetch|fetch failed|econn(?:reset|refused)|enotfound|eai_again|tls|dns)/i.test(message)) {
    return "upstream_network_error";
  }
  if (/^(?:invalid|wrong|incorrect)(?:_otp)?_code$/.test(t) || t === "invalid_code") {
    if (n === "mfa") return "mfa_code_invalid";
    if (n.startsWith("email_otp")) return "email_code_invalid";
    if (n.startsWith("phone")) return "phone_code_invalid";
  }
  return failureCodeForStage(n) || "relogin_failed";
}
function accountStatusErrorCode(message) {
  const t = loginText(message).toLowerCase();
  const permanent = accountFailureCode(t);
  if (permanent) return permanent;
  if (/\b(?:account|user) (?:does not exist|(?:was )?not found)\b|账号不存在|账户不存在|未找到(?:该)?账号/iu.test(t)) return "account_not_found";
  if (/\b(?:incorrect|invalid|wrong) password\b|密码(?:错误|不正确|无效)/iu.test(t)) return "password_invalid";
  if (/\b(?:incorrect|invalid|wrong) (?:account |email |username )?(?:or )?password\b|账号或密码(?:错误|不正确)|账户或密码(?:错误|不正确)/iu.test(t)) return "credentials_invalid";
  if (/(?:mfa|2fa|totp|authenticator).{0,24}(?:code )?(?:incorrect|invalid|wrong)|(?:incorrect|invalid|wrong).{0,24}(?:mfa|2fa|totp|authenticator)|(?:mfa|2fa|totp)验证码(?:错误|不正确|无效)/iu.test(t)) return "mfa_code_invalid";
  if (/email.{0,16}(?:otp|code).{0,16}(?:incorrect|invalid|wrong)|(?:incorrect|invalid|wrong).{0,16}email.{0,16}(?:otp|code)|邮箱验证码(?:错误|不正确|无效)/iu.test(t)) return "email_code_invalid";
  if (/phone.{0,16}(?:otp|code).{0,16}(?:incorrect|invalid|wrong)|(?:incorrect|invalid|wrong).{0,16}phone.{0,16}(?:otp|code)|手机(?:号)?验证码(?:错误|不正确|无效)/iu.test(t)) return "phone_code_invalid";
  if (!/\b(?:not|never)\s+(?:been\s+|being\s+)?rate[_ -]?limited\b/iu.test(t)
    && /\b(?:rate[_ -]?limited|rate limit exceeded|too many requests|too many attempts)\b|请求过于频繁|请求过多|尝试次数过多/iu.test(t)) return "rate_limited";
  if (/收件箱(?:获取|读取|访问|取码)?(?:失败|超时|无法)|(?:inbox|mailbox) (?:fetch|read|access) (?:failed|timed out)/iu.test(t)) return "inbox_failed";
  return "";
}
const RELOGIN_ERROR_MESSAGES = Object.freeze({
  account_unavailable: {
    label: "账号已删除或停用",
    reason: "上游明确返回该账号已被删除或停用，本次登录已终止。",
    suggestion: "请在官方页面确认账号状态；如认为状态有误，请联系官方帮助中心。"
  },
  account_deleted: {
    label: "账号已删除",
    reason: "该账号已被删除，无法继续登录。",
    suggestion: "请确认账号状态；已删除的账号不能通过重登恢复。"
  },
  account_deactivated: {
    label: "账号已停用",
    reason: "该账号当前处于停用状态，无法继续登录。",
    suggestion: "请先在官方页面恢复或重新激活账号，再执行重登。"
  },
  account_suspended: {
    label: "账号已暂停",
    reason: "该账号当前处于暂停状态，登录被拒绝。",
    suggestion: "请在官方页面查看暂停原因，并按官方指引恢复账号。"
  },
  account_disabled: {
    label: "账号不可用",
    reason: "该账号已停用、封禁、冻结或锁定。",
    suggestion: "请先在官方页面确认账号状态或按官方指引申诉。"
  },
  account_not_found: {
    label: "账号不存在",
    reason: "未找到与该邮箱对应的账号。",
    suggestion: "请检查邮箱拼写，并确认该邮箱确实注册过账号。"
  },
  password_invalid: {
    label: "密码错误",
    reason: "密码不正确，未能通过账号验证。",
    suggestion: "请核对密码；若近期修改过密码，请使用最新密码。"
  },
  credentials_invalid: {
    label: "账号或密码错误",
    reason: "账号或密码未通过验证，上游没有进一步区分。",
    suggestion: "请先核对邮箱和密码，再单独重试该账号。"
  },
  password_reset_required: {
    label: "需要重设密码",
    reason: "账号要求先完成密码重设或修改。",
    suggestion: "请先在官方登录页面完成密码重设，再重新执行。"
  },
  password_failed: {
    label: "密码验证失败",
    reason: "登录停在密码验证阶段，但上游未返回更具体的原因。",
    suggestion: "请核对账号和密码；若仍失败，请在官方页面确认账号状态。"
  },
  mfa_code_invalid: {
    label: "2FA 验证码错误",
    reason: "MFA / 2FA 验证码不正确或已经过期。",
    suggestion: "等待新验证码后重试，并确认生成验证码的设备时间准确。"
  },
  mfa_code_expired: {
    label: "2FA 验证码已过期",
    reason: "本次提交的 MFA / 2FA 验证码已经过期。",
    suggestion: "等待生成新的 6 位验证码后立即重试，并确认设备时间准确。"
  },
  mfa_required: {
    label: "需要 2FA 验证",
    reason: "该账号要求 MFA / 2FA 验证，但当前没有可用的验证码或密钥。",
    suggestion: "填写该邮箱对应的 MFA 密钥或当前有效的 6 位验证码后重试。"
  },
  mfa_failed: {
    label: "2FA 验证失败",
    reason: "登录停在 MFA / 2FA 验证阶段。",
    suggestion: "请确认密钥属于该邮箱，或重新填写当前有效的 6 位验证码。"
  },
  email_code_invalid: {
    label: "邮箱验证码错误",
    reason: "邮箱验证码不正确、已过期或已被使用。",
    suggestion: "请获取本次登录最新收到的验证码后重新输入。"
  },
  email_code_expired: {
    label: "邮箱验证码已过期",
    reason: "本次邮箱验证码或对应的登录挑战已经过期。",
    suggestion: "请重新发起该账号登录，并输入新发送的验证码。"
  },
  email_code_failed: {
    label: "邮箱验证失败",
    reason: "登录停在邮箱验证码验证阶段。",
    suggestion: "请使用本次登录触发的新验证码，并在有效期内提交。"
  },
  email_flow_incomplete: {
    label: "邮箱验证码流程未完成",
    reason: "登录流程没有进入可继续处理的邮箱验证码页面。",
    suggestion: "请单独重试该账号；若仍失败，请在官方页面确认是否出现其他安全验证。"
  },
  phone_code_invalid: {
    label: "手机验证码错误",
    reason: "手机号验证码不正确、已过期或与当前发送会话不匹配。",
    suggestion: "请只输入本次发送到当前手机号的新验证码。"
  },
  phone_required: {
    label: "需要绑定手机",
    reason: "Codex 登录要求先完成手机号绑定或验证。",
    suggestion: "按弹窗完成手机号和验证码验证后继续。"
  },
  phone_number_in_use: {
    label: "手机号已被使用",
    reason: "该手机号已绑定到其他账号，不能用于当前账号。",
    suggestion: "请改用未绑定其他账号的手机号，或先在原账号处理该号码。"
  },
  phone_number_invalid: {
    label: "手机号无效",
    reason: "上游拒绝了提交的手机号，本次修改次数已用完。",
    suggestion: "核对国际区号和完整号码后重新开始重登。"
  },
  phone_number_unsupported: {
    label: "手机号不受支持",
    reason: "上游不接受当前手机号或号码类型。",
    suggestion: "请核对完整国际号码格式，或更换其他受支持的手机号。"
  },
  phone_country_unsupported: {
    label: "手机号地区不支持",
    reason: "当前手机号所属国家或地区不受支持。",
    suggestion: "请确认国际区号，或改用官方支持国家或地区的手机号。"
  },
  phone_failed: {
    label: "手机验证失败",
    reason: "登录停在手机号绑定或验证码验证阶段。",
    suggestion: "确认国际区号、发送方式以及本次收到的最新验证码。"
  },
  phone_number_submit_failed: {
    label: "手机号提交失败",
    reason: "提交手机号未通过，尚未进入验证码输入阶段。具体号码原因未确认。",
    suggestion: "核对国际区号和完整号码，并查看下方上游状态；不要连续提交同一号码。"
  },
  phone_code_send_failed: {
    label: "验证码发送失败",
    reason: "请求发送短信或 WhatsApp 验证码失败，尚未确认发码成功；不是验证码填错。",
    suggestion: "核对所选接收通道；暂停后按官方页面提示处理，避免连续发送。"
  },
  phone_code_verify_failed: {
    label: "手机号验证码验证失败",
    reason: "验证码验证未完成，但上游没有明确表示验证码错误。",
    suggestion: "核对本次发送通道和验证码；结合上游状态处理，不自动重复提交。"
  },
  phone_channel_unsupported: {
    label: "发码通道不支持",
    reason: "上游未接受当前选择的短信或 WhatsApp 通道。",
    suggestion: "在官方页面确认可用通道后重新开始；本次没有自动切换通道或重发。"
  },
  phone_request_rejected: {
    label: "手机验证请求被拒绝",
    reason: "上游拒绝了手机验证请求，具体原因未确认；不等于号码错误或会话过期。",
    suggestion: "暂停尝试并在官方登录页面检查提示，不连续换号重试。"
  },
  phone_response_invalid: {
    label: "手机验证返回异常",
    reason: "上游返回了网页、空内容或非预期格式，未确认验证成功。",
    suggestion: "查看失败步骤和响应类型；稍后重试或在官方页面完成验证。"
  },
  phone_step_unexpected: {
    label: "手机验证步骤未推进",
    reason: "上游仍停在原步骤或未返回必要的后续信息，验证没有完成。",
    suggestion: "在官方页面检查是否需要其它操作；本次没有自动重发验证码。"
  },
  security_challenge: {
    label: "需要安全验证",
    reason: "上游要求先完成额外的账号安全验证。",
    suggestion: "请在官方登录页面完成安全验证，再重新执行重登。"
  },
  security_verification_incomplete: {
    label: "登录安全校验未完成",
    reason: "安全校验结果不完整，本次登录已停止。",
    suggestion: "请在官方登录页检查是否需要额外验证。"
  },
  human_verification: {
    label: "需要人机验证",
    reason: "上游要求额外的人机验证或安全挑战。",
    suggestion: "请先在官方登录页面完成验证，再重新执行。"
  },
  rate_limited: {
    label: "尝试过于频繁",
    reason: "登录请求受到频率或尝试次数限制。",
    suggestion: "暂停一段时间后再试，不要连续重复提交。"
  },
  upstream_rate_limited: {
    label: "上游登录限制",
    reason: "上游登录服务限制了请求频率或尝试次数，本次不自动重复登录。",
    suggestion: "暂停该账号的尝试，按官方页面要求处理；本站等待倒计时不代表上游限制已经解除。"
  },
  local_rate_limited: {
    label: "本站提交名额暂满",
    reason: "本站页面或 IP 的提交频率达到限额，本次尚未执行账号登录。",
    suggestion: "等待本站倒计时后继续；若本批已暂停，请稍后手动继续。无需因此修改账号资料。"
  },
  local_verification_rate_limited: {
    label: "本站验证码提交过快",
    reason: "本站验证码提交频率达到限额，不代表验证码错误。",
    suggestion: "暂停提交；重新开始时使用新会话发出的验证码，不重复使用旧验证码。"
  },
  local_rate_wait_timeout: {
    label: "等待提交名额超时",
    reason: "本站提交名额持续紧张，本次自动等待已结束。",
    suggestion: "请稍后手动继续未完成的账号，避免反复启动多个批次。"
  },
  risk_check: {
    label: "安全校验拦截",
    reason: "上游安全策略阻止了本次登录。",
    suggestion: "请在官方页面确认账号安全状态，避免短时间内频繁切换环境。"
  },
  inbox_failed: {
    label: "收件箱取码失败",
    reason: "未能从收件箱连接获取本次登录验证码。",
    suggestion: "检查 HTTPS 收件箱连接，或改为单账号手动输入验证码。"
  },
  email_otp_timeout: {
    label: "邮箱验证码获取超时",
    reason: "等待本次登录的新邮箱验证码已超时，尚未拿到可提交的验证码。",
    suggestion: "检查取件地址和邮件接口；确认新邮件已经到达后再提交，或重新发送验证码。"
  },
  session_invalid: {
    label: "登录会话已失效",
    reason: "当前授权会话或验证码挑战已失效。",
    suggestion: "请重新启动该账号的重登流程，并使用新发送的验证码。"
  },
  challenge_expired: {
    label: "验证会话已失效",
    reason: "当前验证码或手机号验证任务不存在、已过期或已失效。",
    suggestion: "请重新启动该账号的登录，使用新发送的验证码。"
  },
  challenge_cancelled: {
    label: "验证已取消",
    reason: "验证码输入被取消或关闭，当前登录会话已经结束。",
    suggestion: "需要继续时，请重新启动该账号的重登流程。"
  },
  challenge_busy: {
    label: "验证正在处理中",
    reason: "当前验证任务仍在处理，暂时不能重复提交。",
    suggestion: "请等待当前操作完成，不要连续点击提交。"
  },
  timeout: {
    label: "登录超时",
    reason: "重登任务超过执行时限，未能完成。",
    suggestion: "请稍后单独重试该账号；不要直接重复提交整批任务。"
  },
  upstream_network_error: {
    label: "无法连接登录服务",
    reason: "服务器连接上游登录服务时发生网络、DNS、TLS 或代理错误。",
    suggestion: "请检查服务器网络后再试；若为临时波动，可稍后单独重试。"
  },
  upstream_unavailable: {
    label: "上游服务异常",
    reason: "暂时无法连接登录服务或上游返回异常。",
    suggestion: "稍后再试；若持续出现，请检查服务器网络和上游状态。"
  },
  upstream_rejected: {
    label: "登录请求被拒绝",
    reason: "上游拒绝了当前请求，但没有提供可确认的具体账号原因。",
    suggestion: "请核对相应阶段的资料后单独重试；若持续失败，请在官方页面验证账号。"
  },
  workspace_failed: {
    label: "账号上下文失败",
    reason: "登录后没有找到可用的账号或工作区上下文。",
    suggestion: "请在官方页面确认该账号仍有可访问的个人或团队空间。"
  },
  oauth_failed: {
    label: "OAuth 授权失败",
    reason: "Codex OAuth 授权未完成，当前信息尚不足以确认具体原因。",
    suggestion: "请查看具体步骤和上游状态后单独重试；此提示本身不证明密码错误、账号停用或缺少手机号。"
  },
  oauth_login_required: {
    label: "OAuth 要求再次登录",
    reason: "Codex 授权返回了重新登录要求，现有网页会话未直接完成授权。",
    suggestion: "请在官方 Codex 登录入口完成一次登录，并检查账号当前登录要求；确认后再单独重试。"
  },
  oauth_mfa_challenge_invalid: {
    label: "OAuth MFA 信息缺失",
    reason: "授权要求 MFA，但返回的挑战信息不完整；尚未提交验证码。",
    suggestion: "请重新发起该账号授权；若持续出现，需要检查授权页面兼容性。"
  },
  oauth_email_verification_required: {
    label: "OAuth 邮箱验证未完成",
    reason: "后续 Codex 授权仍停在邮箱验证码步骤。",
    suggestion: "请确认能接收本次授权发出的新邮件；前一次网页登录验证码不应重复使用。"
  },
  oauth_workspace_selection_failed: {
    label: "OAuth 工作区选择失败",
    reason: "授权所需工作区信息缺失，或工作区选择请求未完成。",
    suggestion: "请确认账号当前可访问的工作区；若导入了旧工作区信息，请核对后重新授权。"
  },
  oauth_organization_selection_failed: {
    label: "OAuth 组织选择失败",
    reason: "授权所需组织或项目信息缺失，或选择请求未完成。",
    suggestion: "请在官方登录流程确认组织和项目的可用状态，再单独重试。"
  },
  oauth_account_selection_failed: {
    label: "OAuth 会话选择失败",
    reason: "授权需要选择账号会话，但标识缺失或选择请求未完成。",
    suggestion: "请重新建立该账号的登录会话；持续出现时需检查账号选择页面兼容性。"
  },
  oauth_callback_code_missing: {
    label: "回调缺少授权码",
    reason: "授权回调没有返回用于换取新凭据的授权码。",
    suggestion: "请重新发起完整授权，不复用旧回调；持续出现时检查最后的授权步骤。"
  },
  oauth_state_mismatch: {
    label: "授权会话校验不一致",
    reason: "回调与本次授权的会话校验信息不一致，流程已停止。",
    suggestion: "请单独重新授权该账号，避免复用其他任务的链接或回调。"
  },
  oauth_pkce_missing: {
    label: "授权校验信息缺失",
    reason: "本次流程缺少令牌交换所需的校验信息。",
    suggestion: "请重新发起授权；持续出现时需检查服务端授权上下文。"
  },
  oauth_redirect_limit: {
    label: "授权跳转未结束",
    reason: "授权流程达到跳转或页面处理上限，尚未完成回调。",
    suggestion: "请稍后单独重试；持续循环时检查官方登录要求和授权页面兼容性。"
  },
  oauth_page_unhandled: {
    label: "授权页面暂未识别",
    reason: "上游返回了当前程序尚未适配的授权页面。",
    suggestion: "请通过官方登录入口查看后续要求，并将本页错误码及步骤提供给维护者。"
  },
  oauth_request_rejected: {
    label: "OAuth 请求被拒绝",
    reason: "授权接口拒绝了请求，具体账号原因尚未确认。",
    suggestion: "请结合上游 HTTP 状态稍后单独重试；仅凭拒绝状态不应判定密码错误或封号。"
  },
  oauth_response_invalid: {
    label: "OAuth 返回格式异常",
    reason: "授权步骤返回了网页、空内容或非预期格式。",
    suggestion: "请稍后重试；持续出现时检查上游状态、服务器网络及页面兼容性。"
  },
  oauth_additional_step_required: {
    label: "授权需要额外操作",
    reason: "授权停在需要额外操作的页面，本次流程没有继续执行。",
    suggestion: "请在官方页面确认并自行完成该操作后，再重新授权。"
  },
  oauth_upstream_error: {
    label: "OAuth 上游错误页",
    reason: "上游返回了授权错误页，具体原因尚未确认。",
    suggestion: "请查看具体步骤后稍后重试；持续出现时通过官方登录入口核对账号状态。"
  },
  oauth_token_exchange_failed: {
    label: "OAuth 凭据交换失败",
    reason: "授权回调没有返回完整的 OAuth 凭据。",
    suggestion: "请单独重试该账号；若持续出现，需要检查 OAuth 回调和上游状态。"
  },
  oauth_output_missing: {
    label: "OAuth JSON 生成失败",
    reason: "OAuth 凭据已处理，但新的凭据文件没有成功生成。",
    suggestion: "请单独重试；若持续出现，需要检查服务器临时存储和输出流程。"
  },
  callback_failed: {
    label: "登录回调失败",
    reason: "上游登录回调未能完成。",
    suggestion: "请稍后单独重试；若持续失败，请检查服务器网络。"
  },
  session_failed: {
    label: "新会话读取失败",
    reason: "登录完成后没有读取到有效的新会话。",
    suggestion: "请稍后单独重试，并确认账号可正常访问 ChatGPT。"
  },
  authorization_failed: {
    label: "登录授权失败",
    reason: "登录初始化或账号授权入口未能完成。",
    suggestion: "请确认账号可在官方页面登录，然后稍后重试。"
  },
  runtime_unavailable: {
    label: "重登组件不可用",
    reason: "服务器无法加载本次重登所需的运行组件。",
    suggestion: "这是服务器运行环境问题，请检查重登服务组件后再试。"
  },
  invalid_input: {
    label: "重登资料无效",
    reason: "执行器发现必需字段缺失或字段格式不正确。",
    suggestion: "请检查当前登录方式要求的邮箱、密码、密钥或验证码格式。"
  },
  invalid_request: {
    label: "重登请求无效",
    reason: "重登服务无法接受当前请求。",
    suggestion: "请刷新页面后重新识别资料再试；若持续出现，需要检查前后端版本是否一致。"
  },
  origin_mismatch: {
    label: "请求来源不匹配",
    reason: "重登服务拒绝了非本站同源请求。",
    suggestion: "请只通过当前正式网址操作，并刷新页面后重试。"
  },
  payload_too_large: {
    label: "重登资料过大",
    reason: "当前提交的重登请求超过服务端大小限制。",
    suggestion: "请减少单次账号数量，分批执行重登。"
  },
  service_busy: {
    label: "重登服务繁忙",
    reason: "服务器当前没有空闲的重登任务名额。",
    suggestion: "请等待当前任务结束后再试，不要连续重复提交。"
  },
  queue_full: {
    label: "等待队列已满",
    reason: "当前运行和等待中的任务已达到容量上限。",
    suggestion: "请稍后再提交，避免连续重复点击。"
  },
  queue_timeout: {
    label: "排队超时",
    reason: "等待超过时限，本次尚未执行登录。",
    suggestion: "请稍后重新提交。"
  },
  queue_code_expired: {
    label: "请更新验证码",
    reason: "排队时间较长，预填的 MFA / 2FA 验证码可能已经过期，本次尚未执行登录。",
    suggestion: "请获取最新验证码后重试，或使用 2FA 密钥自动生成当前验证码。"
  },
  storage_unavailable: {
    label: "临时存储不可用",
    reason: "服务器无法安全创建本次重登所需的临时工作区。",
    suggestion: "请检查服务器磁盘和临时目录状态后再试。"
  },
  invalid_response: {
    label: "服务响应异常",
    reason: "登录服务返回的响应格式错误或缺少必要结果。",
    suggestion: "请根据 HTTP 状态和响应格式检查登录服务或代理转发后，再单独重试。"
  },
  relogin_failed: {
    label: "重登失败",
    reason: "重登流程未完成，服务端没有返回可进一步区分的原因。",
    suggestion: "请查看失败阶段并核对对应资料后，再单独重试。"
  }
});
function describeReloginFailure(payload, sensitiveValues = []) {
  const n = normalizeReloginError(payload, sensitiveValues),
    o = classifyReloginError(n),
    i = n.code === "rate_limited" && n.stage && !["queue", "admission", "verification_admission", "worker"].includes(n.stage) ? RELOGIN_ERROR_MESSAGES.upstream_rate_limited : RELOGIN_ERROR_MESSAGES[o] || RELOGIN_ERROR_MESSAGES.relogin_failed,
    a = n.message && !GENERIC_FAILURE_PATTERN.test(n.message.trim()),
    s = n.detail && !GENERIC_FAILURE_PATTERN.test(n.detail.trim()),
    c = o !== "relogin_failed" && categoryForCode(n.code),
    retryAfterSeconds = n.rateLimit?.retry_after_seconds ?? n.retryAfterSeconds;
  let u, d;
  u = c ? i.reason : a ? n.message : s ? n.detail : i.reason;
  d = [...new Set([n.message, n.detail].filter((value) => value && value !== u
    && !GENERIC_FAILURE_PATTERN.test(value.trim())))].join("\n");
  return {
    category: o,
    label: i.label,
    reason: u,
    detail: d,
    stage: n.stage,
    stageLabel: RELOGIN_STAGE_LABELS[n.stage] || "",
    suggestion: retryAfterSeconds ? `${i.suggestion} 本次建议至少等待 ${retryAfterSeconds} 秒。` : i.suggestion,
    retryable: n.retryable,
    code: n.code,
    httpStatus: n.diagnostics.http_status,
    contentType: n.diagnostics.content_type,
    providerStatus: n.diagnostics.provider_status,
    providerErrorLabel: PHONE_ERROR_LABELS[n.diagnostics.provider_error] || "",
    responseFormatLabel: RESPONSE_FORMAT_LABELS[n.diagnostics.response_format] || "",
    oauthStepLabel: OAUTH_STAGE_LABELS[n.diagnostics.oauth_step] || "",
    oauthReasonLabel: OAUTH_DIAGNOSTIC_LABELS[n.diagnostics.oauth_reason] || "",
    rateLimitScope: n.rateLimit?.scope,
    retryAfterSeconds
  };
}
export { describeReloginFailure, normalizeReloginError };
