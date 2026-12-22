const REDACTED = "<redacted>";

// 这些键只描述认证凭据或一次性验证材料，刻意不包含裸的 code，避免误伤
// error_code、状态码和普通诊断信息。
const SENSITIVE_KEY_PATTERN = [
  "pass(?:word|wd|code)",
  "access[_-]?token",
  "refresh[_-]?token",
  "id[_-]?token",
  "token",
  "authorization",
  "proxy[_-]?authorization",
  "api[_-]?key",
  "apikey",
  "client[_-]?secret",
  "private[_-]?key",
  "secret",
  "csrf",
  "nonce",
  "code[_-]?challenge",
  "code[_-]?verifier",
  "mfa[_-]?(?:code|token|secret|key|password)",
  "otp(?:[_-]?(?:code|token|secret|key|password))?",
  "2fa[_-]?(?:code|token|secret|key|password)",
  "two[_-]?factor[_-]?(?:code|token|secret|key|password)",
  "totp[_-]?(?:code|token|secret|key|password|uri|url)",
  "verification[_-]?(?:code|token)",
  "one[_-]?time[_-]?(?:code|password)",
  "recovery[_-]?code",
  "mail[_-]?(?:api[_-]?)?(?:auth(?:[_-]?(?:token|key|secret|password))?|token|key|secret|password)",
  "email[_-]?api[_-]?(?:auth(?:[_-]?(?:token|key|secret|password))?|token|key|secret|password)",
  "inbox[_-]?(?:auth(?:[_-]?(?:token|key|secret|password))?|token|key|secret|password|url)",
  "mailbox[_-]?(?:auth(?:[_-]?(?:token|key|secret|password))?|token|key|secret|password|url)",
  "session[_-]?(?:token|secret)",
  "cookie",
].join("|");

const DOUBLE_QUOTED_FIELD_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])(["']?(?:${SENSITIVE_KEY_PATTERN})["']?\\s*[:=]\\s*)"(?:(?:\\\\.)|[^"\\\\])*"`,
  "gi",
);

const SINGLE_QUOTED_FIELD_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])(["']?(?:${SENSITIVE_KEY_PATTERN})["']?\\s*[:=]\\s*)'(?:(?:\\\\.)|[^'\\\\])*'`,
  "gi",
);

const UNQUOTED_FIELD_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])(["']?(?:${SENSITIVE_KEY_PATTERN})["']?\\s*[:=]\\s*)(?!["']|Bearer\\b|${escapeForRegExp(REDACTED)})([^\\s,}\\]&?#]+)`,
  "gi",
);

const AUTH_QUERY_PARAMETER_PATTERN =
  /([?&](?:access_token|refresh_token|id_token|token|code|state|csrf|nonce|otp|mfa[_-]?(?:code|token|secret|key)|2fa[_-]?(?:code|token|secret|key)|totp[_-]?(?:code|token|secret|key)|login_hint|auth_page|auth_session_logging_id|device_id|ext-oai-did|code_challenge|code_verifier|api_key|apikey|client_secret|password|secret|signature|sig|session_token|mail_api_token|mail_api_key|inbox_token)=)([^&#\s"'<>][^&#\s"'<>]*)/gi;

const JWT_PATTERN = /\b[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{1,}\.[A-Za-z0-9_-]{6,}\b/g;
const BEARER_PATTERN = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]+)/gi;
const SECRET_KEY_PATTERN = /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{7,}\b/g;
const OTPAUTH_PATTERN = /\botpauth:\/\/[^\s"'<>]+/gi;

function escapeForRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function knownSensitiveValues(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(
    values
      .filter((value) => typeof value === "string" && value.length > 0 && value !== REDACTED),
  )].sort((left, right) => right.length - left.length);
}

/**
 * Redact credentials and authentication material from diagnostic text.
 *
 * Non-string values are stringified to remain compatible with the existing
 * sanitizeLog helper, while the replacement itself is deterministic and
 * idempotent.
 */
export function redactSensitive(value, options = {}) {
  let text = String(value);
  const sensitiveValues = knownSensitiveValues(options?.sensitiveValues);

  text = text.replace(OTPAUTH_PATTERN, REDACTED);
  text = text.replace(BEARER_PATTERN, "$1 " + REDACTED);
  text = text.replace(DOUBLE_QUOTED_FIELD_PATTERN, (match, prefix) => `${prefix}"${REDACTED}"`);
  text = text.replace(SINGLE_QUOTED_FIELD_PATTERN, (match, prefix) => `${prefix}'${REDACTED}'`);
  text = text.replace(UNQUOTED_FIELD_PATTERN, (match, prefix) => `${prefix}${REDACTED}`);
  text = text.replace(AUTH_QUERY_PARAMETER_PATTERN, `$1${REDACTED}`);
  text = text.replace(JWT_PATTERN, REDACTED);
  text = text.replace(SECRET_KEY_PATTERN, REDACTED);

  for (const sensitiveValue of sensitiveValues) {
    text = text.replaceAll(sensitiveValue, REDACTED);
  }

  return text;
}
