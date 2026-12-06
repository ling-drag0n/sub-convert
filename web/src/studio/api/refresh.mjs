import { studioFetch } from "../../api/studio-client.mjs";
import { buildRefreshRequest, RefreshRequestError } from "../domain/refresh.mjs";
import { redactMessage } from "../lib/input-text.mjs";

function refreshHttpError(status) {
  const errors = new Map([
    [401, ["authentication_required", "刷新服务需要重新登录"]],
    [403, ["origin_mismatch", "刷新请求未通过来源校验，请重新加载页面"]],
    [413, ["request_too_large", "刷新请求内容过大"]],
    [429, ["rate_limited", "刷新请求过于频繁，请稍后重试"]],
  ]);
  const [code, message] = errors.get(status) || (status >= 500
    ? ["service_unavailable", "刷新服务暂时不可用，请稍后重试"]
    : ["http_error", "刷新请求失败"]);
  return new RefreshRequestError(code, message, {
    status, retryable: status === 429 || status >= 500,
  });
}

export async function refreshCredential(record, { fetchImpl = studioFetch, signal } = {}) {
  const request = buildRefreshRequest(record);
  let response;
  try {
    signal?.throwIfAborted();
    response = await fetchImpl("/api/v1/token/refresh", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Studio-Refresh": "1",
      },
      body: JSON.stringify(request),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    if (Number.isInteger(error?.status)) throw error;
    throw new RefreshRequestError("network_error", "连接刷新服务失败", { retryable: true });
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    throw response.ok
      ? new RefreshRequestError("invalid_response", "刷新服务返回了无效响应", {
          status: response.status, retryable: true,
        })
      : refreshHttpError(response.status);
  }
  signal?.throwIfAborted();
  if (!response.ok) {
    const error = normalizeRefreshError(payload);
    throw new RefreshRequestError(
      error.code || "refresh_failed",
      redactMessage(error.message, [request.refresh_token, request.client_id]),
      { status: response.status, retryable: error.retryable },
    );
  }
  if (typeof payload?.access_token !== "string" || !payload.access_token.trim()) {
    throw new RefreshRequestError("invalid_response", "刷新响应缺少 access token", { retryable: true });
  }
  return payload;
}

function normalizeRefreshError(payload) {
  const nested = payload?.error && typeof payload.error === "object" ? payload.error : {};
  return {
    code: typeof payload?.code === "string" ? payload.code : nested.code,
    message: typeof payload?.error === "string"
      ? payload.error
      : typeof nested.message === "string" ? nested.message : "刷新请求失败",
    retryable: typeof payload?.retryable === "boolean" ? payload.retryable : nested.retryable,
  };
}
