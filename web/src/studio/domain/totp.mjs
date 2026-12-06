// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { OtpAuthUri, OtpSecret, Totp } from "../../vendor/otpauth.mjs";
const BASE32_SECRET_PATTERN = /^[A-Z2-7]+=*$/;
const TOTP_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOTP_ALGORITHMS = new Set(["SHA1", "SHA224", "SHA256", "SHA384", "SHA512", "SHA3-224", "SHA3-256", "SHA3-384", "SHA3-512"]);
function normalizeBase32Secret(input) {
  if (typeof input != "string") return;
  const t = input.trim().replace(/^secret\s*[=:]\s*/i, "").replace(/[\s-]+/g, "").toUpperCase();
  if (!(t.length < 16 || t.length > 256 || !BASE32_SECRET_PATTERN.test(t))) try {
    const n = OtpSecret.fromBase32(t);
    return n.buffer.byteLength ? n.base32 : undefined;
  } catch {
    return;
  }
}
function normalizeTotpAlgorithm(value) {
  const t = String(value || "SHA1").trim().toUpperCase().replace(/^SHA-(1|224|256|384|512)$/, "SHA$1").replace(/^SHA3-?(224|256|384|512)$/, "SHA3-$1");
  return TOTP_ALGORITHMS.has(t) ? t : "SHA1";
}
function normalizeTotpDigits(value) {
  const t = Number(value);
  return Number.isInteger(t) && t >= 6 && t <= 10 ? t : 6;
}
function normalizeTotpPeriod(value) {
  const t = Number(value);
  return Number.isInteger(t) && t >= 5 && t <= 300 ? t : 30;
}
function splitTotpFields(input) {
  const t = input.split(/\|+|\t+|,{1,}|;{1,}|:{1,}|-{3,}/).map(n => n.trim()).filter(Boolean);
  return t.length <= 1 ? [input.trim()] : t;
}
function totpEntryLabel(e, t, n) {
  const o = e.find((a, s) => s !== t && TOTP_EMAIL_PATTERN.test(a));
  return o || e.find((a, s) => s === t || a.length > 100 ? false : !normalizeBase32Secret(a)) || n;
}
function parseOtpAuthUri(input, lineNumber) {
  let n;
  try {
    n = OtpAuthUri.parse(input);
  } catch (o) {
    throw new Error(o instanceof Error ? o.message : "otpauth URI 解析失败");
  }
  if (!(n instanceof Totp)) throw new Error("当前条目不是 TOTP 类型");
  return {
    uid: `totp:${lineNumber}:otpauth`,
    lineNumber: lineNumber,
    sourceType: "otpauth",
    label: n.label || `2FA ${String(lineNumber).padStart(2, "0")}`,
    issuer: n.issuer || "",
    secret: n.secret.base32,
    algorithm: normalizeTotpAlgorithm(n.algorithm),
    digits: normalizeTotpDigits(n.digits),
    period: normalizeTotpPeriod(n.period)
  };
}
function parseMfaEntry(input, lineNumber = 1) {
  const n = String(input || "").trim();
  if (!n) return;
  if (/^otpauth:\/\//i.test(n)) return parseOtpAuthUri(n, lineNumber);
  const o = normalizeBase32Secret(n);
  if (o) return {
    uid: `totp:${lineNumber}:secret`,
    lineNumber: lineNumber,
    sourceType: "secret",
    label: `2FA ${String(lineNumber).padStart(2, "0")}`,
    issuer: "",
    secret: o,
    algorithm: "SHA1",
    digits: 6,
    period: 30
  };
  const i = splitTotpFields(n),
    a = i.map((u, d) => ({
      index: d,
      secret: normalizeBase32Secret(u)
    })).filter(u => !!u.secret);
  if (!a.length) throw new Error("未识别到 Base32 2FA 密钥");
  const s = a.find(u => u.index === 2) || a[0],
    c = totpEntryLabel(i, s.index, `2FA ${String(lineNumber).padStart(2, "0")}`);
  return {
    uid: `totp:${lineNumber}:account-line`,
    lineNumber: lineNumber,
    sourceType: "account-line",
    label: c,
    issuer: "",
    secret: s.secret,
    algorithm: "SHA1",
    digits: 6,
    period: 30
  };
}
function parseMfaText(input) {
  const t = [],
    n = [];
  String(input || "").replace(/^\uFEFF/, "").split(/\r?\n/).forEach((i, a) => {
    const s = a + 1;
    if (i.trim()) try {
      const c = parseMfaEntry(i, s);
      c && t.push(c);
    } catch (c) {
      n.push({
        lineNumber: s,
        reason: c instanceof Error ? c.message : "2FA 条目解析失败"
      });
    }
  });
  return {
    entries: t,
    issues: n
  };
}
function createTotpInstance(entry) {
  return new Totp({
    issuer: entry.issuer || "",
    label: entry.label || "2FA",
    algorithm: normalizeTotpAlgorithm(entry.algorithm),
    digits: normalizeTotpDigits(entry.digits),
    period: normalizeTotpPeriod(entry.period),
    secret: OtpSecret.fromBase32(entry.secret)
  });
}
function generateTotpCode(entry, timestamp = Date.now()) {
  return createTotpInstance(entry).generate({
    timestamp: timestamp
  });
}
function formatTotpCode(code) {
  const t = String(code || "");
  return t.length === 6 ? `${t.slice(0, 3)} ${t.slice(3)}` : t.length === 8 ? `${t.slice(0, 4)} ${t.slice(4)}` : t.replace(/(.{3})/g, "$1 ").trim();
}
function maskTotpSecret(value) {
  return String(value || "") ? "****************" : "";
}
export { createTotpInstance, formatTotpCode, generateTotpCode, maskTotpSecret, parseMfaEntry, parseMfaText };
