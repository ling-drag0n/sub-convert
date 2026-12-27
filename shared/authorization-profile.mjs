export const AUTHORIZATION_PROFILES = Object.freeze(["codex", "siwc"]);

// 授权实现的业务隔离键。历史任务未保存该字段时按 Codex 处理，保证旧数据可继续恢复。
export function normalizeAuthorizationProfile(value) {
  const profile = value == null || value === ""
    ? "codex"
    : String(value).trim().toLowerCase();
  if (!AUTHORIZATION_PROFILES.includes(profile)) {
    throw Object.assign(new Error("授权配置只能是 codex 或 siwc"), {
      status: 400,
      code: "invalid_authorization_profile",
    });
  }
  return profile;
}

export function authorizationProfileFrom(input = {}) {
  const aliases = ["authorizationProfile", "authorization_profile", "oauth_profile"]
    .filter((key) => Object.hasOwn(input, key));
  if (!aliases.length) return normalizeAuthorizationProfile(undefined);
  const profiles = aliases.map((key) => normalizeAuthorizationProfile(input[key]));
  if (new Set(profiles).size > 1) {
    throw Object.assign(new Error("授权配置别名不一致"), {
      status: 400,
      code: "authorization_profile_mismatch",
    });
  }
  return profiles[0];
}

export function assertAuthorizationProfileMutable(profile) {
  if (profile === "siwc") {
    throw Object.assign(new Error("SIWC 事务的 profile 和工作区必须在开始授权时确定"), {
      status: 409,
      code: "siwc_session_immutable",
    });
  }
}

export function assertSIWCSessionRequired(profile) {
  if (profile === "siwc") {
    throw Object.assign(new Error("SIWC 需要携带服务端 OAuth 事务，通过授权接口开始"), {
      status: 400,
      code: "siwc_session_required",
      retryable: false,
    });
  }
}
