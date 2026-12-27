import { normalizeSub2ApiTarget } from "../../../shared/sub2api-target.mjs";

export function normalizeSub2ApiConfig(value) {
  const config = value && typeof value === "object" ? value : {};
  const baseUrl = normalizeSub2ApiTarget(config.baseUrl);
  const adminApiKey = String(config.adminApiKey || "").trim();
  if (!adminApiKey || adminApiKey.length > 512 || /[\r\n]/.test(adminApiKey)) {
    throw inputError(400, "请填写有效的 Sub2API 管理员 API Key");
  }

  const rawGroupIds = Array.isArray(config.groupIds)
    ? config.groupIds
    : String(config.groupId || "").trim()
      ? [config.groupId]
      : [];
  const groupIds = [...new Set(rawGroupIds.map((item) => String(item).trim()).filter(Boolean))]
    .map((item) => parsePositiveInteger(item, "目标号池 ID"));

  const proxyText = String(config.proxyId || "").trim();
  const proxyId = proxyText ? parsePositiveInteger(proxyText, "代理 ID") : 0;
  const concurrency = parseOptionalInteger(config.concurrency, "并发数", 0, 10_000);
  const loadFactor = parseOptionalInteger(config.loadFactor, "负载因子", 1, 10_000);
  const priority = parseOptionalInteger(config.priority, "优先级", 0, 10_000);
  const modelWhitelist = parseModelWhitelist(config.modelWhitelist);
  const codexFingerprintMode = String(config.codexFingerprintMode || "session").trim().toLowerCase();
  if (!["off", "device", "session", "full"].includes(codexFingerprintMode)) {
    throw inputError(400, "Codex 指纹收敛模式无效");
  }

  return Object.freeze({
    baseUrl,
    adminApiKey,
    groupIds,
    proxyId,
    concurrency,
    loadFactor,
    priority,
    modelWhitelist,
    codexFingerprintMode,
  });
}

export function getAutoRepairEligibility(job) {
  if (job?.authorizationMode === "web" || job?.resultAuthorizationMode === "web") {
    return { eligible: false, reason: "Web 授权结果不支持 Sub2API OAuth 自动修复" };
  }
  if (job?.autoRepairBlocked) return { eligible: false, reason: "账号已确认封禁、删除或永久停用" };
  if (job?.verificationFailure) return { eligible: false, reason: "登录验证尚未完成，请先在官方页面检查验证提示" };
  if (!job?.lastAuthAutomated) {
    return { eligible: false, reason: job?.lastAuthAutomationReason || "上次授权不是全自动完成" };
  }
  const requirements = job.lastAuthRequirements || {};
  if (requirements.password && !job.password) return { eligible: false, reason: "已保存的密码无法读取" };
  const hasMailbox = Boolean(job?.mailApiUrl || job?.mailIntegration?.config?.url);
  if (requirements.emailOtp && !hasMailbox) {
    return { eligible: false, reason: "缺少可自动收取邮箱验证码的 API" };
  }
  if (requirements.mfa && !job.totpSecret) return { eligible: false, reason: "已保存的 2FA 密钥无法读取" };
  if (!job.password && !hasMailbox) {
    return { eligible: false, reason: "缺少可自动登录的密码或邮件收码 API" };
  }
  if (job.hasTotpCredential && !job.totpSecret) {
    return { eligible: false, reason: "2FA 密钥在当前系统上无法恢复" };
  }
  return { eligible: true, reason: "上次完整登录全自动完成，所需资料仍可用" };
}

export function isSub2ApiAccountInMonitoredGroups(account, groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length === 0) return true;
  const accountGroupIds = [
    ...(Array.isArray(account?.group_ids) ? account.group_ids : []),
    ...(Array.isArray(account?.account_groups)
      ? account.account_groups.map((item) => item?.group_id)
      : []),
  ].map(Number).filter(Number.isSafeInteger);
  return groupIds.some((id) => accountGroupIds.includes(Number(id)));
}

export function sub2ApiAccountEmail(account, isEmail = defaultEmailValidator) {
  const direct = [account?.credentials?.email, account?.extra?.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .find(isEmail);
  if (direct) return direct;
  const match = String(account?.name || "").toLowerCase()
    .match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return match && isEmail(match[0]) ? match[0] : null;
}

export function sub2ApiAccountIdentity(account) {
  const credentials = account?.credentials || {};
  const extra = account?.extra || {};
  return {
    workspaceId: String(credentials.chatgpt_account_id || credentials.account_id
      || extra.chatgpt_account_id || extra.workspace_id || extra.account_id || "").trim(),
    userId: String(credentials.chatgpt_user_id || extra.chatgpt_user_id || "").trim(),
  };
}

function parsePositiveInteger(value, label) {
  if (!/^\d+$/.test(String(value)) || Number(value) <= 0 || Number(value) > Number.MAX_SAFE_INTEGER) {
    throw inputError(400, `${label}无效`);
  }
  return Number(value);
}

function parseOptionalInteger(value, label, min, max) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw inputError(400, `${label}必须是数字`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw inputError(400, `${label}范围必须是 ${min} 到 ${max}`);
  }
  return parsed;
}

function parseModelWhitelist(value) {
  const models = String(value || "")
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (models.length > 200) throw inputError(400, "支持模型最多填写 200 个");
  if (models.some((model) => model.length > 200 || /[\r\n]/.test(model))) {
    throw inputError(400, "支持模型名称格式不正确");
  }
  return [...new Set(models)];
}

function defaultEmailValidator(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function inputError(status, message) {
  return Object.assign(new Error(message), { status });
}
