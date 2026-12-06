import crypto from "node:crypto";
import {
  envNumber,
  errorFrom,
  jsonObject,
  text,
} from "./errors.mjs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_RE = /^\d{6,10}$/;
const TOTP_ALGORITHMS = new Set([
  "SHA1",
  "SHA224",
  "SHA256",
  "SHA384",
  "SHA512",
  "SHA3-224",
  "SHA3-256",
  "SHA3-384",
  "SHA3-512",
]);

function normalizeEmail(value) {
  const email = text(value).toLowerCase();
  return EMAIL_RE.test(email) ? email : "";
}

function normalizeAlgorithm(value) {
  return String(value || "SHA1")
    .trim()
    .toUpperCase()
    .replace(/^SHA-(1|224|256|384|512)$/, "SHA$1")
    .replace(/^SHA3-?(224|256|384|512)$/, "SHA3-$1");
}

function normalizeSecret(value) {
  if (typeof value === "string") return { secret: value };
  const input = jsonObject(value);
  return {
    secret: text(
      input.totpSecret ||
        input.totp_secret ||
        input.mfaSecret ||
        input.mfa_secret ||
        input.secret ||
        input.otpauth ||
        input.otpauthUri ||
        input.uri,
    ),
    algorithm: text(input.algorithm).toUpperCase(),
    digits: Number(input.digits),
    period: Number(input.period),
  };
}

function parseTotpOptions(secretValue) {
  const normalized = normalizeSecret(secretValue);
  let secret = normalized.secret;
  let algorithm = normalizeAlgorithm(normalized.algorithm);
  let digits = Number.isFinite(normalized.digits) ? Math.trunc(normalized.digits) : 6;
  let period = Number.isFinite(normalized.period) ? Math.trunc(normalized.period) : 30;
  if (secret.toLowerCase().startsWith("otpauth://")) {
    let uri;
    try {
      uri = new URL(secret);
    } catch {
      throw errorFrom("otpauth URI 无效", {
        status: 400,
        code: "invalid_mfa_secret",
      });
    }
    if (uri.protocol.toLowerCase() !== "otpauth:" || uri.hostname.toLowerCase() !== "totp") {
      throw errorFrom("otpauth URI 不是 TOTP 类型", {
        status: 400,
        code: "invalid_mfa_secret",
      });
    }
    secret = text(uri.searchParams.get("secret"));
    algorithm = normalizeAlgorithm(uri.searchParams.get("algorithm") || algorithm);
    digits = Number(uri.searchParams.get("digits")) || digits;
    period = Number(uri.searchParams.get("period")) || period;
  }
  const compactSecret = secret.replace(/\s+/g, "");
  if (!compactSecret || !/^[A-Z2-7]+=*$/i.test(compactSecret)) {
    throw errorFrom("MFA 密钥不是有效的 Base32 或 otpauth URI", {
      status: 400,
      code: "invalid_mfa_secret",
    });
  }
  if (!TOTP_ALGORITHMS.has(algorithm) || !crypto.getHashes().includes(algorithm.toLowerCase())) {
    throw errorFrom(`不支持的 TOTP 算法：${algorithm}`, {
      status: 400,
      code: "unsupported_totp_algorithm",
    });
  }
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) digits = 6;
  if (!Number.isInteger(period) || period < 5 || period > 300) period = 30;
  return {
    secret: compactSecret.toUpperCase().replace(/=+$/g, ""),
    algorithm,
    digits,
    period,
  };
}

function decodeBase32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = value.replace(/=+$/g, "").toUpperCase();
  let bits = 0;
  let bitCount = 0;
  const output = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error("invalid base32");
    bits = (bits << 5) | index;
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      output.push((bits >> bitCount) & 0xff);
    }
  }
  return Buffer.from(output);
}

function generateTotp(secretValue, timestamp) {
  const { secret, algorithm, digits, period } = parseTotpOptions(secretValue);
  const counter = Math.floor(timestamp / 1000 / period);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac(
    algorithm.toLowerCase(),
    decodeBase32(secret),
  ).update(buffer).digest();
  const offset = digest.at(-1) & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const code = String(binary % 10 ** digits).padStart(digits, "0");
  const elapsed = Math.floor(timestamp / 1000) % period;
  return {
    code,
    period,
    remaining_seconds: period - elapsed || period,
  };
}

function mfaEntries(payload) {
  const entries = [];
  const containerKeys = ["results", "items", "codes", "accounts", "records", "data"];
  function visit(value, inheritedEmail = "", depth = 0) {
    if (depth > 6 || value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inheritedEmail, depth + 1);
      return;
    }
    const root = jsonObject(value);
    const childKey = containerKeys.find((key) => key in root);
    if (childKey) {
      const child = root[childKey];
      if (Array.isArray(child) || (child && typeof child === "object")) {
        visit(child, inheritedEmail, depth + 1);
        return;
      }
    }
    const emailKeys = Object.entries(root).filter(([key, item]) =>
      normalizeEmail(key) && item && typeof item === "object",
    );
    if (emailKeys.length) {
      for (const [email, item] of emailKeys) visit({ ...jsonObject(item), email }, "", depth + 1);
      return;
    }
    const hasEntryFields = [
      "email", "mail", "account", "username", "code", "otp", "token",
      "totp", "current_code", "currentCode", "found", "error",
    ].some((key) => key in root);
    if (hasEntryFields || inheritedEmail) {
      entries.push(inheritedEmail ? { ...root, email: inheritedEmail } : root);
      return;
    }
    for (const key of ["data", "results", "items", "codes", "accounts", "records"]) {
      if (root[key] && typeof root[key] === "object") visit(root[key], inheritedEmail, depth + 1);
    }
  }
  visit(payload);
  return entries.length ? entries : (Array.isArray(payload) ? payload : []);
}

