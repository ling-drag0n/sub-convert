import { needsPromotionRecheck, promotionStatusLabel } from "../../../shared/promotion-contract.mjs";

export function summarizePromotion(promotion, checking = false) {
  const status = checking ? "checking" : promotion?.status || "not_checked";
  if (status === "not_checked" || status === "unsupported"
    || (status !== "checking" && needsPromotionRecheck(promotion))) return null;

  const label = promotionStatusLabel(status);
  const names = status === "eligible" && Array.isArray(promotion.offers)
    ? [...new Set(promotion.offers.map((offer) => {
      const name = offer?.label || offer?.title || offer?.id;
      return typeof name === "string" ? name.trim() : "";
    }).filter(Boolean))]
    : [];
  const notes = ["error", "expired", "unknown"].includes(status)
    ? [promotion?.reason, promotion?.stale && "上次结果已过期"].filter(Boolean)
    : [];

  return {
    status,
    label,
    names: names.slice(0, 2),
    remaining: Math.max(0, names.length - 2),
    title: names.length ? `优惠：${names.join(" · ")}`
      : notes.length ? `${label}：${notes.join(" · ")}` : "",
  };
}
