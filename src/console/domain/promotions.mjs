const MAX_ITEMS = 5_000;
const MAX_OFFERS = 500;
const MAX_TEXT = 500;
const ID_FIELDS = ["id", "promo_id", "campaign_id"];
const LABEL_FIELDS = ["promotion_type_label", "title", "name", "campaign_label", "promo_label", "label"];
const CAMPAIGN_FIELDS = [
  ...ID_FIELDS, ...LABEL_FIELDS, "eligible", "status", "metadata", "description", "summary",
  "discount", "discount_percentage", "promotion_type", "duration", "expires_at",
];

const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const text = (value) => typeof value === "string" ? value.trim() : "";

function safeText(value, secrets = []) {
  let result = typeof value === "string" ? value : "";
  for (const secret of secrets) {
    const value = typeof secret === "string" ? secret : "";
    if (value) result = result.split(value).join("[已隐藏]");
  }
  return result
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

function currentAccount(payload, workspaceId) {
  const directory = payload?.accounts?.accounts ?? payload?.accounts;
  if (!object(directory) && !Array.isArray(directory)) return null;
  const target = text(workspaceId).toLowerCase();
  const keys = Object.keys(directory).filter(key => key !== "default");
  // 身份缺失时仅接受唯一的非 default 条目；已知身份不回退到别的空间。
  if (!target && keys.length !== 1) return null;
  let match = null;
  for (const key of keys) {
    const entry = object(directory[key]);
    if (!entry) continue;
    const ids = new Set([entry, entry.account].flatMap(source =>
      ["id", "account_id", "workspace_id", "accountId", "workspaceId"]
        .map(field => text(source?.[field]).toLowerCase()).filter(Boolean)));
    const direct = !Array.isArray(directory) && key.toLowerCase() === target;
    if (target && !direct && !ids.has(target)) continue;
    if (ids.size > 1 || (direct && ids.size && !ids.has(target)) || match) return null;
    match = entry;
  }
  return match;
}

// 仅展开活动本身或一层产品分组，不在任意嵌套对象里递归寻找优惠。
function* campaignItems(campaigns) {
  if (Array.isArray(campaigns)) {
    for (const item of campaigns) yield ["", item];
  } else if (CAMPAIGN_FIELDS.some(field => Object.hasOwn(campaigns, field))) {
    yield ["", campaigns];
  } else {
    for (const [group, value] of Object.entries(campaigns)) {
      for (const item of Array.isArray(value) ? value : [value]) yield [group, item];
    }
  }
}

function firstField(source, fields) {
  for (const field of fields) {
    if (text(source?.[field])) return source[field];
  }
  return "";
}

export function parsePromotionDirectory(payload, {
  checkedAt = new Date().toISOString(),
  secrets = [],
  workspaceId = "",
} = {}) {
  const entry = currentAccount(payload, workspaceId);
  const result = (status, reason, offers = []) => ({ status, reason, checkedAt: safeText(checkedAt), offers });
  if (!entry) return result("unknown", "未能确定当前账号对应的工作区");
  const campaigns = entry.eligible_promo_campaigns;
  const plan = text(entry.account?.plan_type || entry.plan_type).toLowerCase();
  const paid = entry.has_previously_paid_subscription === true
    || ["plus", "pro", "team", "business", "enterprise", "edu", "go"].includes(plan);
  if (!Object.hasOwn(entry, "eligible_promo_campaigns")) {
    return paid ? result("none", "无优惠") : result("unknown", "当前账号未返回活动信息");
  }
  if (campaigns === null) return result("none", "无优惠");
  if (!object(campaigns) && !Array.isArray(campaigns)) return result("unknown", "活动信息格式异常");

  const byId = new Map();
  const rejected = new Set();
  let inspected = 0;
  let uncertain = false;
  for (const [group, raw] of campaignItems(campaigns)) {
    if (++inspected > MAX_ITEMS) return result("unknown", "活动数据超出解析上限");
    const item = typeof raw === "string" ? { id: raw } : object(raw);
    if (!item) continue;
    const metadata = object(item.metadata);
    const label = safeText(firstField(metadata, LABEL_FIELDS) || firstField(item, LABEL_FIELDS), secrets);
    const id = safeText(firstField(item, ID_FIELDS) || firstField(metadata, ID_FIELDS)
      || (label && (text(item.source_key) || text(item.source) || group)), secrets);
    if (!id || rejected.has(id)) continue;
    const sources = metadata ? [item, metadata] : [item];
    const statuses = sources.map(source => text(source.status).toLowerCase()).filter(Boolean);
    // 同一活动分组重复返回时，明确拒绝优先于仅有 ID 的条目。
    if (sources.some(source => source.eligible === false) || statuses.includes("ineligible")) {
      rejected.add(id);
      byId.delete(id);
      continue;
    }
    if (statuses.some(status => !["eligible", "discount"].includes(status))
      || sources.some(source => Object.hasOwn(source, "eligible") && source.eligible !== true)) {
      uncertain = true;
      continue;
    }
    const existing = byId.get(id);
    if (existing) {
      if (existing.label === id && label) existing.label = label;
      continue;
    }
    if (byId.size >= MAX_OFFERS) return result("unknown", "活动数量超出解析上限");
    byId.set(id, { key: `id:${id}`, id, label: label || id });
  }
  if (byId.size) return result("eligible", "有优惠", [...byId.values()]);
  return uncertain ? result("unknown", "当前活动资格尚未确认") : result("none", "无优惠");
}
