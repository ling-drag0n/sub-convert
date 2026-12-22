export const AUTHORIZATION_MODES = Object.freeze(["oauth", "web"]);
export const WEB_SESSION_BUNDLE_TYPE = "chatgpt-web-session";

// 授权目标与密码、邮箱、MFA 等登录方式分开；旧任务默认保留完整 OAuth。
export function normalizeAuthorizationMode(value) {
  const mode = value == null || value === "" ? "oauth" : String(value).trim().toLowerCase();
  if (!AUTHORIZATION_MODES.includes(mode)) {
    throw Object.assign(new Error("授权方式只能是 oauth 或 web"), {
      status: 400,
      code: "invalid_authorization_mode",
    });
  }
  return mode;
}
