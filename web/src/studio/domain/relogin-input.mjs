// 来源指纹见 ../../reference/provenance.json；此模块是独立维护的产品源码。
import { EMAIL_CODE as SIX_DIGIT_CODE_PATTERN, PHONE_CODE, PHONE_NUMBER as E164_PHONE_PATTERN, LOGIN_TOTP_SECRET } from "../../../../shared/auth-contract.mjs";
import { lineNumberAtOffset, maskJsonRanges, scanJsonDocuments } from "../lib/input-text.mjs";
import { firstLoginValue, isLoginObject, loginText, normalizeDiagnosticCode } from "../lib/login-values.mjs";
const RELOGIN_FILE_EXTENSION = /\.(?:json|jsonl|ndjson|txt|csv|tsv)$/i;
const RELOGIN_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEGACY_INBOX_HOST = "icloud-api.top";
const LEGACY_INBOX_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const INBOX_WHITESPACE_PATTERN = /[\x00-\x20\x7f]/;
const RELAXED_JSON_FIELD_PATTERN = /"(?<key>account_email|email_address|user_email|email|username|account_password|password|passwd|pwd|mfa_secret|totp_secret|totp\\_secret|otp_secret)"\s*:\s*(?<value>"(?:\\(?:["\\/bfnrt]|u[0-9a-f]{4})|[^"\\\u0000-\u001f])*")/giu;
const EMAIL_IN_TEXT_PATTERN = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+/giu;
const EMAIL_LINE_PATTERN = /^\s*(?:(?:account[\s_-]*e-?mail|e-?mail|mail|account|username|电子邮箱|邮箱|邮件|账号|账户)\s*[:：=＝]\s*)?["']?(?<email>[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+)["']?\s*[,，;；]?\s*$/iu;
const EMPTY_LABEL_TEXT_PATTERN = /^[\s,，;；{}[\]()]*$/u;
const RELOGIN_FIELD_ALIASES = Object.freeze({
  account_email: "email",
  email_address: "email",
  user_email: "email",
  email: "email",
  username: "email",
  account_password: "password",
  password: "password",
  passwd: "password",
  pwd: "password",
  mfa_secret: "mfaSecret",
  totp_secret: "mfaSecret",
  otp_secret: "mfaSecret"
});
const PASSWORD_MODE = "password";
const PASSWORD_MFA_MODE = "password_2fa";
const ONLINE_MFA_MODE = "password_mfa";
const EMAIL_OTP_MODE = "email_otp";
const PHONE_CHANNELS = Object.freeze(["sms", "whatsapp"]);
function phoneChallengeMessage(challenge) {
  const t = Number(challenge?.attempts_left),
    n = Number.isFinite(t) ? Math.max(1, Math.min(3, Math.floor(t))) : 1;
  if (challenge?.type === "phone_number" && challenge?.reason === "invalid_number") {
    const o = {
      already_used: "该手机号已被使用",
      phone_number_in_use: "该手机号已被使用",
      phone_recently_used: "该手机号已达到使用限制",
      voip_phone_disallowed: "该号码类型不受支持",
      virtual_or_voip: "该号码类型不受支持",
      non_mobile_type: "需要可接收验证码的移动手机号",
      unsupported_country: "该号码所属国家或地区不受支持",
      country_not_supported: "该号码所属国家或地区不受支持"
    };
    return `${Object.hasOwn(o, challenge?.error_code) ? o[challenge.error_code] : "手机号无效或被拒绝"}，请核对或更换手机号后重新提交（剩余 ${n} 次）。当前登录会话已保留。`;
  }
  return challenge?.type === "phone_otp" && challenge?.reason === "invalid_code" ? `验证码不正确，请输入新验证码（剩余 ${n} 次）` : "";
}
const LABELED_FIELD_PATTERN = /(?:^|[\s,;|，；]+)(?:(?<emailCode>(?:(?:e-?mail|mail)[\s_-]*(?:verification[\s_-]*code|otp[\s_-]*code|code)|(?:邮箱|邮件)[\s_-]*(?:验证码|校验码)))|(?<mfaCode>(?:(?:mfa|2fa|totp|authenticator)[\s_-]*(?:verification[\s_-]*code|otp[\s_-]*code|code)|(?:mfa|2fa|totp|验证器)[\s_-]*(?:验证码|校验码|动态码)))|(?<mfaSecret>(?:(?:mfa|2fa|totp|otp|authenticator)[\s_-]*(?:secret|seed|key)|(?:mfa|2fa|totp|otp|验证器)[\s_-]*(?:密钥|种子)))|(?<mfaValue>(?:mfa|2fa|totp|authenticator|验证器))|(?<inboxUrl>(?:(?:https[\s_-]*)?(?:public[\s_-]*)?(?:(?:e-?mail|mail)[\s_-]*)?inbox(?:[\s_-]*(?:url|link|address))?|(?:https[\s_-]*)?(?:公开[\s_-]*)?(?:(?:邮箱|邮件)[\s_-]*)?收件箱(?:[\s_-]*(?:url|链接|地址))?|(?:邮箱|邮件)[\s_-]*(?:url|链接|地址)))|(?<authMode>(?:auth[\s_-]*mode|login[\s_-]*mode|登录模式|认证模式))|(?<accountId>(?:account[\s_-]*id|workspace[\s_-]*id|账户[\s_-]*id|账号[\s_-]*id|工作区[\s_-]*id))|(?<password>(?:password|passwd|pass|pwd|密码|口令))|(?<genericCode>(?:verification[\s_-]*code|otp[\s_-]*code|验证码|校验码|动态码))|(?<email>(?:account[\s_-]*e-?mail|e-?mail|mail|account|username|电子邮箱|邮箱|邮件|账号|账户)))\s*[:：=＝]\s*/giu;
const RELOGIN_FIELD_LABELS = Object.freeze({
  email: "邮箱",
  password: "密码",
  mfaSecret: "2FA 密钥",
  mfaCode: "2FA 验证码",
  mfaValue: "MFA/2FA",
  emailCode: "邮箱验证码",
  inboxUrl: "邮箱收件箱链接",
  genericCode: "验证码",
  authMode: "登录模式",
  accountId: "账号 ID"
});
function parsePasswordValues(values, onError = () => {}) {
  const n = [];
  for (const o of values) {
    if (o == null) continue;
    if (typeof o != "string") {
      onError("JSON 中的密码字段必须是字符串");
      return {
        valid: false,
        password: ""
      };
    }
    const i = o.trim();
    i && (n.includes(i) || n.push(i));
  }
  return n.length > 1 ? (onError("同一账号包含冲突的密码字段"), {
    valid: false,
    password: ""
  }) : {
    valid: true,
    password: n[0] || ""
  };
}
function normalizeVerificationCode(value) {
  const t = loginText(value).replace(/[\s-]+/g, "");
  return SIX_DIGIT_CODE_PATTERN.test(t) ? t : "";
}
function normalizePhoneNumber(value) {
  const t = loginText(value).replace(/[\s()\-]+/g, "");
  return E164_PHONE_PATTERN.test(t) ? t : "";
}
function normalizePhoneVerificationCode(value) {
  const code = loginText(value).replace(/[\s-]+/g, "");
  return PHONE_CODE.test(code) ? code : "";
}
function normalizeReloginSecret(value) {
  const t = loginText(value);
  if (!t) return "";
  if (/^otpauth:\/\//i.test(t)) try {
    return (new URL(t).searchParams.get("secret") || "").replace(/[\s-]+/g, "").toUpperCase();
  } catch {
    return "";
  }
  return t.replace(/[\s-]+/g, "").toUpperCase();
}
function isReloginSecret(value) {
  return LOGIN_TOTP_SECRET.test(value.replace(/=+$/, ""));
}
function parseMfaMaterial(value) {
  const t = loginText(value);
  if (!t) return;
  const n = normalizeVerificationCode(t);
  if (n) return {
    mfaSecret: "",
    mfaCode: n
  };
  const o = normalizeReloginSecret(t);
  if (o && isReloginSecret(o)) return {
    mfaSecret: o,
    mfaCode: ""
  };
}
function loginUtf8Length(value) {
  return new TextEncoder().encode(String(value || "")).length;
}
function unquoteLoginField(value) {
  const t = String(value || "").trim();
  return t.length >= 2 && (t.startsWith('"') && t.endsWith('"') || t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
}
function parseModeLabel(value) {
  const t = loginText(value).toLowerCase().replace(/[\s_+\-/]+/g, "");
  return ["password2fa", "credentials", "totp", "密码2fa", "密码验证码"].includes(t) ? PASSWORD_MFA_MODE : ["passwordmfa", "mfa", "mfalookup", "mfaemail", "mfadirectory", "密码mfa", "mfa邮箱匹配", "邮箱匹配mfa"].includes(t) ? ONLINE_MFA_MODE : ["password", "passwordonly", "credentialsonly", "密码", "仅密码", "账号密码"].includes(t) ? PASSWORD_MODE : ["emailotp", "emailcode", "emailverificationcode", "mailotp", "mailcode", "邮箱验证码", "邮件验证码", "收件箱验证码"].includes(t) ? EMAIL_OTP_MODE : "";
}
function normalizeLoginMode(value) {
  const t = loginText(value).toLowerCase();
  return !t || t === "auto" ? "" : [PASSWORD_MODE, PASSWORD_MFA_MODE, ONLINE_MFA_MODE, EMAIL_OTP_MODE].includes(t) ? t : parseModeLabel(t);
}
function normalizeInboxUrl(value, email = "") {
  const n = loginText(value);
  if (!n || INBOX_WHITESPACE_PATTERN.test(n)) return "";
  try {
    const o = new URL(n);
    if (o.protocol !== "https:" || !o.hostname || o.username || o.password || o.hash) return "";
    const i = o.pathname.replace(/\/+$/, "") || "/",
      a = o.hostname.toLowerCase(),
      s = i.split("/").filter(Boolean);
    if (a === LEGACY_INBOX_HOST && s.length === 3 && s[0] === "s" && LEGACY_INBOX_TOKEN_PATTERN.test(s[1])) {
      let c = "";
      try {
        c = decodeURIComponent(s[2]).trim().toLowerCase();
      } catch {
        return "";
      }
      const u = loginText(email).toLowerCase();
      if (!RELOGIN_EMAIL_PATTERN.test(c) || u && c !== u) return "";
    }
    o.pathname = i;
    return o.href;
  } catch {
    return "";
  }
}
function resolveLoginMode(value, inboxUrl = "") {
  const n = normalizeLoginMode(value);
  if (n) return n;
  const o = loginText(value).toLowerCase().replace(/[\s-]+/g, "_");
  return ["email_otp", "email_code", "email_verification", "email_verification_code"].includes(o) ? EMAIL_OTP_MODE : ["password_mfa", "mfa", "mfa_lookup", "mfa_email", "mfa_directory"].includes(o) ? ONLINE_MFA_MODE : ["password_2fa", "credentials", "totp"].includes(o) || ["password", "password_only", "credentials_only"].includes(o) ? PASSWORD_MFA_MODE : inboxUrl ? EMAIL_OTP_MODE : PASSWORD_MFA_MODE;
}
function parseDelimitedLogin(input, onError = () => {}) {
  if (typeof input != "string") return;
  const n = input.indexOf("----");
  if (n <= 0) return;
  const o = input.slice(0, n).trim().toLowerCase();
  if (!RELOGIN_EMAIL_PATTERN.test(o)) return;
  const i = input.slice(n + 4).split("----").map(g => g.trim()),
    a = i.shift() || "",
    s = normalizeInboxUrl(a, o);
  if (s) {
    const g = i.shift() || "",
      h = normalizeVerificationCode(g);
    return g && !h ? (onError("邮箱验证码必须是 6 位数字"), null) : {
      email: o,
      password: "",
      mfaSecret: "",
      inboxUrl: s,
      emailCode: h,
      mfaCode: "",
      mfaLookupCode: "",
      authMode: EMAIL_OTP_MODE
    };
  }
  if (/^https?:\/\//i.test(a)) {
    onError("邮箱收件箱链接必须是 HTTPS URL");
    return null;
  }
  if (!a) return;
  const inboxFields = i
    .map((value, index) => ({ value, index, url: normalizeInboxUrl(value, o) }))
    .filter(field => field.url);
  if (inboxFields.length > 1) {
    onError("同一账号只能有一个邮箱收件箱链接");
    return null;
  }
  const invalidUrl = i.find(value => /^https?:\/\//i.test(value) && !normalizeInboxUrl(value, o));
  if (invalidUrl) {
    onError("邮箱收件箱链接必须是有效的 HTTPS URL");
    return null;
  }
  const m = inboxFields[0]?.url || "";
  const factors = i.filter((_, index) => index !== inboxFields[0]?.index);
  const c = factors.shift() || "",
    u = factors.shift() || "",
    d = normalizeVerificationCode(u);
  if (factors.length) {
    onError("登录资料字段过多，请使用 邮箱----密码----2FA----邮箱收件箱链接");
    return null;
  }
  if (u && !d) {
    onError("2FA 验证码必须是 6 位数字");
    return null;
  }
  const f = normalizeVerificationCode(c),
    p = f || !c ? "" : normalizeReloginSecret(c);
  if (c && !f && (!p || !isReloginSecret(p))) {
    onError("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
    return null;
  }
  return {
    email: o,
    password: a,
    mfaSecret: p,
    mfaCode: d || f,
    mfaLookupCode: "",
    emailCode: "",
    inboxUrl: m,
    authMode: m && !p && !d ? PASSWORD_MODE : PASSWORD_MFA_MODE,
  };
}
function parseLoginObject(input, onError = () => {}) {
  if (!isLoginObject(input)) return;
  const n = firstLoginValue(input.auth_mode, input.authMode, input.login_mode, input.loginMode, input.credentials?.auth_mode),
    o = typeof n == "string" ? n.trim() : "",
    i = loginText(input.email, input.email_address, input.user_email, input.username, input.credentials?.email, typeof input["//"] == "string" ? input["//"].split("----", 1)[0] : "").toLowerCase();
  let a = "";
  if (n !== undefined && RELOGIN_EMAIL_PATTERN.test(i)) {
    if (typeof n != "string") {
      onError("JSON 中的登录模式无效");
      return;
    }
    if (a = normalizeLoginMode(o), !a || o.trim().toLowerCase() === "auto") {
      onError("JSON 中的登录模式无效");
      return;
    }
  }
  const s = parseDelimitedLogin(input["//"], onError);
  if (s === null) return;
  const c = loginText(input.email, input.email_address, input.user_email, input.username, input.credentials?.email, s?.email).toLowerCase();
  if (!RELOGIN_EMAIL_PATTERN.test(c)) return;
  const u = parsePasswordValues([input.password, input.passwd, input.pwd, input.account_password, input.credentials?.password, input.credentials?.passwd, input.credentials?.pwd, input.credentials?.account_password, s?.password], onError);
  if (!u.valid) return;
  const d = u.password,
    f = firstLoginValue(input.mfa_secret, input.totp_secret, input.otp_secret, input.credentials?.mfa_secret, input.credentials?.mfaSecret, input.credentials?.totp_secret, s?.mfaSecret);
  if (f !== undefined && typeof f != "string") {
    onError("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
    return;
  }
  const p = typeof f == "string" ? f.trim() : "";
  let g = normalizeReloginSecret(p);
  if (p && (!g || !isReloginSecret(g))) {
    onError("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
    return;
  }
  const h = firstLoginValue(input.mfa_code, input.mfaCode, input.totp_code, input.totpCode, input.credentials?.mfa_code, input.credentials?.mfaCode, input.credentials?.totp_code, input.credentials?.totpCode, s?.mfaCode);
  if (h !== undefined && typeof h != "string") {
    onError("2FA 验证码必须是 6 位数字");
    return;
  }
  const b = typeof h == "string" ? h.trim() : "";
  let m = normalizeVerificationCode(b);
  if (b && !m) {
    onError("2FA 验证码必须是 6 位数字");
    return;
  }
  const _ = firstLoginValue(input.mfa, input.totp, input["2fa"], input.credentials?.mfa, input.credentials?.totp, input.credentials?.["2fa"]);
  if (_ !== undefined && typeof _ != "string") {
    onError("MFA/2FA 必须是 6 位验证码、有效 Base32 密钥或含 secret 参数的 otpauth URI");
    return;
  }
  if (typeof _ == "string" && _.trim()) {
    const k = parseMfaMaterial(_);
    if (!k) {
      onError("MFA/2FA 必须是 6 位验证码、有效 Base32 密钥或含 secret 参数的 otpauth URI");
      return;
    }
    if (k.mfaSecret) {
      if (g && g !== k.mfaSecret) {
        onError("同一账号包含冲突的 2FA 密钥");
        return;
      }
      g = k.mfaSecret;
    }
    if (k.mfaCode) {
      if (m && m !== k.mfaCode) {
        onError("同一账号包含冲突的 2FA 验证码");
        return;
      }
      m = k.mfaCode;
    }
  }
  const y = normalizeInboxUrl(loginText(input.inbox_url, input.inboxUrl, input.public_inbox_url, input.publicInboxUrl, input.credentials?.inbox_url, input.credentials?.inboxUrl, s?.inboxUrl), c),
    S = o || s?.authMode || "";
  let w = "";
  if (S) {
    if (w = !o && s?.authMode === PASSWORD_MODE ? PASSWORD_MODE : a || normalizeLoginMode(S), !w || S.trim().toLowerCase() === "auto") {
      onError("JSON 中的登录模式无效");
      return;
    }
  } else w = resolveLoginMode("", y);
  const x = normalizeVerificationCode(loginText(input.otp_code, input.otpCode, input.verification_code, input.verificationCode, input.credentials?.otp_code, input.credentials?.otpCode, input.credentials?.verification_code, input.credentials?.verificationCode));
  let C = normalizeVerificationCode(loginText(input.email_code, input.emailCode, input.email_otp_code, input.emailOtpCode, input.credentials?.email_code, input.credentials?.emailCode, input.credentials?.email_otp_code, input.credentials?.emailOtpCode, s?.emailCode));
  if (!S) {
    if (d) w = y && !g && !m ? PASSWORD_MODE : PASSWORD_MFA_MODE;
    else if (y || C) w = EMAIL_OTP_MODE;
    else w = PASSWORD_MFA_MODE;
  }
  if ([PASSWORD_MODE, PASSWORD_MFA_MODE].includes(w) && x) {
    if (m && m !== x) {
      onError("同一账号包含冲突的 2FA 验证码");
      return;
    }
    m ||= x;
  }
  w === EMAIL_OTP_MODE && !C && (C = x);
  const q = loginText(input.account_id, input.chatgpt_account_id, input.workspace_id, input.credentials?.account_id, input.credentials?.chatgpt_account_id),
    L = !!(input.access_token || input.refresh_token || input.id_token || input.credentials?.access_token || input.credentials?.refresh_token);
  return {
    email: c,
    password: d,
    mfaSecret: g,
    mfaCode: m,
    mfaLookupCode: "",
    emailCode: C,
    inboxUrl: y,
    authMode: w,
    ...(o ? { authModeExplicit: true } : {}),
    accountId: q,
    raw: L ? input : undefined
  };
}
function appendLoginIssue(issues, sourceName, valuePath, reason) {
  issues.some(a => a.sourceName === sourceName && a.path === valuePath && a.reason === reason) || issues.push({
    sourceName: sourceName,
    path: valuePath,
    reason: reason
  });
}
function collectLoginObjects(input, sourceName, valuePath = "$", candidates = [], issues = [], seen = new WeakSet()) {
  if (!input || typeof input != "object" || seen.has(input)) return candidates;
  if (seen.add(input), Array.isArray(input)) {
    input.forEach((u, d) => collectLoginObjects(u, sourceName, `${valuePath}[${d}]`, candidates, issues, seen));
    return candidates;
  }
  let s = false;
  const c = parseLoginObject(input, u => {
    s = true;
    appendLoginIssue(issues, sourceName, valuePath, u);
  });
  c && (c.password || c.mfaSecret || c.mfaCode || c.emailCode || c.inboxUrl || c.raw || c.authMode === EMAIL_OTP_MODE) && candidates.push({
    ...c,
    sourceName: sourceName,
    sourcePath: valuePath
  });
  for (const [u, d] of Object.entries(input)) if (d && typeof d == "object") {
    if (u === "credentials" && (c || s)) continue;
    collectLoginObjects(d, sourceName, `${valuePath}.${u}`, candidates, issues, seen);
  }
  return candidates;
}
function scanRelaxedJsonFields(input) {
  const t = String(input || ""),
    n = [];
  for (const o of t.matchAll(RELAXED_JSON_FIELD_PATTERN)) {
    const i = loginText(o.groups?.key).toLowerCase().replace(/\\_/g, "_"),
      a = RELOGIN_FIELD_ALIASES[i];
    if (!a) continue;
    let s;
    try {
      s = JSON.parse(o.groups.value);
    } catch {
      continue;
    }
    typeof s == "string" && n.push({
      field: a,
      value: s,
      index: o.index,
      end: o.index + o[0].length
    });
  }
  return n;
}
function maskLoginFieldRanges(input, ranges) {
  const n = String(input || "");
  if (!ranges.length) return n;
  let o = "",
    i = 0;
  for (const a of ranges) {
    o += n.slice(i, a.index);
    o += " ".repeat(Math.max(0, a.end - a.index));
    i = a.end;
  }
  return o + n.slice(i);
}
function scanTextEmails(input) {
  const t = [];
  for (const n of String(input || "").matchAll(EMAIL_IN_TEXT_PATTERN)) {
    const o = loginText(n[0]).toLowerCase();
    RELOGIN_EMAIL_PATTERN.test(o) && (t.some(i => i.email === o) || t.push({
      email: o,
      index: n.index
    }));
  }
  return t;
}
function parseEmailContext(input) {
  const t = String(input || ""),
    n = scanTextEmails(t);
  if (n.length !== 1) return {
    email: "",
    ambiguous: n.length > 1,
    valid: false
  };
  const o = n[0],
    i = t.slice(0, o.index),
    a = t.slice(o.index + o.email.length),
    s = /^(?:[\s,，;；[\]{}()]*)(?:(?:account[\s_-]*e-?mail|e-?mail|mail|account|username|电子邮箱|邮箱|邮件|账号|账户)\s*[:：=＝]\s*)?["']?$/iu.test(i),
    c = /^["']?[\s,，;；[\]{}()]*$/u.test(a);
  return {
    email: s && c ? o.email : "",
    ambiguous: false,
    valid: s && c
  };
}
function parseEmailLine(input) {
  const t = String(input || "").match(EMAIL_LINE_PATTERN),
    n = loginText(t?.groups?.email).toLowerCase();
  return RELOGIN_EMAIL_PATTERN.test(n) ? n : "";
}
function hasLoginSecrets(entry) {
  return !!(entry && (entry.values.password !== undefined || entry.values.mfaSecret !== undefined));
}
function parseRelaxedJsonLines(e, t, n, o) {
  const a = String(e || "").split(/\r?\n/).map(g => {
      const h = scanRelaxedJsonFields(g),
        b = h.filter(x => x.field === "password" || x.field === "mfaSecret"),
        m = h.filter(x => x.field === "email"),
        _ = maskLoginFieldRanges(g, h),
        y = b.length && !m.length ? parseEmailContext(_) : {
          email: "",
          ambiguous: false,
          valid: false
        },
        S = m.length ? EMPTY_LABEL_TEXT_PATTERN.test(_) : y.email ? y.valid : EMPTY_LABEL_TEXT_PATTERN.test(_),
        w = [...h];
      if (y.email) {
        const x = _.toLowerCase().indexOf(y.email);
        w.push({
          field: "email",
          value: y.email,
          index: x,
          end: x + y.email.length
        });
      }
      w.sort((x, C) => x.index - C.index);
      return {
        fields: h,
        tokens: w,
        hasCredentialFields: b.length > 0,
        ambiguousExplicitEmail: m.length > 1,
        ambiguousSameLineEmail: y.ambiguous,
        invalidFragmentContext: h.length > 0 && !S,
        simpleEmail: h.length ? "" : parseEmailLine(g)
      };
    }),
    s = new Set();
  let c;
  const u = g => ({
      lineIndex: g,
      endLineIndex: g,
      values: Object.create(null),
      errors: [],
      lines: new Set()
    }),
    d = (g, h) => {
      g.errors.includes(h) || g.errors.push(h);
    },
    f = (g, h, b) => {
      const m = typeof b == "string" ? b.trim() : "";
      if (!m) {
        d(g, h === "email" ? "JSON 风格记录中的邮箱为空" : h === "password" ? "JSON 风格记录中的密码为空" : "JSON 风格记录中的 2FA 密钥为空");
        return;
      }
      const _ = h === "email" ? m.toLowerCase() : m,
        y = g.values[h];
      if (y !== undefined && y !== _) {
        d(g, h === "email" ? "JSON 风格记录包含多个邮箱，无法准确绑定凭据" : h === "password" ? "同一 JSON 风格记录包含冲突的密码字段" : "同一 JSON 风格记录包含冲突的 2FA 密钥");
        return;
      }
      g.values[h] = _;
    },
    p = () => {
      const g = c;
      if (c = undefined, !g || !hasLoginSecrets(g)) return;
      g.lines.forEach(y => s.add(y));
      const h = y => appendLoginIssue(o, t, `$line[${g.lineIndex}].json-fields`, y);
      if (!g.values.email) {
        h("JSON 风格密码/2FA 字段缺少可唯一绑定的附近邮箱");
        return;
      }
      if (g.errors.length) {
        g.errors.forEach(h);
        return;
      }
      if (loginUtf8Length(g.values.email) > 320 || !RELOGIN_EMAIL_PATTERN.test(g.values.email)) {
        h("JSON 风格记录中的邮箱格式无效");
        return;
      }
      const b = loginText(g.values.password);
      if (b && loginUtf8Length(b) > 2048) {
        h("JSON 风格记录中的密码长度超过限制");
        return;
      }
      const m = loginText(g.values.mfaSecret),
        _ = normalizeReloginSecret(m);
      if (m && (!_ || !isReloginSecret(_))) {
        h("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
        return;
      }
      n.push({
        email: g.values.email,
        password: b,
        mfaSecret: _,
        mfaCode: "",
        mfaLookupCode: "",
        emailCode: "",
        inboxUrl: "",
        authMode: PASSWORD_MFA_MODE,
        accountId: "",
        sourceName: t,
        sourcePath: `$line[${g.lineIndex}].json-fields`
      });
    };
  a.forEach((g, h) => {
    const b = a[h - 1]?.hasCredentialFields || false,
      m = a[h + 1]?.hasCredentialFields || false;
    let _ = !!(g.simpleEmail && b !== m);
    if (g.simpleEmail && b && m) if (c?.values.email && hasLoginSecrets(c)) {
      p();
      _ = true;
    } else {
      p();
      s.add(h);
      appendLoginIssue(o, t, `$line[${h}].json-fields`, "邮箱同时邻接前后两个 JSON 风格凭据片段，无法准确绑定凭据");
      return;
    }
    if (!(g.fields.length > 0 || _)) {
      p();
      return;
    }
    const S = !g.ambiguousExplicitEmail && !g.ambiguousSameLineEmail ? loginText(g.tokens.find(x => x.field === "email")?.value).toLowerCase() : "";
    c && hasLoginSecrets(c) && c.values.email && g.hasCredentialFields && RELOGIN_EMAIL_PATTERN.test(S) && S !== c.values.email && p();
    c && hasLoginSecrets(c) && c.values.email && g.hasCredentialFields && (g.tokens.every(C => C.field === "email" || c.values[C.field] === undefined || c.values[C.field] === C.value) || p());
    c ||= u(h);
    c.endLineIndex = h;
    c.lines.add(h);
    g.ambiguousSameLineEmail && d(c, "JSON 风格字段附近存在多个邮箱，无法准确绑定凭据");
    g.ambiguousExplicitEmail && d(c, "同一 JSON 风格记录包含多个邮箱，无法准确绑定凭据");
    g.invalidFragmentContext && d(c, "JSON 风格字段周围包含未识别内容，无法安全绑定凭据");
    const w = _ ? [{
      field: "email",
      value: g.simpleEmail,
      index: 0,
      end: 0
    }] : g.tokens;
    for (const x of w) {
      x.field === "email" && !g.ambiguousExplicitEmail && c.values.email && hasLoginSecrets(c) && (p(), c = u(h), c.lines.add(h));
      f(c, x.field, x.value);
    }
  });
  p();
  return s;
}
function tokenizeLabeledLogin(e) {
  const t = String(e || "").replace(/^\s*(?:(?:[-*•·])|(?:\d+[.)、]))\s*/, ""),
    n = [...t.matchAll(LABELED_FIELD_PATTERN)];
  return n.length ? {
    tokens: n.map((i, a) => {
      const s = Object.entries(i.groups || {}).find(([, d]) => d !== undefined)?.[0] || "",
        c = i.index + i[0].length,
        u = n[a + 1]?.index ?? t.length;
      return {
        field: s,
        value: unquoteLoginField(t.slice(c, u))
      };
    }),
    unexpectedPrefix: !!t.slice(0, n[0].index).trim()
  } : {
    tokens: [],
    unexpectedPrefix: false
  };
}
function appendLineIssue(e, t, n, o) {
  appendLoginIssue(e, t, `$line[${n}]`, o);
}
function finalizeLabeledLogin(e, t, n, o, i = "") {
  if (!e) return;
  const a = y => appendLineIssue(o, t, e.lineIndex, y);
  if (e.errors.length) {
    e.errors.forEach(a);
    return;
  }
  const s = e.values,
    c = loginText(s.email).toLowerCase();
  if (!c || loginUtf8Length(c) > 320 || !RELOGIN_EMAIL_PATTERN.test(c)) {
    a("标签记录中的邮箱格式无效");
    return;
  }
  const u = s.password === undefined ? "" : String(s.password).trim();
  if (u && loginUtf8Length(u) > 2048) {
    a("标签记录中的密码长度超过限制");
    return;
  }
  let d = "";
  if (s.mfaSecret !== undefined && (d = normalizeReloginSecret(s.mfaSecret), !d || !isReloginSecret(d))) {
    a("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
    return;
  }
  let f = "";
  if (s.mfaCode !== undefined && (f = normalizeVerificationCode(s.mfaCode), !f)) {
    a("2FA 验证码必须是 6 位数字");
    return;
  }
  if (s.mfaValue !== undefined) {
    const y = parseMfaMaterial(s.mfaValue);
    if (!y) {
      a("MFA/2FA 必须是 6 位验证码、有效 Base32 密钥或含 secret 参数的 otpauth URI");
      return;
    }
    if (y.mfaSecret) {
      if (d && d !== y.mfaSecret) {
        a("同一账号包含冲突的 2FA 密钥");
        return;
      }
      d = y.mfaSecret;
    }
    if (y.mfaCode) {
      if (f && f !== y.mfaCode) {
        a("同一账号包含冲突的 2FA 验证码");
        return;
      }
      f = y.mfaCode;
    }
  }
  let p = "";
  if (s.emailCode !== undefined && (p = normalizeVerificationCode(s.emailCode), !p)) {
    a("邮箱验证码必须是 6 位数字");
    return;
  }
  let g = "";
  if (s.inboxUrl !== undefined && (g = normalizeInboxUrl(s.inboxUrl, c), !g)) {
    a("邮箱收件箱链接必须是 HTTPS URL");
    return;
  }
  let h = "";
  if (s.authMode !== undefined && (h = parseModeLabel(s.authMode), !h)) {
    a("登录模式标签的值无效，请填写“密码”“密码 + 2FA”或“邮箱验证码”");
    return;
  }
  if (i && h && i !== h) {
    a("输入中的登录模式与当前选择按钮冲突");
    return;
  }
  if (h = i || h, s.genericCode !== undefined) {
    const y = normalizeVerificationCode(s.genericCode);
    if (!y) {
      a("验证码必须是 6 位数字");
      return;
    }
    const S = !!(u || d || f),
      w = !!(g || p);
    let x = h;
    if (!x) {
      if (S) x = PASSWORD_MFA_MODE;
      else if (w) x = EMAIL_OTP_MODE;
    }
    if (!x) {
      a("“验证码”标签存在歧义，请明确使用“2FA 验证码”或“邮箱验证码”");
      return;
    }
    if ([PASSWORD_MODE, PASSWORD_MFA_MODE].includes(x)) {
      if (f && f !== y) {
        a("同一账号包含冲突的 2FA 验证码");
        return;
      }
      f = y;
    } else if (x === EMAIL_OTP_MODE) {
      if (p && p !== y) {
        a("同一账号包含冲突的邮箱验证码");
        return;
      }
      p = y;
    } else {
      a("“验证码”标签存在歧义，请明确使用“2FA 验证码”或“邮箱验证码”");
      return;
    }
  }
  const b = !!(u || d || f),
    m = !!(g || p);
  if (!b && !m && h !== EMAIL_OTP_MODE) {
    a("标签记录只包含邮箱，缺少密码、2FA、邮箱验证码或收件箱链接");
    return;
  }
  h ||= u ? PASSWORD_MFA_MODE : m ? EMAIL_OTP_MODE : PASSWORD_MFA_MODE;
  const _ = loginText(s.accountId);
  if (_ && loginUtf8Length(_) > 256) {
    a("账号 ID 长度超过限制");
    return;
  }
  n.push({
    email: c,
    password: u,
    mfaSecret: d,
    mfaCode: f,
    mfaLookupCode: "",
    emailCode: p,
    inboxUrl: g,
    authMode: h,
    ...(i || s.authMode ? { authModeExplicit: true } : {}),
    accountId: _,
    sourceName: t,
    sourcePath: `$line[${e.lineIndex}]`
  });
}
function appendLabeledTokens(e, t, n, o, i, a, s = false, c = "") {
  for (const u of e) {
    if (u.field === "email" && n.current && Object.keys(n.current.values).length && (finalizeLabeledLogin(n.current, o, i, a, c), n.current = undefined), n.current ||= {
      lineIndex: t,
      values: Object.create(null),
      errors: []
    }, s && (n.current.errors.push("标签前存在未识别内容，请删除说明文字后再导入"), s = false), !u.field) {
      n.current.errors.push("存在未识别的字段标签");
      continue;
    }
    if (!u.value) {
      n.current.errors.push(`${RELOGIN_FIELD_LABELS[u.field] || "字段"}为空`);
      continue;
    }
    const d = n.current.values[u.field];
    if (d !== undefined && d !== u.value) {
      n.current.errors.push(`${RELOGIN_FIELD_LABELS[u.field] || "字段"}重复且值冲突`);
      continue;
    }
    n.current.values[u.field] = u.value;
  }
}
function parseLoginLine(e, t, n, o = [], i = "") {
  const a = `$line[${n}]`,
    s = L => appendLoginIssue(o, t, a, L),
    c = parseDelimitedLogin(e.trim(), s);
  if (c === null) return null;
  if (c) return {
    ...c,
    accountId: "",
    sourceName: t,
    sourcePath: a
  };
  const u = e.trim().toLowerCase(),
    d = !e.includes("----") && !e.includes(",") && !e.includes("	") && RELOGIN_EMAIL_PATTERN.test(u);
  if ((!i || i === EMAIL_OTP_MODE) && d) return {
    email: u,
    password: "",
    mfaSecret: "",
    mfaCode: "",
    mfaLookupCode: "",
    emailCode: "",
    inboxUrl: "",
    authMode: EMAIL_OTP_MODE,
    accountId: "",
    sourceName: t,
    sourcePath: a
  };
  const f = e.includes("	") ? "	" : e.includes(",") ? "," : "";
  if (!f) return;
  const p = e.split(f).map(L => L.trim().replace(/^(['"])(.*)\1$/, "$2")),
    g = loginText(p[0]).toLowerCase();
  if (!RELOGIN_EMAIL_PATTERN.test(g) || /^(email|mail|username)$/i.test(g)) return;
  const h = normalizeInboxUrl(p[1], g);
  if (h) {
    const L = loginText(p[2]),
      k = normalizeVerificationCode(L);
    return L && !k ? (s("邮箱验证码必须是 6 位数字"), null) : {
      email: g,
      password: "",
      mfaSecret: "",
      mfaCode: "",
      mfaLookupCode: "",
      inboxUrl: h,
      emailCode: k,
      authMode: EMAIL_OTP_MODE,
      accountId: loginText(p[3]),
      sourceName: t,
      sourcePath: a
    };
  }
  if (/^https?:\/\//i.test(loginText(p[1]))) {
    s("邮箱收件箱链接必须是 HTTPS URL");
    return null;
  }
  const b = loginText(p[2]),
    m = loginText(p[3]),
    _ = loginText(p[4]),
    y = normalizeVerificationCode(b),
    S = normalizeVerificationCode(m),
    w = _ || (!_ && S ? m : ""),
    x = normalizeVerificationCode(w);
  if (w && !x) {
    s("2FA 验证码必须是 6 位数字");
    return null;
  }
  const C = y || !b ? "" : normalizeReloginSecret(b);
  if (b && !y && (!C || !isReloginSecret(C))) {
    s("2FA 密钥必须是有效的 Base32 密钥或含 secret 参数的 otpauth URI");
    return null;
  }
  const q = x || y;
  return {
    email: g,
    password: loginText(p[1]),
    mfaSecret: C,
    mfaCode: q,
    mfaLookupCode: "",
    emailCode: "",
    inboxUrl: "",
    authMode: PASSWORD_MFA_MODE,
    accountId: S && !_ ? "" : m,
    sourceName: t,
    sourcePath: a
  };
}
const MERGEABLE_LOGIN_FIELDS = Object.freeze(["password", "mfaSecret", "mfaCode", "mfaLookupCode", "emailCode", "inboxUrl", "authMode", "accountId"]);
function findLoginConflicts(e, t, n) {
  const o = new Map();
  for (const a of e) {
    const s = loginText(a?.email).toLowerCase();
    if (!RELOGIN_EMAIL_PATTERN.test(s)) continue;
    let c = o.get(s);
    c || (c = new Map(), o.set(s, c));
    for (const u of MERGEABLE_LOGIN_FIELDS) {
      if (u === "authMode" && !a.authModeExplicit) continue;
      const d = typeof a?.[u] == "string" ? a[u].trim() : "";
      if (!d) continue;
      let f = c.get(u);
      f || (f = new Set(), c.set(u, f));
      f.add(d);
    }
  }
  const i = new Set();
  for (const [a, s] of o) [...s.values()].some(c => c.size > 1) && i.add(a);
  [...i].forEach((a, s) => appendLoginIssue(n, t, `$conflict[${s}]`, "同一账号在本次导入中包含冲突的登录信息，已拒绝该账号"));
  return e.filter(a => !i.has(loginText(a?.email).toLowerCase()));
}
function deduplicateLoginCandidates(e) {
  const t = new Map();
  for (const n of e) {
    const o = n.email.toLowerCase(),
      i = t.get(o),
      a = i?.password || n.password || "",
      s = i?.mfaSecret || n.mfaSecret || "",
      c = i?.mfaCode || n.mfaCode || "",
      u = i?.mfaLookupCode || n.mfaLookupCode || "",
      d = i?.emailCode || n.emailCode || "",
      f = i?.inboxUrl || n.inboxUrl || "",
      p = resolveLoginMode(i?.authMode || n.authMode, f);
    const explicitMode = i?.authModeExplicit ? i.authMode : n.authModeExplicit ? n.authMode : "";
    let mode;
    if (explicitMode) mode = explicitMode;
    else if (p === ONLINE_MFA_MODE) mode = ONLINE_MFA_MODE;
    else if (p === PASSWORD_MODE && f && !s && !c) mode = PASSWORD_MODE;
    else if (a) mode = PASSWORD_MFA_MODE;
    else if (f || d) mode = EMAIL_OTP_MODE;
    else if (s || c) mode = PASSWORD_MFA_MODE;
    else mode = p;
    t.set(o, {
      uid: `relogin:${o}`,
      email: o,
      password: a,
      mfaSecret: s,
      mfaCode: c,
      mfaLookupCode: u,
      emailCode: d,
      inboxUrl: f,
      authMode: mode,
      ...(explicitMode ? { authModeExplicit: true } : {}),
      accountId: i?.accountId || n.accountId || "",
      raw: undefined,
      sourceName: i?.sourceName || n.sourceName || "pasted-data",
      sourcePath: i?.sourcePath || n.sourcePath || "$"
    });
  }
  return [...t.values()];
}
function mergeLoginCandidates(e = [], t = []) {
  return deduplicateLoginCandidates([...e, ...t]);
}
function removeLoginCandidate(e = [], t) {
  return e.filter(n => n?.uid !== t);
}
function clearCandidateSecrets(e, t = {}) {
  return !e || typeof e != "object" ? e : {
    ...e,
    password: t.completed ? "" : e.password || "",
    mfaSecret: t.completed ? "" : e.mfaSecret || "",
    mfaCode: "",
    mfaLookupCode: "",
    emailCode: "",
    // 收件箱地址是后续重登自动取码所需的持久配置，不属于一次性验证码；
    // 保留它，避免第一次授权结束后手动重登退化成等待人工输入邮箱码。
    inboxUrl: e.inboxUrl || "",
    raw: t.completed ? undefined : e.raw
  };
}
function isReloginFile(e) {
  return !!(e && typeof e.name == "string" && RELOGIN_FILE_EXTENSION.test(e.name.trim()));
}
function parseReloginInput(input, sourceName = "pasted-data", options = {}) {
  const o = String(input || "").replace(/^\uFEFF/, "").trim();
  if (!o) return {
    candidates: [],
    issues: []
  };
  const i = [],
    a = [],
    s = loginText(options?.authMode),
    c = normalizeLoginMode(s);
  if (s && s.toLowerCase() !== "auto" && !c) return {
    candidates: [],
    issues: [{
      sourceName: sourceName,
      path: "$",
      reason: "所选登录模式无效"
    }]
  };
  try {
    collectLoginObjects(JSON.parse(o), sourceName, "$", i, a);
  } catch {
    const f = scanJsonDocuments(o).filter(b => {
      const m = [];
      collectLoginObjects(b.value, sourceName, "$", m, []);
      return m.length > 0;
    });
    f.forEach((b, m) => {
      const _ = lineNumberAtOffset(o, b.start);
      collectLoginObjects(b.value, sourceName, `$line[${_}].json[${m}]`, i, a);
    });
    const p = maskJsonRanges(o, f),
      g = parseRelaxedJsonLines(p, sourceName, i, a),
      h = {
        current: undefined
      };
    p.split(/\r?\n/).forEach((b, m) => {
      if (g.has(m)) {
        h.current && (finalizeLabeledLogin(h.current, sourceName, i, a, c), h.current = undefined);
        return;
      }
      const _ = b.trim().replace(/^(?:----\s*)+/, "").replace(/(?:\s*----)+$/, "").trim();
      if (!_) return;
      let y,
        S = false;
      try {
        y = JSON.parse(_);
        S = true;
      } catch {}
      if (S) {
        h.current && (finalizeLabeledLogin(h.current, sourceName, i, a, c), h.current = undefined);
        collectLoginObjects(y, sourceName, `$line[${m}]`, i, a);
        return;
      }
      const w = tokenizeLabeledLogin(b);
      if (w.tokens.length) {
        appendLabeledTokens(w.tokens, m, h, sourceName, i, a, w.unexpectedPrefix, c);
        return;
      }
      h.current && (finalizeLabeledLogin(h.current, sourceName, i, a, c), h.current = undefined);
      const x = parseLoginLine(_, sourceName, m, a, c);
      x ? i.push(x) : x === undefined && appendLoginIssue(a, sourceName, `$line[${m}]`, "未识别到邮箱、密码、2FA 或邮箱收件箱链接");
    });
    h.current && finalizeLabeledLogin(h.current, sourceName, i, a, c);
  }
  const u = findLoginConflicts(i, sourceName, a),
    d = deduplicateLoginCandidates(u).map(f => c ? {
      ...f,
      authMode: c,
      authModeExplicit: true
    } : f);
  !d.length && !a.length && a.push({
    sourceName: sourceName,
    path: "$",
    reason: "未识别到重登账号"
  });
  return {
    candidates: d,
    issues: a
  };
}
function missingLoginFields(candidate) {
  const t = resolveLoginMode(candidate?.authMode, candidate?.inboxUrl),
    n = [];
  candidate?.email || n.push("邮箱");
  t === EMAIL_OTP_MODE ? candidate?.inboxUrl && !normalizeInboxUrl(candidate.inboxUrl, candidate?.email) && n.push("邮箱收件箱链接") : (candidate?.password || n.push("密码"), t === ONLINE_MFA_MODE ? normalizeVerificationCode(candidate?.mfaLookupCode) || n.push("匹配的 MFA 验证码") : t === PASSWORD_MFA_MODE && !candidate?.mfaSecret && !normalizeVerificationCode(candidate?.mfaCode) && n.push("2FA"));
  return {
    ready: n.length === 0,
    missing: n,
    mode: t,
    modeLabel: t === EMAIL_OTP_MODE ? "邮箱验证码" : t === ONLINE_MFA_MODE ? "密码 + MFA 邮箱匹配" : t === PASSWORD_MFA_MODE ? "密码 + 2FA" : "密码"
  };
}
function serializeLoginCandidate(candidate) {
  const t = resolveLoginMode(candidate?.authMode, candidate?.inboxUrl);
  if (t === EMAIL_OTP_MODE) return `${candidate.email}----${candidate.inboxUrl || ""}`;
  if (t === PASSWORD_MODE && candidate?.inboxUrl) return `${candidate.email}----${candidate.password}----${candidate.inboxUrl}`;
  if (t === PASSWORD_MODE) return `${candidate.email}----${candidate.password}----`;
  if (t === ONLINE_MFA_MODE) return `${candidate.email}----${candidate.password}----`;
  const n = normalizeVerificationCode(candidate?.mfaCode);
  if (candidate?.inboxUrl) {
    return [
      candidate.email,
      candidate.password,
      candidate.mfaSecret || "",
      n,
      candidate.inboxUrl
    ].join("----");
  }
  return `${candidate.email}----${candidate.password}----${candidate.mfaSecret || n}${n && candidate?.mfaSecret ? `----${n}` : ""}`;
}
function isReloginFailurePayload(payload) {
  if (!isLoginObject(payload)) return false;
  if (payload.error || loginText(payload.error_code, payload.errorCode)) return true;
  const t = normalizeDiagnosticCode(payload.code);
  if (t && !["complete", "completed", "ok", "success", "succeeded"].includes(t)) return true;
  const n = loginText(payload.status).toLowerCase();
  return payload.ok === false || payload.success === false || ["blocked", "denied", "error", "failed", "failure", "rejected"].includes(n);
}
export { EMAIL_OTP_MODE, ONLINE_MFA_MODE, PASSWORD_MFA_MODE, PASSWORD_MODE, PHONE_CHANNELS, clearCandidateSecrets, isReloginFailurePayload, isReloginFile, mergeLoginCandidates, missingLoginFields, normalizePhoneNumber, normalizePhoneVerificationCode, normalizeVerificationCode, parseReloginInput, phoneChallengeMessage, removeLoginCandidate, resolveLoginMode, serializeLoginCandidate };
