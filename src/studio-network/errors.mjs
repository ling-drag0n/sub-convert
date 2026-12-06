export class StudioNetworkError extends Error {
  constructor(message, {
    status = 0,
    code = "network_error",
    ...details
  } = {}) {
    super(message);
    this.name = "StudioNetworkError";
    this.status = status;
    this.code = code;
    Object.assign(this, details);
  }
}

export function errorFrom(message, details = {}) {
  return new StudioNetworkError(message, details);
}

export function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function jsonObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function envNumber(env, key, fallback, minimum = 1) {
  const value = Number(env?.[key]);
  return Number.isFinite(value) && value >= minimum ? Math.trunc(value) : fallback;
}

export function errorDetailsFromPayload(payload, status) {
  const root = jsonObject(payload);
  const nested = typeof root.error === "string" ? {} : jsonObject(root.error);
  const errorCode = typeof root.error === "string" ? root.error : "";
  const code = text(
    nested.code ||
      nested.error_code ||
      errorCode ||
      root.code ||
      root.error_code,
  );
  const message = text(
    nested.message ||
      nested.error_description ||
      nested.detail ||
      root.message ||
      root.error_description ||
      root.detail,
  );
  const authFailure =
    status === 401 ||
    status === 403 ||
    ["auth_failed", "authentication_required", "invalid_grant", "invalid_token"].includes(code);
  const statusCode =
    status === 401
      ? "authentication_required"
      : status === 403
        ? "origin_mismatch"
        : status === 413
          ? "request_too_large"
          : status === 429
            ? "rate_limited"
            : status >= 500
              ? "service_unavailable"
              : "upstream_error";
  return {
    status,
    code: code || statusCode,
    message: message || `上游请求失败（HTTP ${status}）`,
    requires_relogin:
      nested.requires_relogin === true ||
      root.requires_relogin === true ||
      authFailure,
    provider_status: nested.provider_status ?? root.provider_status,
    recovery_id: text(nested.recovery_id || root.recovery_id) || undefined,
    stage: text(nested.stage || root.stage) || undefined,
    diagnostic_code: text(nested.diagnostic_code || root.diagnostic_code) || undefined,
    response_format: text(nested.response_format || root.response_format) || undefined,
    content_type: text(nested.content_type || root.content_type) || undefined,
  };
}

export function normalizeFetchError(error, { aborted = false, timedOut = false } = {}) {
  if (timedOut) {
    return errorFrom("上游请求超时", {
      status: 0,
      code: "timeout",
      retryable: true,
    });
  }
  if (aborted) {
    return errorFrom("请求已取消", {
      status: 0,
      code: "aborted",
      name: "AbortError",
    });
  }
  if (error instanceof StudioNetworkError) return error;
  return errorFrom("连接上游服务失败", {
    status: 0,
    code: "network_error",
    cause: error,
    retryable: true,
  });
}