function normalizeMfaEntry(value, fallbackEmail, source, fetchedAt) {
  const input = jsonObject(value);
  const email = normalizeEmail(
    input.email || input.mail || input.account || input.username || fallbackEmail,
  );
  const rawCode = text(
    input.code || input.otp || input.token || input.totp ||
      input.current_code || input.currentCode,
  );
  const compactCode = rawCode.replace(/[\s-]+/g, "");
  const code = CODE_RE.test(compactCode) ? compactCode : "";
  const periodValue = Number(input.period || input.interval || input.step);
  const period = Number.isFinite(periodValue) && periodValue >= 5 && periodValue <= 300
    ? Math.trunc(periodValue)
    : 30;
  const remaining = Number(
    input.remaining_seconds ??
      input.remainingSeconds ??
      input.remaining ??
      input.ttl ??
      input.valid_for,
  );
  const normalized = {
    email,
    code,
    period,
    remaining_seconds: Number.isFinite(remaining) ? Math.max(0, Math.ceil(remaining)) : period,
    found: input.found !== false && CODE_RE.test(code),
    source,
    fetched_at: fetchedAt,
  };
  const error = text(input.error || input.message || input.reason);
  if (error) {
    normalized.error = error;
    normalized.found = false;
  }
  return normalized;
}

export function createMfaService({
  env,
  postJson,
  endpointWithSuffix,
  loadMfaSecret,
  now,
}) {
  async function lookup(body, { signal, principal } = {}) {
    const input = jsonObject(body);
    const requested = [
      ...(Array.isArray(input.emails) ? input.emails : []),
      ...(input.email ? [input.email] : []),
    ].map(normalizeEmail).filter(Boolean);
    const emails = [...new Set(requested)];
    if (emails.length > 500) throw errorFrom("一次最多查询 500 个邮箱", { status: 400, code: "too_many_emails" });
    if (!emails.length) {
      throw errorFrom("请输入有效邮箱", {
        status: 400,
        code: "invalid_email",
      });
    }

    const fetchedAt = now();
    const local = new Map();
    for (const email of emails) {
      signal?.throwIfAborted();
      let secret;
      try {
        secret = await loadMfaSecret(email, principal);
      } catch (error) {
        if (error?.status === 503 || /^08/.test(error?.code || "")) throw error;
        secret = null;
      }
      if (!secret) continue;
      try {
        const totp = generateTotp(secret, fetchedAt);
        local.set(email, normalizeMfaEntry({
          email,
          code: totp.code,
          period: totp.period,
          remaining_seconds: totp.remaining_seconds,
          found: true,
        }, email, "local", fetchedAt));
      } catch (error) {
        local.set(email, normalizeMfaEntry({
          email,
          code: "",
          found: false,
          error: error.message,
        }, email, "local", fetchedAt));
      }
    }

    const unresolved = emails.filter((email) => !local.has(email));
    let upstream = [];
    const mfaEndpoint = text(env.STUDIO_MFA_UPSTREAM_URL);
    if (unresolved.length && mfaEndpoint) {
      const suffix = emails.length === 1 ? "lookup" : "codes";
      const payload = await postJson(endpointWithSuffix(mfaEndpoint, suffix), {
        body: emails.length === 1 ? { email: unresolved[0] } : { emails: unresolved },
        headers: { "X-Session-Studio-MFA": "1", Accept: "application/json" },
        timeoutMs: envNumber(env, "STUDIO_MFA_TIMEOUT_MS", 30_000),
        signal,
      });
      const raw = mfaEntries(payload);
      const upstreamByEmail = new Map();
      for (const [index, entry] of raw.entries()) {
        const normalized = normalizeMfaEntry(
          entry,
          unresolved.length === 1 && index === 0 ? unresolved[0] : "",
          "upstream",
          fetchedAt,
        );
        if (normalized.email && unresolved.includes(normalized.email)) {
          upstreamByEmail.set(normalized.email, normalized);
        }
      }
      upstream = unresolved.map((email) =>
        upstreamByEmail.get(email) ||
        normalizeMfaEntry({
          email,
          code: "",
          found: false,
          error: "未查询到验证码",
        }, email, "upstream", fetchedAt),
      );
    }

    const combined = emails.map((email) =>
      local.get(email) ||
      upstream.find((item) => item.email === email) ||
      normalizeMfaEntry({
        email,
        code: "",
        found: false,
        error: "未查询到验证码",
      }, email, "none", fetchedAt),
    );
    if (emails.length === 1) return combined[0];
    return { results: combined, fetched_at: fetchedAt };
  }

  return { lookup };
}

export {
  CODE_RE,
  TOTP_ALGORITHMS,
  generateTotp,
  mfaEntries,
  normalizeMfaEntry,
  parseTotpOptions,
};
