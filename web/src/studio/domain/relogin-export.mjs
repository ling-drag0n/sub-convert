// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { FORMAT_LABELS, SESSION_FORMATS, canConvertCredential, convertSessionAccounts, normalizeCredentialRecord } from "./credentials.mjs";
const NATIVE_OAUTH_FORMAT = "native";
const NATIVE_WEB_FORMAT = "web_session";
const RELOGIN_FORMATS = [{
  value: NATIVE_OAUTH_FORMAT,
  label: "原始 OAuth JSON",
  suffix: "codex.relogin",
  authorizationMode: "oauth"
}, {
  value: NATIVE_WEB_FORMAT,
  label: "原始 Web Session JSON",
  suffix: "chatgpt-web-session.relogin",
  authorizationMode: "web"
}, ...SESSION_FORMATS.map(e => ({
  value: e.value,
  label: e.label,
  suffix: `${e.value}.relogin`
}))];
const KNOWN_RELOGIN_FORMATS = new Set(RELOGIN_FORMATS.map(e => e.value));
function reloginCredentialRecord(result) {
  if (result?.record && typeof result.record == "object") return result.record;
  if (!(!result?.credential || typeof result.credential != "object")) try {
    return normalizeCredentialRecord(result.credential, {
      sourceName: `relogin/${result.candidate?.email || "account"}`,
      sourcePath: "$"
    });
  } catch {
    return;
  }
}
function reloginResultEmail(result) {
  return [result?.candidate?.email, result?.credential?.email, result?.record?.email].find(n => typeof n == "string" && n.trim())?.trim() || "";
}
function sanitizeReloginFilename(value) {
  return String(value || "").trim().replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").replace(/[ .]+$/g, n => "_".repeat(n.length));
}
function reloginFormatSuffix(format) {
  return RELOGIN_FORMATS.find(t => t.value === format)?.suffix || format;
}
function isReloginFormat(format) {
  return KNOWN_RELOGIN_FORMATS.has(format);
}
function canExportReloginResult(result, format) {
  const authorizationMode = result?.resultAuthorizationMode ||
    result?.authorizationMode || result?.authorization_mode || "oauth";
  if (format === NATIVE_OAUTH_FORMAT) {
    return authorizationMode === "oauth" && !!result?.credential;
  }
  if (format === NATIVE_WEB_FORMAT) {
    return authorizationMode === "web" && !!(result?.webSession || result?.web_session);
  }
  if (authorizationMode !== "oauth" || !result?.credential) return false;
  const n = reloginCredentialRecord(result);
  return !!(n && canConvertCredential(n, format));
}
function exportReloginResult(result, format = NATIVE_OAUTH_FORMAT, now = new Date()) {
  const authorizationMode = result?.resultAuthorizationMode ||
    result?.authorizationMode || result?.authorization_mode || "oauth";
  if (format === NATIVE_WEB_FORMAT) {
    const webSession = result?.webSession || result?.web_session;
    if (authorizationMode !== "web" || !webSession || typeof webSession !== "object") {
      throw new Error("重登结果缺少完整 Web Session");
    }
    return webSession;
  }
  if (!result?.credential || typeof result.credential != "object") throw new Error("重登结果缺少 OAuth 凭据");
  if (format === NATIVE_OAUTH_FORMAT) {
    if (authorizationMode !== "oauth") throw new Error("Web Session 结果不能导出为 OAuth JSON");
    return result.credential;
  }
  if (!isReloginFormat(format)) throw new Error(`未知重登输出格式：${format}`);
  if (authorizationMode !== "oauth") throw new Error("Web Session 结果不支持 OAuth 格式转换");
  const o = reloginCredentialRecord(result);
  if (!o) throw new Error("重登结果无法转换为账号记录");
  return convertSessionAccounts([o], format, now);
}
function exportReloginResults(results, format = NATIVE_OAUTH_FORMAT, now = new Date()) {
  if (!Array.isArray(results) || results.length === 0) throw new Error("没有可导出的重登结果");
  if (!isReloginFormat(format)) throw new Error(`未知重登输出格式：${format}`);
  const modes = new Set(results.map(result =>
    result?.resultAuthorizationMode ||
    result?.authorizationMode ||
    result?.authorization_mode ||
    "oauth"
  ));
  if (modes.size !== 1) throw new Error("不能合并不同授权方式的重登结果");
  const authorizationMode = [...modes][0];
  if (format === NATIVE_WEB_FORMAT) {
    if (authorizationMode !== "web" || results.some(result => !(result?.webSession || result?.web_session))) {
      throw new Error("重登结果缺少完整 Web Session");
    }
    return results.length === 1
      ? (results[0].webSession || results[0].web_session)
      : results.map(result => result.webSession || result.web_session);
  }
  if (format === NATIVE_OAUTH_FORMAT) {
    if (authorizationMode !== "oauth") throw new Error("Web Session 结果不能导出为 OAuth JSON");
    const i = results.map(a => {
      if (!a?.credential || typeof a.credential != "object") throw new Error("重登结果缺少 OAuth 凭据");
      return a.credential;
    });
    return i.length === 1 ? i[0] : i;
  }
  if (authorizationMode !== "oauth") throw new Error("Web Session 结果不支持 OAuth 格式转换");
  const o = results.map(i => {
    const a = reloginCredentialRecord(i);
    if (!a) throw new Error("重登结果无法转换为账号记录");
    return a;
  });
  return convertSessionAccounts(o, format, now);
}
function reloginFormatLabel(format) {
  return RELOGIN_FORMATS.find(item => item.value === format)?.label || FORMAT_LABELS[format] || format;
}
function reloginResultFilename(result, format = NATIVE_OAUTH_FORMAT, index) {
  const authorizationMode = result?.resultAuthorizationMode ||
    result?.authorizationMode || result?.authorization_mode || "oauth";
  const suffix = format === NATIVE_OAUTH_FORMAT && authorizationMode === "web"
    ? reloginFormatSuffix(NATIVE_WEB_FORMAT)
    : reloginFormatSuffix(format);
  const o = suffix,
    i = String((Number.isFinite(index) ? index : 0) + 1).padStart(2, "0");
  return `${sanitizeReloginFilename(reloginResultEmail(result)) || `relogin_${i}`}.${o}.json`;
}
function reloginBundleFilename(format = NATIVE_OAUTH_FORMAT, authorizationMode = "oauth") {
  const suffix = format === NATIVE_OAUTH_FORMAT && authorizationMode === "web"
    ? reloginFormatSuffix(NATIVE_WEB_FORMAT)
    : reloginFormatSuffix(format);
  return `relogin-results.${suffix}.json`;
}
export { NATIVE_OAUTH_FORMAT, NATIVE_WEB_FORMAT, RELOGIN_FORMATS, canExportReloginResult, exportReloginResult, exportReloginResults, reloginBundleFilename, reloginFormatLabel, reloginResultFilename };
