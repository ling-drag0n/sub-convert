import { redactSensitive } from "../../redact.mjs";
import { sub2ApiAccountIdentity } from "../domain/sub2api-config.mjs";
import { validSub2ApiResult } from "../../../shared/sub2api-receipt.mjs";

const SESSION_FIELDS = [
  "access_token", "refresh_token", "id_token", "email",
  "chatgpt_account_id", "chatgpt_user_id", "organization_id", "plan_type", "expires_at",
];

export function buildCodexImportRequest(accounts, config) {
  // 导入接口读取 session JSON，不读取 sub2api-data 的 credentials/extra 容器。
  const contents = accounts.map((account) => {
    const identity = sub2ApiAccountIdentity(account);
    return JSON.stringify({
      name: account.name,
      ...Object.fromEntries(SESSION_FIELDS
        .filter((field) => account.credentials?.[field] !== undefined)
        .map((field) => [field, account.credentials[field]])),
      // 授权导出的 extra 身份字段需提升为导入接口读取的 session 字段。
      chatgpt_account_id: identity.workspaceId || undefined,
      chatgpt_user_id: identity.userId || undefined,
    });
  });
  return {
    contents,
    group_ids: config.groupIds,
    update_existing: true,
    extra: { codex_fingerprint_mode: config.codexFingerprintMode },
    ...(config.modelWhitelist.length ? {
      credential_extras: {
        model_mapping: Object.fromEntries(config.modelWhitelist.map((model) => [model, model])),
      },
    } : {}),
    ...(config.proxyId ? { proxy_id: config.proxyId } : {}),
    ...(config.concurrency !== null ? { concurrency: config.concurrency } : {}),
    ...(config.loadFactor !== null ? { load_factor: config.loadFactor } : {}),
    ...(config.priority !== null ? { priority: config.priority } : {}),
  };
}

export function parseCodexImportResult(payload, expectedTotal, sensitiveValues = []) {
  const result = payload?.data;
  if (payload?.code !== 0 || !validSub2ApiResult(result, expectedTotal)) {
    throw invalidResult();
  }

  const clean = (value) => redactSensitive(String(value || ""), { sensitiveValues }).slice(0, 500);
  const messages = (values = []) => values.map(({ index, message }) => ({ index, message: clean(message) }));
  return {
    total: result.total,
    created: result.created,
    updated: result.updated,
    skipped: result.skipped,
    failed: result.failed,
    items: result.items.map(({ index, action, account_id, message }) => ({
      index,
      action,
      ...(Number.isSafeInteger(account_id) && account_id > 0 ? { account_id } : {}),
      ...(message ? { message: clean(message) } : {}),
    })),
    warnings: messages(result.warnings),
    errors: messages(result.errors),
  };
}

function invalidResult() {
  return Object.assign(new Error("Sub2API 导入响应与提交项不一致，请到 Sub2API 核对实际导入结果"), { status: 502 });
}
