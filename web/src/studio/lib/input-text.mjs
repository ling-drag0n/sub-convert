// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
const MAX_JSON_SCAN_ATTEMPTS = 4096;
function findJsonBoundary(input, offset) {
  const n = input[offset];
  if (n !== "{" && n !== "[") return -1;
  const o = [n === "{" ? "}" : "]"];
  let i = false,
    a = false;
  for (let s = offset + 1; s < input.length; s += 1) {
    const c = input[s];
    if (i) {
      a ? a = false : c === "\\" ? a = true : c === '"' && (i = false);
      continue;
    }
    if (c === '"') {
      i = true;
      continue;
    }
    if (c === "{") {
      o.push("}");
      continue;
    }
    if (c === "[") {
      o.push("]");
      continue;
    }
    if (!(c !== "}" && c !== "]")) {
      if (o.at(-1) !== c) return -1;
      if (o.pop(), !o.length) return s + 1;
    }
  }
  return -1;
}
function scanJsonDocuments(input) {
  const t = String(input || ""),
    n = [];
  let o = 0;
  for (let i = 0; i < t.length && o < MAX_JSON_SCAN_ATTEMPTS; i += 1) {
    if (t[i] !== "{" && t[i] !== "[") continue;
    o += 1;
    const a = findJsonBoundary(t, i);
    if (!(a < 0)) try {
      const s = JSON.parse(t.slice(i, a));
      if (!s || typeof s != "object") continue;
      n.push({
        value: s,
        start: i,
        end: a
      });
      i = a - 1;
    } catch {}
  }
  return n;
}
function maskJsonRanges(input, ranges = []) {
  const n = String(input || "");
  if (!ranges.length) return n;
  let o = "",
    i = 0;
  for (const a of ranges) {
    const s = Math.max(i, Number(a?.start) || 0),
      c = Math.min(n.length, Math.max(s, Number(a?.end) || s));
    o += n.slice(i, s);
    o += n.slice(s, c).replace(/[^\r\n]/g, " ");
    i = c;
  }
  return o + n.slice(i);
}
function lineNumberAtOffset(input, offset) {
  const n = String(input || ""),
    o = Math.max(0, Math.min(n.length, Number(offset) || 0));
  let i = 0;
  for (let a = 0; a < o; a += 1) n[a] === `
` && (i += 1);
  return i;
}
const DEFAULT_MESSAGE_LIMIT = 500;
const HIDDEN_VALUE = "[已隐藏]";
function escapeRegExp(e) {
  return String(e).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function expandSensitiveValues(e) {
  const t = new Set();
  (e || []).forEach(n => {
    if (typeof n != "string" || !n || (t.add(n), !/^https:\/\//i.test(n))) return;
    const o = new Set([n]);
    try {
      o.add(new URL(n).href);
    } catch {}
    [...o].forEach(i => {
      try {
        t.add(decodeURI(i));
      } catch {}
      try {
        t.add(decodeURIComponent(i));
      } catch {}
      try {
        t.add(decodeURIComponent(i.replace(/\+/g, "%20")));
      } catch {}
    });
  });
  return [...t].filter(Boolean).sort((n, o) => o.length - n.length);
}
function redactShortPassword(e, t) {
  if (!t || t.length > 2) return e;
  if (e === t) return HIDDEN_VALUE;
  const n = escapeRegExp(t);
  return [new RegExp(`((?:password|passwd|pwd|密码|口令)\\s*["']?\\s*[:：=]\\s*["']?\\s*)${n}(?=$|["'\\s,;，；.!！?？)}\\]])`, "giu"), new RegExp(`((?:密码|口令)\\s*)${n}(?=\\s*(?:错误|不正确|无效|被拒绝))`, "giu"), new RegExp(`(password\\s+)${n}(?=\\s+(?:is\\s+)?(?:wrong|invalid|incorrect|rejected))`, "giu")].reduce((i, a) => i.replace(a, (s, c) => `${c}${HIDDEN_VALUE}`), e);
}
function redactMessage(input, sensitiveValues = [], limit = DEFAULT_MESSAGE_LIMIT) {
  let o = String(input ?? "");
  expandSensitiveValues(sensitiveValues).forEach(a => {
    a.length >= 3 ? o = o.replace(new RegExp(escapeRegExp(a), "g"), HIDDEN_VALUE) : o = redactShortPassword(o, a);
  });
  return o.replace(/otpauth:\/\/[^\s"'<>]+/gi, HIDDEN_VALUE).replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/g, HIDDEN_VALUE).replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gi, HIDDEN_VALUE).replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${HIDDEN_VALUE}`).replace(/([^\s@]+@[^\s@]+)----[^\r\n]+/g, `${HIDDEN_VALUE}----${HIDDEN_VALUE}`).replace(/((?:password|passwd|pwd|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|key)|api[_-]?key|mfa[_-]?(?:secret|code)|otp[_-]?(?:secret|code)|verification[_-]?code|2fa)\s*["']?\s*[:=]\s*["']?)([^"'\s,;}\]]{3,})/gi, `$1${HIDDEN_VALUE}`).replace(/((?:验证码|一次性码|OTP|2FA)[^\d]{0,12})\d{6,10}\b/gi, `$1${HIDDEN_VALUE}`).slice(0, Math.min(6e3, Math.max(1, Number(limit) || DEFAULT_MESSAGE_LIMIT)));
}
function errorMessage(error, fallback, sensitiveValues = []) {
  const o = error instanceof Error ? error.message : error;
  return redactMessage(o, sensitiveValues).trim() || fallback;
}
export { errorMessage, lineNumberAtOffset, maskJsonRanges, redactMessage, scanJsonDocuments };
