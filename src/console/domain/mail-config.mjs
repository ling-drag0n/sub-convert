import { httpError } from "./job-policy.mjs";
import { normalizeMailRetrievalConfig } from "../../../shared/mail-retrieval.mjs";

const FORBIDDEN_HEADERS = new Set([
  "connection", "content-length", "host", "keep-alive", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);

export function validMailUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(String(value || "").trim()).protocol);
  } catch {
    return false;
  }
}

export function normalizeMailRequestConfig(value) {
  const config = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const method = String(config.method || "GET").trim().toUpperCase();
  if (!["GET", "POST"].includes(method)) throw httpError(400, "邮件接码请求方式只支持 GET 或 POST");
  const sourceHeaders = config.headers == null ? {} : config.headers;
  if (!sourceHeaders || typeof sourceHeaders !== "object" || Array.isArray(sourceHeaders)) {
    throw httpError(400, "邮件接码请求头必须是 JSON 对象");
  }
  const entries = Object.entries(sourceHeaders);
  if (entries.length > 64) throw httpError(400, "邮件接码请求头最多配置 64 项");
  const headers = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) throw httpError(400, `无效的请求头名称：${rawName}`);
    if (FORBIDDEN_HEADERS.has(name)) throw httpError(400, `请求头 ${rawName} 由请求库自动管理，不能手动配置`);
    if (!["string", "number", "boolean"].includes(typeof rawValue)) {
      throw httpError(400, `请求头 ${rawName} 的值必须是文本或数字`);
    }
    const text = String(rawValue);
    if (/[\r\n]/.test(text)) throw httpError(400, `请求头 ${rawName} 不能包含换行符`);
    if (new TextEncoder().encode(text).byteLength > 8 * 1024) {
      throw httpError(400, `请求头 ${rawName} 的值过长`);
    }
    headers[name] = text;
  }
  const url = String(config.url || "").trim();
  if ((url || method === "POST") && !validMailUrl(url)) {
    throw httpError(400, "邮件接码模式必须配置有效的 HTTP 或 HTTPS 请求 URL");
  }
  if (url && (new URL(url).username || new URL(url).password)) {
    throw httpError(400, "邮件接码 URL 不接受内嵌账号密码，请使用请求头");
  }
  let retrieval;
  try {
    retrieval = normalizeMailRetrievalConfig(config);
  } catch (error) {
    throw httpError(400, error.message);
  }
  return { method, url: validMailUrl(url) ? url : null, headers, ...retrieval };
}
