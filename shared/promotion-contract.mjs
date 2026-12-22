const STATUS_LABELS = Object.freeze({
  eligible: "有优惠",
  none: "无优惠",
  not_checked: "未检测",
  checking: "检测中",
  unknown: "待确认",
  expired: "登录已失效",
  unsupported: "需要 Web 授权",
  error: "检测失败",
});

// 过程状态只作为行内提示，不放进下拉框，也不归入“无优惠”。
export const PROMOTION_STATUSES = Object.freeze([
  { value: "", label: "全部" },
  { value: "eligible", label: STATUS_LABELS.eligible },
  { value: "none", label: STATUS_LABELS.none },
]);

// 旧版合并了所有工作区，已无法从快照区分活动来源，需要重新检测。
export const LEGACY_PROMOTION_COVERAGE = "returned_workspaces";

export function needsPromotionRecheck(promotion) {
  return (promotion?.coverage === LEGACY_PROMOTION_COVERAGE && promotion.status !== "checking")
    || (promotion?.stale && ["eligible", "none"].includes(promotion.status));
}

function field(value, limit, label) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > limit || /[\u0000-\u001f]/.test(value)) {
    throw Object.assign(new Error(`${label}格式错误`), { status: 400 });
  }
  return value.trim();
}

export function normalizePromotionFilters(input = {}) {
  const promotionStatus = field(input.promotionStatus, 30, "优惠状态");
  const promotionOffer = field(input.promotionOffer, 512, "优惠活动");
  if (promotionStatus && !Object.hasOwn(STATUS_LABELS, promotionStatus)) {
    throw Object.assign(new Error("优惠状态筛选无效"), { status: 400 });
  }
  if (input.promotionType) {
    throw Object.assign(new Error("请按是否有优惠或具体活动筛选"), { status: 400 });
  }
  return { promotionStatus, promotionOffer };
}

export function promotionResultKey(job) {
  return JSON.stringify([
    job.resultOperationId || "",
    job.resultAuthorizationMode || job.authorizationMode || "oauth",
    job.workspaceId || "",
    job.completedAt || "",
  ]);
}

export function canCheckPromotions(job) {
  return Boolean(job?.resultSaved ?? job?.canDownload)
    && (job.resultAuthorizationMode || job.authorizationMode) === "web"
    && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
}

// 原始 Session 和优惠检测是两份独立事实；换授权结果后旧优惠不参与筛选。
export function promotionForJob(job) {
  const saved = job?.promotion;
  const web = (job.resultAuthorizationMode || job.authorizationMode) === "web";
  if (!saved || saved.resultKey !== promotionResultKey(job) || needsPromotionRecheck(saved)) {
    return {
      status: (job.resultSaved ?? job.canDownload) && !web ? "unsupported" : "not_checked",
      checkedAt: null, reason: (job.resultSaved ?? job.canDownload) && !web
        ? "请先获取 Web Session，再检测账号优惠" : "尚未检测当前授权结果",
      offers: [], stale: false,
    };
  }
  const { resultKey: _key, checkId: _check, previousResult: _previous, ...visible } = saved;
  return {
    ...visible,
    offers: Array.isArray(saved.offers) ? saved.offers : [],
  };
}

export function matchesPromotion(promotion, filters = {}) {
  const { promotionStatus, promotionOffer } = normalizePromotionFilters(filters);
  const status = promotion?.status || "not_checked";
  if ((promotionStatus || promotionOffer) && needsPromotionRecheck(promotion)) return false;
  if (promotionStatus && status !== promotionStatus) return false;
  return !promotionOffer || (status === "eligible" && Array.isArray(promotion.offers)
    && promotion.offers.some((offer) => offer?.key === promotionOffer));
}

export function promotionStatusLabel(status) {
  return Object.hasOwn(STATUS_LABELS, status) ? STATUS_LABELS[status] : STATUS_LABELS.unknown;
}
