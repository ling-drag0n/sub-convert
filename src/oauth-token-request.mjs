export async function requestOAuthTokenResponse({
  url,
  headers,
  body,
  transport = null,
  timeoutMs = 30_000,
}) {
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(300_000, Math.ceil(timeoutMs))
    : 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), duration);
  try {
    const options = {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      timeoutMs: duration,
      // code 和旋转 RT 都不适合由传输层隐式重放。
      retryRiskControl: false,
    };
    const res = transport ? await transport.fetch(url, options) : await fetch(url, options);
    const text = await res.text();
    return { res, text };
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw Object.assign(new Error(`OAuth token request timed out after ${duration}ms`), {
      code: "OAUTH_TOKEN_TIMEOUT",
      diagnostics: { operation: "oauth_token_request", timeoutMs: duration },
    });
  } finally {
    clearTimeout(timer);
  }
}
