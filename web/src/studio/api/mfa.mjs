import { studioFetch } from "../../api/studio-client.mjs";
import { normalizeMfaEmail, normalizeMfaResults } from "../domain/mfa.mjs";
import { redactMessage } from "../lib/input-text.mjs";

export async function lookupMfaCodes(emails, {
  fetchImpl = studioFetch, signal, endpoint, now = Date.now(),
} = {}) {
  const requestedEmails = [...new Set((emails || []).map(normalizeMfaEmail).filter(Boolean))];
  if (!requestedEmails.length) throw new Error("请输入有效邮箱");
  const path = endpoint || (requestedEmails.length === 1 ? "/api/v1/mfa/lookup" : "/api/v1/mfa/codes");
  signal?.throwIfAborted();
  const response = await fetchImpl(path, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Session-Studio-MFA": "1" },
    body: JSON.stringify(path.endsWith("/lookup")
      ? { email: requestedEmails[0] }
      : { emails: requestedEmails }),
    signal,
  });
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    throw new Error(response.ok ? "在线查询返回了无效响应" : `在线查询失败（HTTP ${response.status}）`);
  }
  signal?.throwIfAborted();
  if (!response.ok) {
    const message = String(payload?.error?.message || payload?.message || payload?.error || "").trim().slice(0, 500);
    throw new Error(redactMessage(message, requestedEmails) || `在线查询失败（HTTP ${response.status}）`);
  }
  return normalizeMfaResults(payload, requestedEmails, now);
}
