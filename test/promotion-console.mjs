import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMOTION_STATUSES,
  canCheckPromotions,
  matchesPromotion,
  normalizePromotionFilters,
  promotionForJob,
  promotionResultKey,
} from "../shared/promotion-contract.mjs";
import {
  selectionCapabilities,
  promotionForJob as publicPromotionForJob,
} from "../web/src/authorization-console/model/jobs.mjs";
import { summarizePromotion } from "../web/src/lib/promotion-summary.mjs";

const webJob = (overrides = {}) => ({
  id: "web-1",
  email: "web@example.test",
  status: "completed",
  canDownload: true,
  resultSaved: true,
  authorizationMode: "web",
  resultAuthorizationMode: "web",
  completedAt: "2026-12-14T00:00:00.000Z",
  ...overrides,
});

test("优惠检测只对已完成 Web 结果开放，OAuth 结果不开放", () => {
  assert.equal(canCheckPromotions(webJob()), true);
  assert.equal(canCheckPromotions(webJob({ status: "working" })), false);
  assert.equal(canCheckPromotions(webJob({ resultAuthorizationMode: "oauth" })), false);
  assert.equal(canCheckPromotions(webJob({ resultSaved: false, canDownload: false })), false);
});

test("跨页选择的批量能力要求所有选中任务都能检测优惠", () => {
  const selected = new Set(["web-1", "web-2"]);
  const allWeb = selectionCapabilities([
    webJob(),
    webJob({ id: "web-2", email: "two@example.test" }),
  ], selected);
  assert.equal(allWeb.canCheckPromotions, true);
  const mixed = selectionCapabilities([
    webJob(),
    webJob({ id: "oauth-1", authorizationMode: "oauth", resultAuthorizationMode: "oauth" }),
  ], new Set(["web-1", "oauth-1"]));
  assert.equal(mixed.canCheckPromotions, false);
});

test("是否有优惠仅展示全部、有优惠、无优惠；内部状态不归入无优惠", () => {
  assert.deepEqual(PROMOTION_STATUSES, [
    { value: "", label: "全部" },
    { value: "eligible", label: "有优惠" },
    { value: "none", label: "无优惠" },
  ]);
  assert.deepEqual(normalizePromotionFilters(), { promotionStatus: "", promotionOffer: "" });
  assert.throws(() => normalizePromotionFilters({ promotionType: "trial" }), { status: 400 });
  for (const status of ["not_checked", "checking", "unknown", "expired", "unsupported", "error"]) {
    assert.equal(matchesPromotion({ status }, {}), true);
    assert.equal(matchesPromotion({ status }, { promotionStatus: "none" }), false);
    assert.equal(matchesPromotion({ status }, { promotionStatus: "eligible" }), false);
  }
  assert.equal(matchesPromotion({ status: "none" }, { promotionStatus: "none" }), true);
});

test("活动筛选只命中有效的 eligible 结果，错误结果保留 stale 标记", () => {
  const promotion = {
    status: "eligible",
    checkedAt: "2026-12-14T00:00:00.000Z",
    offers: [{ key: "id:trial", id: "trial", label: "试用活动" }],
  };
  assert.equal(matchesPromotion(promotion, { promotionOffer: "id:trial" }), true);
  assert.equal(matchesPromotion(promotion, { promotionStatus: "eligible", promotionOffer: "id:trial" }), true);
  assert.equal(matchesPromotion(promotion, { promotionStatus: "none", promotionOffer: "id:trial" }), false);
  assert.equal(matchesPromotion(promotion, { promotionOffer: "id:missing" }), false);
  assert.equal(matchesPromotion({ ...promotion, stale: true }, { promotionStatus: "eligible" }), false);
  assert.equal(matchesPromotion({ ...promotion, stale: true }, { promotionOffer: "id:trial" }), false);
  const failed = promotionForJob({
    ...webJob(),
    promotion: {
      ...promotion,
      status: "error",
      stale: true,
      resultKey: promotionResultKey(webJob()),
    },
  });
  assert.equal(failed.status, "error");
  assert.equal(failed.stale, true);
  assert.equal(matchesPromotion(failed, { promotionOffer: "id:trial" }), false);
});

test("旧版跨空间快照和已更换授权的活动失效，检测中的快照仍可恢复", () => {
  const job = webJob();
  const saved = {
    status: "eligible", coverage: "returned_workspaces", resultKey: promotionResultKey(job),
    offers: [{ key: "id:legacy", id: "legacy", label: "其他空间活动" }],
  };
  for (const promotion of [saved, { ...saved, coverage: undefined, resultKey: "changed" }]) {
    const current = promotionForJob({ ...job, promotion });
    assert.equal(current.status, "not_checked");
    assert.deepEqual(current.offers, []);
    assert.equal(matchesPromotion(current, { promotionOffer: "id:legacy" }), false);
  }
  assert.equal(promotionForJob({ ...job, promotion: { ...saved, status: "checking" } }).status, "checking");
});

test("界面直接展示服务端公开优惠投影，不要求内部 resultKey", () => {
  const promotion = {
    status: "eligible", checkedAt: "2026-12-14T00:00:00.000Z",
    offers: [{ key: "id:trial", id: "trial", label: "试用活动" }],
  };
  const job = webJob({ promotion });
  assert.equal(publicPromotionForJob(job), promotion);
  assert.equal(publicPromotionForJob(webJob()).status, "not_checked");
});

test("优惠摘要最多展示两个不同名称，其余名称计数并保留完整提示", () => {
  const promotion = {
    status: "eligible",
    offers: [
      { id: "trial", label: "14 天试用" },
      { id: "duplicate", label: " 14 天试用 " },
      { id: "annual", label: "年度折扣" },
      { id: "member", title: "会员活动" },
      null,
    ],
  };
  assert.deepEqual(summarizePromotion(promotion), {
    status: "eligible", label: "有优惠", names: ["14 天试用", "年度折扣"],
    remaining: 1, title: "优惠：14 天试用 · 年度折扣 · 会员活动",
  });
  assert.equal(promotion.offers.length, 5, "摘要只改变展示，不影响具体优惠筛选");
});

test("优惠摘要区分无优惠和未检测，不把过期活动名称显示成有效结果", () => {
  for (const promotion of [
    undefined, { status: "not_checked" }, { status: "unsupported" },
    { status: "eligible", stale: true }, { status: "eligible", coverage: "returned_workspaces" },
  ]) assert.equal(summarizePromotion(promotion), null);
  assert.equal(summarizePromotion({ status: "none" }).label, "无优惠");
  assert.equal(summarizePromotion(undefined, true).label, "检测中");
  const failed = summarizePromotion({
    status: "error", stale: true, reason: "优惠查询超时",
    offers: [{ id: "expired", label: "旧活动名称" }],
  });
  assert.deepEqual(failed.names, []);
  assert.equal(failed.title, "检测失败：优惠查询超时 · 上次结果已过期");
});
