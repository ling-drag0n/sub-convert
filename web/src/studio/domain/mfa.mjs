// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { redactMessage } from "../lib/input-text.mjs";
import { parseMfaEntry } from "./totp.mjs";
const MFA_RETRY_BASE_MS = 2e3;
const MFA_RETRY_MAX_MS = 3e4;
const MFA_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MFA_UID_PATTERN = /^[A-Za-z0-9:._-]{1,180}$/;
function trimMfaText(value, limit = 240) {
  return String(value ?? "").trim().slice(0, limit);
}
function createMfaUid(prefix = "mfa") {
  return globalThis.crypto?.randomUUID ? `${prefix}:${globalThis.crypto.randomUUID()}` : `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
}
function normalizeMfaUid(value) {
  const t = trimMfaText(value, 180);
  return MFA_UID_PATTERN.test(t) ? t : "";
}
function onlineMfaUid(email, index, suffix = "") {
  const o = trimMfaText(email, 120).replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `online:${index}:${o}${suffix ? `:${suffix}` : ""}`;
}
function mfaObject(value) {
  return value && typeof value == "object" && !Array.isArray(value) ? value : {};
}
function firstMfaField(input, fields) {
  for (const n of fields) {
    const o = input?.[n];
    if (o != null && o !== "") return o;
  }
}
function normalizeMfaEmail(value) {
  const t = trimMfaText(value, 320).toLowerCase();
  return MFA_EMAIL_PATTERN.test(t) ? t : undefined;
}
function parseMfaEmails(input) {
  const t = [],
    n = [],
    o = new Set();
  String(input ?? "").replace(/^\uFEFF/, "").split(/[\n\r,，;；\s]+/u).map(i => i.trim()).filter(Boolean).forEach(i => {
    const a = normalizeMfaEmail(i);
    if (!a) {
      n.push(i);
      return;
    }
    o.has(a) || (o.add(a), t.push(a));
  });
  return {
    emails: t,
    invalid: n
  };
}
function unwrapMfaResults(payload) {
  if (Array.isArray(payload)) return payload;
  const t = mfaObject(payload);
  for (const o of ["results", "items", "accounts", "codes", "records", "data"]) {
    const i = t[o];
    if (Array.isArray(i)) return i;
    if (i && typeof i == "object") return unwrapMfaResults(i);
  }
  const n = Object.entries(t).filter(([o, i]) => normalizeMfaEmail(o) && i && typeof i == "object");
  return n.length ? n.map(([o, i]) => ({
    email: o,
    ...i
  })) : Object.keys(t).length ? [t] : [];
}
function mfaRemainingSeconds(entry, now) {
  const n = Number(firstMfaField(entry, ["remainingSeconds", "remaining_seconds", "remaining", "expiresIn", "expires_in", "ttl", "valid_for"]));
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const o = firstMfaField(entry, ["expiresAt", "expires_at", "expireAt", "expire_at"]);
  if (o !== undefined) {
    const i = Number(o),
      a = Number.isFinite(i) ? i < 1e10 ? i * 1e3 : i : Date.parse(String(o));
    if (Number.isFinite(a)) return Math.max(0, Math.ceil((a - now) / 1e3));
  }
}
function normalizeMfaResults(payload, emails = [], now = Date.now()) {
  const o = emails.map(normalizeMfaEmail).filter(Boolean),
    a = unwrapMfaResults(payload).flatMap(c => {
      const u = mfaObject(c);
      return !Array.isArray(u.codes) || !u.codes.length ? [u] : u.codes.map(d => ({
        email: u.email,
        period: u.period,
        remaining: u.remaining,
        ...mfaObject(d)
      }));
    }).map((c, u) => {
      const d = mfaObject(c),
        f = normalizeMfaEmail(firstMfaField(d, ["email", "mail", "account", "username"])) || o[u] || "",
        rawCode = String(firstMfaField(d, ["code", "otp", "token", "totp", "currentCode", "current_code"]) ?? "").replace(/[\s-]+/g, ""),
        p = /^\d{6,10}$/.test(rawCode) ? rawCode : "",
        g = Number(firstMfaField(d, ["period", "interval", "step"])),
        h = Number.isFinite(g) && g >= 5 ? Math.trunc(g) : 30,
        b = mfaRemainingSeconds(d, now) ?? h,
        m = redactMessage(trimMfaText(firstMfaField(d, ["error", "message", "reason"]), 500), [f, p]);
      return {
        uid: normalizeMfaUid(d.uid || d.id) || onlineMfaUid(f, u),
        email: f,
        platform: trimMfaText(firstMfaField(d, ["platform", "provider", "service", "issuer", "site"]) || "在线 2FA"),
        note: redactMessage(trimMfaText(firstMfaField(d, ["note", "remark", "comment", "description"]), 500), [p]),
        code: p,
        period: h,
        remainingSeconds: Math.max(0, b),
        progress: Math.max(0, Math.min(1, b / h)),
        found: d.found !== false && !!p && !m,
        error: m,
        fetchedAt: now
      };
    }),
    s = new Set(a.map(c => c.email).filter(Boolean));
  o.forEach((c, u) => {
    s.has(c) || a.push({
      uid: onlineMfaUid(c, u, "missing"),
      email: c,
      platform: "在线 2FA",
      note: "",
      code: "",
      period: 30,
      remainingSeconds: 0,
      progress: 0,
      found: false,
      error: "未查询到验证码",
      fetchedAt: now
    });
  });
  return a;
}
function mfaCountdown(entry, now = Date.now()) {
  const n = Number(entry?.fetchedAt),
    o = Number(entry?.remainingSeconds),
    i = Number(entry?.period) || 30,
    a = Number.isFinite(n) ? Math.max(0, Math.floor((now - n) / 1e3)) : 0,
    s = Math.max(0, (Number.isFinite(o) ? o : 0) - a);
  return {
    remainingSeconds: s,
    progress: Math.max(0, Math.min(1, s / i)),
    expired: s <= 0
  };
}
function nextMfaRefreshAt(entries, now = Date.now()) {
  const n = (entries || []).filter(o => o?.found && o?.code).map(o => {
    const i = Number(o.fetchedAt),
      a = Number(o.remainingSeconds);
    if (!(!Number.isFinite(i) || !Number.isFinite(a))) return i + Math.max(0, a) * 1e3;
  }).filter(Number.isFinite);
  return n.length ? Math.max(now, Math.min(...n)) : 0;
}
function mfaRetryDelay(attempt) {
  const t = Math.max(1, Math.trunc(Number(attempt) || 1)),
    n = Math.min(20, t - 1);
  return Math.min(MFA_RETRY_MAX_MS, MFA_RETRY_BASE_MS * 2 ** n);
}
function normalizeLocalMfaAccount(input, index = 0, options = {}) {
  const o = typeof input == "string" ? {
      secret: input
    } : mfaObject(input),
    i = trimMfaText(firstMfaField(o, ["otpauth", "uri", "secret", "key", "mfaSecret", "mfa_secret"]), 4096);
  if (!i) throw new Error("缺少 Base32 密钥或 otpauth URI");
  const a = parseMfaEntry(i, index + 1),
    s = trimMfaText(firstMfaField(o, ["email", "account", "label", "username"]) || a.label, 320),
    c = trimMfaText(firstMfaField(o, ["platform", "issuer", "provider", "service"]) || a.issuer, 120);
  return {
    uid: normalizeMfaUid(options.uid) || createMfaUid("local-mfa"),
    platform: c,
    email: s,
    note: redactMessage(trimMfaText(firstMfaField(o, ["note", "remark", "comment", "description"]), 500), [a.secret]),
    secret: a.secret,
    algorithm: trimMfaText(o.algorithm, 32) || a.algorithm || "SHA1",
    digits: Number(o.digits) || Number(a.digits) || 6,
    period: Number(o.period) || Number(a.period) || 30,
    createdAt: trimMfaText(o.createdAt || o.created_at, 64) || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}
function unwrapMfaAccounts(input) {
  if (Array.isArray(input)) return input;
  if (typeof input == "string") return [input];
  const t = mfaObject(input);
  for (const n of ["accounts", "entries", "items", "data", "records"]) if (Array.isArray(t[n])) return t[n];
  return Object.keys(t).length ? [t] : [];
}
function parseMfaAccounts(input) {
  let t;
  try {
    t = typeof input == "string" ? JSON.parse(input.replace(/^\uFEFF/, "")) : input;
  } catch {
    throw new Error("MFA JSON 格式错误");
  }
  const n = [],
    o = [];
  unwrapMfaAccounts(t).forEach((i, a) => {
    try {
      n.push(normalizeLocalMfaAccount(i, a));
    } catch (s) {
      o.push({
        index: a,
        reason: s instanceof Error ? s.message : "MFA 账户解析失败"
      });
    }
  });
  return {
    accounts: n,
    issues: o
  };
}
function exportMfaAccounts(accounts) {
  return JSON.stringify({
    schema: "session-studio.mfa-accounts.v1",
    exportedAt: new Date().toISOString(),
    accounts: (accounts || []).map(t => ({
      platform: t.platform || "",
      email: t.email || "",
      note: t.note || "",
      secret: t.secret,
      algorithm: t.algorithm || "SHA1",
      digits: Number(t.digits) || 6,
      period: Number(t.period) || 30
    }))
  }, null, 2);
}
function normalizeMfaFavorite(input) {
  const t = typeof input == "string" ? {
      email: input
    } : mfaObject(input),
    n = normalizeMfaEmail(t.email);
  if (n) return {
    email: n,
    platform: trimMfaText(t.platform || t.provider || t.issuer, 120),
    note: redactMessage(trimMfaText(t.note || t.remark, 500))
  };
}
function mergeMfaFavorites(existing, incoming) {
  const n = new Map();
  [...(existing || []), ...(incoming || [])].forEach(o => {
    const i = normalizeMfaFavorite(o);
    i && n.set(i.email, {
      ...n.get(i.email),
      ...i
    });
  });
  return [...n.values()];
}
export { exportMfaAccounts, mergeMfaFavorites, mfaCountdown, mfaRetryDelay, nextMfaRefreshAt, normalizeLocalMfaAccount, normalizeMfaEmail, normalizeMfaResults, parseMfaAccounts, parseMfaEmails };
