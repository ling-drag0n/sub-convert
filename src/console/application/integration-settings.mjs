import { createSmsProvider, SMS_PROVIDER_DEFINITIONS } from "../../sms-providers.mjs";
import { normalizeMailRequestConfig } from "../domain/mail-config.mjs";
import { normalizeSub2ApiConfig } from "../domain/sub2api-config.mjs";
import { httpError } from "../domain/job-policy.mjs";
import { assertPrivateIntegrationSource } from "../domain/integration-policy.mjs";

// 来源按整组解析；个人配置永远不继承后台的 URL、请求头或密钥。
export function createIntegrationSettings({ getSettings }) {
  function select(name, selection, principal) {
    if (selection === undefined) selection = principal?.kind === "admin"
      ? { source: "default" }
      : { source: "personal", config: {} };
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
      throw httpError(400, "配置来源必须是 default 或 personal");
    }
    assertPrivateIntegrationSource(selection.source, principal?.scope);
    const value = selection.source === "default"
      ? getSettings().integrations[name]
      : selection.config;
    if (selection.source === "personal"
      && (!value || typeof value !== "object" || Array.isArray(value))) {
      throw httpError(400, "请填写完整的个人配置");
    }
    return { source: selection.source, config: structuredClone(value || {}) };
  }

  return Object.freeze({
    mail(selection, principal) {
      const selected = select("mail", selection, principal);
      return { source: selected.source, config: normalizeMailRequestConfig(selected.config) };
    },
    sms(selection, principal) {
      const selected = select("sms", selection, principal);
      const definition = SMS_PROVIDER_DEFINITIONS.find(({ id }) => id === selected.config.providerId);
      if (!definition) throw httpError(409, "请先填写自己的接码平台配置");
      const config = Object.fromEntries(definition.fields.map(({ key, defaultValue = "" }) => [
        key, selected.config.config?.[key] ?? defaultValue,
      ]));
      try { createSmsProvider(definition.id, config); }
      catch (error) { throw httpError(400, error.message); }
      return { source: selected.source, providerId: definition.id, config };
    },
    sub2api(selection, principal) {
      const selected = select("sub2api", selection, principal);
      return { source: selected.source, config: normalizeSub2ApiConfig(selected.config) };
    },
  });
}

// 仅在新一轮授权时调用；恢复检查点沿用原快照。
export async function updateJobMailIntegration(job, snapshot, {
  input, persistence, preserveMailIntegration = false,
}) {
  // 已经保存取件地址的任务，把它视为本次授权事务的运行资料。
  // 重试/重登请求里携带的页面默认邮件集成只代表调用方环境，不能覆盖
  // 任务原本的取件地址、请求体或请求头；否则下一轮邮箱 OTP 会退回手动输入。
  if (preserveMailIntegration || job?.authorizationProfile === "siwc") return false;
  if (!snapshot || JSON.stringify(snapshot) === JSON.stringify(job.mailIntegration)) return false;
  const previous = job.mailIntegration?.config;
  const usedConfiguredUrl = previous?.url && (job.mailApiUrl === previous.url
    || previous.method === "POST" && Boolean(job.mailRequestBody));
  const credentials = input.normalizeLoginCredentials({
    password: job.password, totpSecret: job.totpSecret,
    mailApiUrl: usedConfiguredUrl ? null : job.mailApiUrl,
    mailRequestBody: job.mailRequestBody,
  }, snapshot.config);
  await persistence.saveCredentials(job.email, { ...credentials, proxyUrl: job.proxyUrl }, job.scope);
  Object.assign(job, credentials, { mailIntegration: snapshot });
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl || job.mailIntegration?.config?.url ? "baseline" : "manual";
  job.mailApiError = null;
  return true;
}
