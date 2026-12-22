// 浏览器能力展示和服务端授权共用这一份模块目录。
export const MODULES = Object.freeze([
  { id: "authorization", label: "账号授权", description: "普通、高级授权与重新登录" },
  { id: "promotion", label: "优惠检测", description: "查询当前 Web 授权账号的试用与折扣活动" },
  { id: "token_refresh", label: "令牌刷新", description: "刷新令牌与重新生成授权" },
  { id: "probe", label: "模型测活", description: "连通性检测和恢复清理" },
  { id: "online_mfa", label: "在线 MFA", description: "查询当前工作区或已配置的 MFA 服务" },
  { id: "account_setup", label: "账号设置", description: "添加密码和设置 2FA" },
  { id: "sms", label: "短信取号", description: "使用自己的接码平台配置取号和收码" },
  { id: "sub2api_upload", label: "Sub2API 上传", description: "上传到自己的 Sub2API 目标" },
]);
export const MODULE_IDS = Object.freeze(MODULES.map(({ id }) => id));
export const POLICY_VALUES = Object.freeze(["off", "key", "public"]);

// 登录签发、操作续期和页面提示使用相同的会话时长。
export const SESSION_TTL_HOURS = Object.freeze({
  guest: 24,
  key: 7 * 24,
  admin: 3 * 24,
});

export function defaultSettings() {
  return {
    policies: Object.fromEntries(MODULE_IDS.map((id) => [id, "key"])),
    limits: { protocol: 20, network: 20, queue: 1000, keyQueue: 100, guestQueue: 5, guestConcurrency: 1 },
    integrations: {
      mail: {}, sms: { providerId: "", config: {} }, sub2api: null,
      proxyEnabled: false, proxyUrl: "",
    },
    fingerprint: {
      mode: "fixed",
      fixedProfile: "chrome146",
      disabledProfiles: [],
    },
    version: 1,
  };
}
export function moduleForMode(mode) {
  return mode === "refresh" ? "token_refresh"
    : ["totp_setup", "password_add"].includes(mode) ? "account_setup" : "authorization";
}
