// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { FORMAT_LABELS, SESSION_FORMATS, canConvertCredential, convertSessionAccounts, normalizeCredentialRecord } from "./credentials.mjs";
const NATIVE_OAUTH_FORMAT = "native";
const RELOGIN_FORMATS = [{
  value: NATIVE_OAUTH_FORMAT,
  label: "原始 OAuth JSON",
  suffix: "codex.relogin"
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
  return format === NATIVE_OAUTH_FORMAT ? "codex.relogin" : RELOGIN_FORMATS.find(t => t.value === format)?.value || format;
}
function isReloginFormat(format) {
  return KNOWN_RELOGIN_FORMATS.has(format);
}
function canExportReloginResult(result, format) {
  if (!result?.credential || format === NATIVE_OAUTH_FORMAT) return !!result?.credential;
  const n = reloginCredentialRecord(result);
  return !!(n && canConvertCredential(n, format));
}
function exportReloginResult(result, format = NATIVE_OAUTH_FORMAT, now = new Date()) {
  if (!result?.credential || typeof result.credential != "object") throw new Error("重登结果缺少 OAuth 凭据");
  if (format === NATIVE_OAUTH_FORMAT) return result.credential;
  if (!isReloginFormat(format)) throw new Error(`未知重登输出格式：${format}`);
  const o = reloginCredentialRecord(result);
  if (!o) throw new Error("重登结果无法转换为账号记录");
  return convertSessionAccounts([o], format, now);
}
function exportReloginResults(results, format = NATIVE_OAUTH_FORMAT, now = new Date()) {
  if (!Array.isArray(results) || results.length === 0) throw new Error("没有可导出的重登结果");
  if (!isReloginFormat(format)) throw new Error(`未知重登输出格式：${format}`);
  if (format === NATIVE_OAUTH_FORMAT) {
    const i = results.map(a => {
      if (!a?.credential || typeof a.credential != "object") throw new Error("重登结果缺少 OAuth 凭据");
      return a.credential;
    });
    return i.length === 1 ? i[0] : i;
  }
  const o = results.map(i => {
    const a = reloginCredentialRecord(i);
    if (!a) throw new Error("重登结果无法转换为账号记录");
    return a;
  });
  return convertSessionAccounts(o, format, now);
}
function reloginFormatLabel(format) {
  return format === NATIVE_OAUTH_FORMAT ? "原始 OAuth JSON" : FORMAT_LABELS[format] || format;
}
function reloginResultFilename(result, format = NATIVE_OAUTH_FORMAT, index) {
  const o = reloginFormatSuffix(format),
    i = String((Number.isFinite(index) ? index : 0) + 1).padStart(2, "0");
  return `${sanitizeReloginFilename(reloginResultEmail(result)) || `relogin_${i}`}.${o}.json`;
}
function reloginBundleFilename(format = NATIVE_OAUTH_FORMAT) {
  return `relogin-results.${reloginFormatSuffix(format)}.json`;
}
export { NATIVE_OAUTH_FORMAT, RELOGIN_FORMATS, canExportReloginResult, exportReloginResult, exportReloginResults, reloginBundleFilename, reloginFormatLabel, reloginResultFilename };
