import { studioFetch } from "../../api/studio-client.mjs";

const LEGACY_MFA_KEYS = [
  "session-studio:mfa-accounts:v1",
  "session-studio:mfa-online-favorites:v1",
  "sub-convert.sms-provider-settings-v1",
  "sub-convert.mail-request-settings-v1",
  "sub-convert.sub2api-upload-settings-v1",
  "sub-convert.account-proxy-v1",
  "sub-convert.luban-api-key",
  "sub-convert.luban-service-id",
];

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function clearLegacyMfaStorage(storage = browserStorage()) {
  if (typeof storage?.removeItem !== "function") return false;
  // 两个键都尝试清理；某个键失败不阻止另一个键的清理。
  return LEGACY_MFA_KEYS.map((key) => {
    try {
      storage.removeItem(key);
      return typeof storage.getItem !== "function" || storage.getItem(key) === null;
    } catch {
      return false;
    }
  }).every(Boolean);
}

export function resetBrowserCache(fetchImpl = studioFetch) {
  try {
    Promise.resolve(fetchImpl("/privacy-reset", {
      method: "GET", credentials: "same-origin", cache: "no-store", keepalive: true,
    })).catch(() => {});
  } catch {}
}
