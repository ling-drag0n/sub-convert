export const verificationFailures = Object.freeze({
  security_challenge_required: {
    prompt: "登录需要浏览器安全验证",
    message: "上游返回了安全验证页面，本次登录已停止。请在官方登录页完成验证。",
  },
  security_verification_incomplete: {
    prompt: "登录安全校验未完成",
    message: "未收到完整的安全校验结果，本次登录已停止。请在官方登录页检查验证提示。",
  },
});

export function isExplicitVerificationChallenge(headers, text, { status } = {}) {
  const mitigated = headers.get("cf-mitigated") || headers.get("x-cf-mitigated");
  // 普通登录页也会加载 /cdn-cgi/ 下的静态资源，单独的资源路径不构成验证页。
  const html = /text\/html|application\/xhtml/i.test(headers.get("content-type") || "")
    || /^\s*<(?:!doctype\s+html|html|head|body|script|form)\b/i.test(text);
  const statusCode = Number(status);
  const edgeStatus = statusCode === 403 || statusCode === 503;
  const cloudflareChallengeText = /cloudflare\s+(?:challenge|security)|(?:challenge|security)\s+page\b.*cloudflare/i.test(text)
    || /attention required|just a moment|cf-challenge/i.test(text);
  const challengeMarkup = html && (
    /\b_cf_chl_opt\b|(?:id|class)\s*=\s*["'](?:challenge-form|cf-challenge|challenge-platform)["']/i.test(text)
    || /<title[^>]*>\s*(?:Just a moment|Attention Required!)/i.test(text)
      && /\/cdn-cgi\/|cloudflare|cf-challenge/i.test(text)
  );
  // `cf-mitigated` 偶尔会随正常的 200 登录页透传；只有空响应或正文明确是
  // challenge 时才使用该响应头，避免把 /email-verification 正常页面误判。
  const emptyChallenge = /challenge/i.test(mitigated || "") && !String(text || "").trim();
  return challengeMarkup
    || emptyChallenge
    || (edgeStatus && cloudflareChallengeText)
    || (!Number.isInteger(statusCode) && cloudflareChallengeText);
}

export function assertNoVerificationPage(headers, text, { url, status } = {}) {
  const challenge = isExplicitVerificationChallenge(headers, text, { status });
  if (!challenge) return;
  const code = "security_challenge_required";
  const error = Object.assign(new Error(verificationFailures[code].message), { code });
  // 只带回数值状态码，不把请求地址、响应头或正文放进异常。
  if (Number.isInteger(status) && status >= 100 && status <= 599) error.verificationHttpStatus = status;
  throw error;
}

export function verificationFailureCode(error) {
  if (Object.hasOwn(verificationFailures, error?.code)) return error.code;
  if (/Incomplete Sentinel token keys\b/i.test(error?.message || "")) return "security_verification_incomplete";
  return null;
}
