import crypto from "node:crypto";
import { mailFieldAt, normalizeMailRetrievalConfig } from "../shared/mail-retrieval.mjs";
import { resolveMailRequestPreset } from "./mail-request-presets.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const OTP_PATTERN = /(?:^|\D)(\d{6})(?!\d)/g;
const CONTENT_KEY_PATTERN = /(?:body|content|text|html|message|subject|snippet|preview|payload|data|mail)/i;
const CODE_KEY_PATTERN = /(?:code|otp|verification|verify|验证码|校验码)/i;
const CODE_CONTEXT_PATTERN = /(?:openai|chatgpt|verification|verify|security\s*code|one[- ]time|\botp\b|验证码|校验码|一次性)/i;
const MESSAGE_ID_KEY_PATTERN = /^(?:id|uid|uuid|cursor|message_?id|mail_?id|email_?id)$/i;
const MESSAGE_TIME_KEY_PATTERN = /(?:created|received|delivered|sent|arrival|timestamp|date|time|updated)(?:_?at|_?on|_?time)?$/i;
const TEXT_TIME_PATTERN = /\b(20\d{2}[-\/.]\d{1,2}[-\/.]\d{1,2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?)\b/g;
const MAIL_DETAIL_LIMIT = 5;

export function validateMailApiUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function fetchMailboxOtpCandidates(url, options = {}) {
  if (!validateMailApiUrl(url)) throw new Error("收码接口必须是有效的 HTTP 或 HTTPS 地址");

  const fetchImpl = options.fetchImpl || fetch;
  const input = options.request && typeof options.request === "object" ? options.request : {};
  const preset = resolveMailRequestPreset(url, { ...input, method: String(input.method || "GET").toUpperCase() });
  const request = preset?.request || input;
  const targetUrl = preset?.url || url;
  const retrieval = normalizeMailRetrievalConfig(request);
  const method = String(request.method || "GET").toUpperCase();
  const requestBody = method === "POST" ? String(request.body || "") : "";
  const headers = new Headers({
    accept: "application/json, text/plain, text/html, */*",
    "user-agent": "Mozilla/5.0 ChatGPT-Onboarding-Console/1.0",
  });
  Object.entries(request.headers || {}).forEach(([name, value]) => headers.set(name, String(value)));
  headers.set("cache-control", "no-cache");
  headers.set("pragma", "no-cache");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    signal.throwIfAborted();
    const read = async (requestUrl, init, stage) => {
      signal.throwIfAborted();
      const response = await fetchImpl(requestUrl, {
        ...init, headers, signal, cache: "no-store",
      });
      if (!response.ok) throw Object.assign(new Error(`${stage}返回 HTTP ${response.status}`), { httpStatus: response.status });
      const raw = await readLimitedText(response, MAX_RESPONSE_BYTES);
      signal.throwIfAborted();
      return raw;
    };
    const raw = await read(targetUrl, {
      method,
      ...(method === "POST" && requestBody ? { body: requestBody } : {}),
      redirect: retrieval.detailUrl || preset ? "error" : "follow",
    }, "收码接口");
    const payload = parseMailboxJson(raw);
    const messages = findMailboxMessages(payload, retrieval.messagesPath);
    const hasDetailLinks = messages?.some((message) => messageDetailLink(message));
    if (!retrieval.detailUrl && !hasDetailLinks) {
      const candidates = extractMailboxOtpCandidates(retrieval.messagesPath ? JSON.stringify(messages) : raw);
      if (!candidates.length && messages?.some(isMailSummary)) {
        throw new Error("收件箱只返回邮件摘要，请配置正文地址模板或使用包含邮件正文的接口");
      }
      return candidates;
    }
    if (!messages) throw new Error("收件箱未返回邮件列表，请核对列表字段路径");
    return await fetchMessageCandidates(messages, {
      targetUrl, retrieval, read, subjectPattern: preset?.subjectPattern,
    });
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (error?.name === "AbortError") throw new Error("收码接口请求超时");
    const headerSecrets = Object.values(request.headers || {}).map(String).filter(Boolean);
    const headerMessage = headerSecrets.reduce((text, secret) => text.split(secret).join("<已隐藏请求头>"), String(error?.message || error));
    const message = (preset?.sensitiveValues || []).reduce((text, secret) => text.split(secret).join("[已隐藏]"), headerMessage);
    if (message !== String(error?.message || error)) {
      const sanitized = new Error(message);
      if (error?.name) sanitized.name = error.name;
      if (error?.code) sanitized.code = error.code;
      if (error?.httpStatus) sanitized.httpStatus = error.httpStatus;
      throw sanitized;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function parseMailboxJson(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function findMailboxMessages(payload, path) {
  if (path) {
    const messages = mailFieldAt(payload, path);
    if (!Array.isArray(messages)) throw new Error(`邮件列表字段 ${path} 不是数组`);
    return messages;
  }
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return null;
  for (const key of ["messages", "items", "results", "mails", "emails", "list", "rows"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  for (const key of ["data", "result", "payload"]) {
    const messages = findMailboxMessages(payload[key]);
    if (messages) return messages;
  }
  return null;
}

function messageDetailLink(message) {
  const link = message?.detail_url || message?.detailUrl || message?.url || message?.href
    || message?.links?.self || message?.detail;
  if (typeof link === "string") return link;
  return link?.href || link?.url || link?.link || "";
}

function isMailSummary(message) {
  return message && typeof message === "object"
    && (extractMessageMetadata(message).messageId || message.subject)
    && !["body", "body_html", "content", "text", "html", "code", "otp"].some((key) => Object.hasOwn(message, key));
}

async function fetchMessageCandidates(items, { targetUrl, retrieval, read, subjectPattern }) {
  const messages = items
    .filter((message) => message && typeof message === "object"
      && (!subjectPattern || !message.subject || subjectPattern.test(String(message.subject))))
    .map((message) => ({ message, receivedAt: extractMessageMetadata(message).receivedAt }))
    .sort((left, right) => (right.receivedAt || 0) - (left.receivedAt || 0)
      || (Number(right.message.cursor) || 0) - (Number(left.message.cursor) || 0));

  let missingDetailError;
  for (const { message: summary } of messages.slice(0, MAIL_DETAIL_LIMIT)) {
    const inline = extractMailboxOtpCandidates(JSON.stringify(summary));
    if (inline.length) return inline;
    const template = retrieval.detailUrl;
    const link = template ? template.replace(/\{([\w$.-]+)\}/g, (_match, field) => {
      const value = mailFieldAt(summary, field);
      if (value == null || value === "") throw new Error(`邮件摘要缺少正文地址所需的 ${field} 字段`);
      return encodeURIComponent(String(value));
    }) : messageDetailLink(summary);
    if (!link) {
      if (isMailSummary(summary)) missingDetailError = new Error("收件箱只返回邮件摘要，请配置正文地址模板");
      continue;
    }
    const detailUrl = new URL(link, targetUrl);
    if (detailUrl.origin !== new URL(targetUrl).origin) throw new Error("邮件正文地址必须与列表接口同源");
    let raw;
    try {
      raw = await read(detailUrl.href, { method: "GET", redirect: "error" }, "邮件正文接口");
    } catch (error) {
      // 单封邮件已删除不应挡住下一封；鉴权、限频和网络错误仍原样报告。
      if (![404, 410].includes(error.httpStatus)) throw error;
      missingDetailError = error;
      continue;
    }
    const detail = parseMailboxJson(raw);
    if (detail && ["pending", "loading", "processing", "unavailable"].includes(detail.body_status)) continue;
    const metadata = mergeMessageMetadata(extractMessageMetadata(summary),
      detail && typeof detail === "object" ? extractMessageMetadata(detail) : {});
    const candidates = extractMailboxOtpCandidates(JSON.stringify({
      ...(metadata.messageId ? { id: metadata.messageId } : {}),
      ...(metadata.receivedAt ? { received_at: new Date(metadata.receivedAt).toISOString() } : {}),
      data: detail ?? raw,
    }));
    if (candidates.length) return candidates;
  }
  if (missingDetailError) throw missingDetailError;
  return [];
}

export function filterMailboxOtpCandidatesByRequestTime(candidates, requestedAt) {
  const cutoff = Number(requestedAt);
  if (!Number.isFinite(cutoff) || cutoff <= 0) return candidates;
  return candidates.filter((candidate) => !candidate.receivedAt || candidate.receivedAt >= cutoff);
}

export function extractMailboxOtpCandidates(raw) {
  const input = String(raw || "");
  let sources;

  try {
    sources = [];
    collectTextSources(JSON.parse(input), "$", sources, new WeakSet(), {});
  } catch {
    sources = [{ path: "$raw", text: input, messageId: null, receivedAt: null }];
  }

  const candidates = new Map();
  sources.forEach((source, sourceIndex) => {
    for (const variant of textVariants(source.text)) {
      const normalized = normalizeText(variant);
      OTP_PATTERN.lastIndex = 0;
      let match;
      while ((match = OTP_PATTERN.exec(normalized))) {
        const code = match[1];
        const start = Math.max(0, match.index - 120);
        const end = Math.min(normalized.length, match.index + match[0].length + 120);
        const context = normalized.slice(start, end);
        let score = 0;
        if (CODE_CONTEXT_PATTERN.test(context)) score += 40;
        const fieldName = source.path.match(/\.([^.[\]]+)$/)?.[1] || source.path;
        if (CODE_KEY_PATTERN.test(fieldName)) score += 40;
        if (CONTENT_KEY_PATTERN.test(fieldName)) score += 12;
        if (normalized.trim() === code) score += 30;
        if (score <= 0) continue;
        if (normalized.length <= 500) score += 4;
        score -= Math.min(sourceIndex, 20) * 0.01;

        const nearbyTime = findNearestTimestamp(normalized, match.index);
        const receivedAt = source.receivedAt || nearbyTime?.timestamp || null;
        const messageIdentity = source.messageId
          ? `id:${source.messageId}|time:${receivedAt || "unknown"}`
          : receivedAt
            ? `time:${receivedAt}`
            : `context:${fingerprint(context)}`;
        const key = fingerprint(`${code}|${messageIdentity}`);
        const existing = candidates.get(key);
        if (!existing || score > existing.score) {
          candidates.set(key, { code, score, key, receivedAt, path: source.path });
        }
      }
    }
  });

  return [...candidates.values()]
    .sort((a, b) => {
      if (a.receivedAt && b.receivedAt && a.receivedAt !== b.receivedAt) return b.receivedAt - a.receivedAt;
      if (Boolean(a.receivedAt) !== Boolean(b.receivedAt)) return b.receivedAt ? 1 : -1;
      return b.score - a.score;
    })
    .map(({ code, score, key, receivedAt }) => ({ code, score, key, receivedAt }));
}

function collectTextSources(value, currentPath, output, seen, inheritedMetadata) {
  if (typeof value === "string") {
    output.push({ path: currentPath, text: value, ...inheritedMetadata });
    return;
  }
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100000 &&
    value <= 999999 &&
    (currentPath === "$" || CODE_KEY_PATTERN.test(currentPath))
  ) {
    output.push({ path: currentPath, text: String(value), ...inheritedMetadata });
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, index) => collectTextSources(item, `${currentPath}[${index}]`, output, seen, inheritedMetadata));
    return;
  }
  const metadata = mergeMessageMetadata(inheritedMetadata, extractMessageMetadata(value));
  Object.entries(value).forEach(([key, item]) => {
    // 邮件 ID、游标和时间是去重/时序信息，六位 ID 也不是验证码。
    if (MESSAGE_ID_KEY_PATTERN.test(key) || MESSAGE_TIME_KEY_PATTERN.test(key)) return;
    collectTextSources(item, `${currentPath}.${key}`, output, seen, metadata);
  });
}

function extractMessageMetadata(value) {
  let messageId = null;
  let receivedAt = null;
  let timePriority = Infinity;
  Object.entries(value).forEach(([key, item]) => {
    if (item == null || !["string", "number", "bigint"].includes(typeof item)) return;
    if (!messageId && MESSAGE_ID_KEY_PATTERN.test(key)) messageId = String(item).trim() || null;
    if (MESSAGE_TIME_KEY_PATTERN.test(key)) {
      const priority = /^(?:received|delivered|arrival)/i.test(key) ? 0
        : /^sent/i.test(key) ? 1 : /^created/i.test(key) ? 2 : /^updated/i.test(key) ? 4 : 3;
      const timestamp = parseTimestamp(item);
      if (timestamp && priority < timePriority) {
        receivedAt = timestamp;
        timePriority = priority;
      }
    }
  });
  return {
    ...(messageId ? { messageId } : {}),
    ...(receivedAt ? { receivedAt, receivedAtPriority: timePriority } : {}),
  };
}

function mergeMessageMetadata(parent, child) {
  const metadata = { ...parent, ...child };
  if (parent.receivedAt && (!child.receivedAt || parent.receivedAtPriority <= child.receivedAtPriority)) {
    metadata.receivedAt = parent.receivedAt;
    metadata.receivedAtPriority = parent.receivedAtPriority;
  }
  return metadata;
}

function findNearestTimestamp(text, targetIndex) {
  TEXT_TIME_PATTERN.lastIndex = 0;
  let nearest = null;
  let match;
  while ((match = TEXT_TIME_PATTERN.exec(text))) {
    const timestamp = parseTimestamp(match[1]);
    if (!timestamp) continue;
    const distance = Math.abs(match.index - targetIndex);
    if (!nearest || distance < nearest.distance) nearest = { timestamp, distance };
  }
  return nearest;
}

function parseTimestamp(value) {
  if (typeof value === "number" || typeof value === "bigint" || /^\d{10,13}$/.test(String(value).trim())) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    const timestamp = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    return isReasonableTimestamp(timestamp) ? timestamp : null;
  }
  const normalized = String(value || "").trim().replace(/^(\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2})\s+/, "$1T");
  const timestamp = Date.parse(normalized);
  return isReasonableTimestamp(timestamp) ? timestamp : null;
}

function isReasonableTimestamp(value) {
  return Number.isFinite(value) && value >= Date.UTC(2000, 0, 1) && value <= Date.UTC(2100, 0, 1);
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("base64url").slice(0, 24);
}

function textVariants(text) {
  const variants = [String(text)];
  const compact = String(text).replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length >= 24 && compact.length % 4 === 0) {
    try {
      const decoded = Buffer.from(compact, "base64").toString("utf8");
      const printable = [...decoded].filter((char) => /[\s\x20-\x7e\u4e00-\u9fff]/.test(char)).length;
      if (decoded && printable / decoded.length > 0.85) variants.push(decoded);
    } catch {
      // Ignore values that only resemble base64.
    }
  }
  return variants;
}

function normalizeText(text) {
  return decodeEntities(String(text))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/[\u00a0\u2000-\u200b\u2028\u2029\u3000]/g, " ");
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
    .replace(/&NewLine;|&#10;|&#x0a;/gi, "\n")
    .replace(/&Tab;|&#9;|&#x09;/gi, "\t")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

async function readLimitedText(response, limit) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > limit) throw new Error("收码接口响应超过 2 MB 限制");
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("收码接口响应超过 2 MB 限制");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
