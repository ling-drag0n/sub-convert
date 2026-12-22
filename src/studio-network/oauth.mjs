import {
  errorFrom,
  jsonObject,
  text,
} from "./errors.mjs";
import { withOAuthRefreshLock } from "../oauth-refresh-lock.mjs";

const DEFAULT_OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const DEFAULT_OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const MISSING_REFRESH_TOKEN = "__missing_refresh_token__";

function normalizeRefreshBody(body) {
  const input = jsonObject(body);
  const provider = text(input.provider).toLowerCase();
  if (!["openai", "anthropic"].includes(provider)) {
    throw errorFrom("刷新 provider 必须是 openai 或 anthropic", {
      status: 400,
      code: "invalid_provider",
    });
  }
  const refreshToken = text(input.refresh_token);
  if (!refreshToken || refreshToken === MISSING_REFRESH_TOKEN) {
    throw errorFrom("缺少可用的 refresh_token", {
      status: 400,
      code: "not_refreshable",
    });
  }
  return {
    provider,
    refreshToken,
    clientId: text(input.client_id),
    scopes: Array.isArray(input.scopes)
      ? input.scopes.map(text).filter(Boolean)
      : [],
  };
}

export function createOAuthService({ env, postJson }) {
  async function refresh(body, { signal } = {}) {
    signal?.throwIfAborted();
    const input = normalizeRefreshBody(body);
    const endpoint = input.provider === "openai"
      ? text(env.STUDIO_OPENAI_TOKEN_URL) || DEFAULT_OPENAI_TOKEN_URL
      : text(env.STUDIO_ANTHROPIC_TOKEN_URL);
    if (!endpoint) {
      throw errorFrom("未配置 Anthropic OAuth token endpoint", {
        status: 503,
        code: "upstream_not_configured",
      });
    }
    const clientId =
      input.clientId ||
      (input.provider === "openai"
        ? text(env.STUDIO_OPENAI_CLIENT_ID) || DEFAULT_OPENAI_CLIENT_ID
        : text(env.STUDIO_ANTHROPIC_CLIENT_ID));
    if (!clientId) {
      throw errorFrom("Anthropic 刷新必须提供 client_id 或服务端配置", {
        status: 400,
        code: "client_id_required",
      });
    }
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: input.refreshToken,
    });
    if (input.scopes.length) params.set("scope", input.scopes.join(" "));
    return withOAuthRefreshLock({
      endpoint,
      clientId,
      refreshToken: input.refreshToken,
      ...(env.SUB_CONVERT_OAUTH_LOCK_ROOT ? { directory: env.SUB_CONVERT_OAUTH_LOCK_ROOT } : {}),
    }, async ({ markRequestStarted, markRejected }) => {
      let payload;
      signal?.throwIfAborted();
      markRequestStarted();
      try {
        payload = await postJson(endpoint, {
          body: params,
          contentType: "application/x-www-form-urlencoded",
          timeoutMs: Number(env.STUDIO_REFRESH_TIMEOUT_MS) >= 1
            ? Math.trunc(Number(env.STUDIO_REFRESH_TIMEOUT_MS))
            : 30_000,
          headers: { Accept: "application/json" },
          signal,
        });
      } catch (error) {
        if (error?.status >= 400 && error.status < 500 && error.status !== 408) markRejected();
        throw error;
      }
      if (!text(payload?.access_token)) {
        throw errorFrom("刷新响应缺少 access_token", {
          status: 200,
          code: "invalid_response",
          retryable: true,
        });
      }
      return payload;
    });
  }

  return { refresh };
}


export {
  DEFAULT_OPENAI_CLIENT_ID,
  DEFAULT_OPENAI_TOKEN_URL,
  normalizeRefreshBody,
};
