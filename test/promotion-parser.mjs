import assert from "node:assert/strict";
import test from "node:test";
import { parsePromotionDirectory } from "../src/console/domain/promotions.mjs";

const response = (accounts) => ({ accounts: { accounts } });
const entry = (id, campaigns) => ({ account: { id }, eligible_promo_campaigns: campaigns });
const parse = (campaigns, options) => parsePromotionDirectory(response({ personal: entry("ws", campaigns) }), options);
const offer = (id, label = id) => ({ key: `id:${id}`, id, label });

test("只取当前空间的 eligible_promo_campaigns，不合并其他空间或 eligible_offers", () => {
  const checkedAt = "2026-12-14T00:00:00.000Z";
  const directory = response({
    personal: {
      ...entry("ws-personal", { plus: { id: "trial-14", metadata: { title: "试用 14 天" } } }),
      eligible_offers: [{ id: "annual-25", metadata: { title: "年度优惠" } }],
    },
    team: entry("ws-team", { team: { id: "team-offer", metadata: { title: "团队活动" } } }),
    empty: { ...entry("ws-empty", {}), eligible_offers: [{ id: "other" }] },
  });
  const result = parsePromotionDirectory(directory, { workspaceId: "ws-personal", checkedAt });
  assert.equal(result.status, "eligible");
  assert.equal(result.checkedAt, checkedAt);
  assert.deepEqual(result.offers, [offer("trial-14", "试用 14 天")]);
  const empty = parsePromotionDirectory(directory, { workspaceId: "ws-empty" });
  assert.equal(empty.status, "none");
  assert.deepEqual(empty.offers, []);
});

test("无身份时只接受唯一非 default 候选；已知身份不回退到其他空间", () => {
  const one = entry("ws-a", { id: "trial" });
  const fallback = entry("ws-default", { id: "should-not-appear" });
  assert.deepEqual(parsePromotionDirectory(response({ default: fallback, one })).offers, [offer("trial")]);
  for (const [payload, workspaceId] of [
    [{}, ""],
    [response({}), ""],
    [response({ default: fallback }), ""],
    [response({ default: fallback, one }), "ws-default"],
    [response({ one }), "ws-b"],
    [response({ one, two: entry("ws-b", {}) }), ""],
    [response({ one, duplicate: one }), "ws-a"],
    [response({ one: { ...one, workspace_id: "ws-b" } }), "ws-a"],
    [response({ "ws-b": one }), "ws-b"],
  ]) {
    const result = parsePromotionDirectory(payload, { workspaceId });
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.offers, []);
  }
});

test("直接按目录键或列表条目中的工作区标识定位", () => {
  const direct = { accounts: { "ws-a": { eligible_promo_campaigns: { id: "trial" } } } };
  const list = { accounts: [{ workspace_id: "ws-a", eligible_promo_campaigns: { id: "trial" } }, entry("ws-b", {})] };
  for (const payload of [direct, list]) {
    assert.deepEqual(parsePromotionDirectory(payload, { workspaceId: "ws-a" }).offers, [offer("trial")]);
  }
});

test("单条、列表和产品分组兼容多种 ID；展示名优先活动元数据", () => {
  assert.deepEqual(parse({
    promo_id: "a", title: "原始标题", metadata: { promotion_type_label: "首选名称", title: "备用" },
  }).offers, [offer("a", "首选名称")]);
  assert.deepEqual(parse([
    { campaign_id: "b", name: "活动 B", status: "eligible" },
    { metadata: { id: "c", title: "活动 C", status: "discount" } },
    { metadata: { promo_id: "d", name: "活动 D" } },
    { metadata: { campaign_id: "e" } },
  ]).offers, [offer("b", "活动 B"), offer("c", "活动 C"), offer("d", "活动 D"), offer("e")]);
  assert.deepEqual(parse({
    plus: ["string-id", { id: "second", label: "活动二" }],
    pro: { metadata: { title: "专业版活动" } },
  }).offers, [offer("string-id"), offer("second", "活动二"), offer("pro", "专业版活动")]);
});

test("按活动 ID 去重并补齐首条缺失的名称，不覆盖已有名称或改变顺序", () => {
  const result = parse({
    plus: [{ id: "same" }, { id: "other", title: "独立活动" }],
    pro: [{ id: "same", metadata: { title: "补齐活动" } }, { id: "same", title: "后续名称" }],
  });
  assert.deepEqual(result.offers, [offer("same", "补齐活动"), offer("other", "独立活动")]);
});

test("拒绝或未确认的活动不进入结果，明确有效的活动仍保留", () => {
  const rejected = [
    { id: "one", eligible: false },
    { id: "two", metadata: { eligible: false } },
    { id: "three", status: "ineligible" },
  ];
  assert.equal(parse(rejected).status, "none");
  const uncertain = [{ id: "four", status: "unknown" }, { id: "five", metadata: { status: "error" } }];
  assert.equal(parse([...rejected, ...uncertain]).status, "unknown");
  const result = parse([...rejected, ...uncertain, { id: "ok", eligible: true }]);
  assert.equal(result.status, "eligible");
  assert.deepEqual(result.offers, [offer("ok")]);
});

test("同一 ID 的明确拒绝覆盖无状态记录，不受两者顺序影响", () => {
  const implicit = { id: "same", title: "被否决的活动" };
  for (const denial of [
    { campaign_id: "same", status: "ineligible" },
    { promo_id: "same", eligible: false },
    { metadata: { id: "same", eligible: false } },
  ]) {
    for (const pair of [[implicit, denial], [denial, implicit]]) {
      const result = parse(pair);
      assert.equal(result.status, "none");
      assert.deepEqual(result.offers, []);
      assert.deepEqual(parse([...pair, { id: "another" }]).offers, [offer("another")]);
    }
  }
});

test("描述、折扣比例和深层嵌套字段不独立构成活动", () => {
  for (const value of [
    { description: "免费试用", discount_percentage: 100 },
    { metadata: { discount: { percentage: 25 } } },
    { plus: { metadata: { description: "优惠", discount: { percentage: 25 } } } },
    { plus: { details: { nested: { id: "deep", title: "深层活动" } } } },
    { id: "", metadata: {} },
    { metadata: {} },
  ]) {
    const result = parse(value);
    assert.deepEqual(result.offers, []);
    assert.notEqual(result.status, "eligible");
  }
});

test("免费账号缺字段与明确空活动区分，付费或有付费历史不覆盖有效活动", () => {
  for (const empty of [{}, [], null]) assert.equal(parse(empty).status, "none");
  const missing = (account) => parsePromotionDirectory(response({ personal: account }));
  assert.equal(missing({ account: { plan_type: "free" }, eligible_offers: ["other"] }).status, "unknown");
  for (const account of [{ account: { plan_type: "plus" } }, { has_previously_paid_subscription: true }]) {
    assert.equal(missing(account).status, "none");
    assert.deepEqual(missing({ ...account, eligible_promo_campaigns: { id: "active" } }).offers, [offer("active")]);
  }
});

test("畸形活动目录及错误资格类型不算有效优惠", () => {
  for (const value of [
    true, 42, "campaign-id",
    { id: "wrong", eligible: "false" },
    { id: "wrong", eligible: null },
    { id: "wrong", metadata: { eligible: "false" } },
    { id: "wrong", metadata: { eligible: null } },
  ]) {
    const result = parse(value);
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.offers, []);
  }
});

test("先脱敏再清洗和截断；不输出原始活动、空间或额外字段", () => {
  const secret = "SECRET-TOKEN";
  const spaced = "COOKIE\tSECRET  VALUE";
  const result = parse([
    { id: `x-${secret}`, metadata: { title: `${"x".repeat(495)}${secret}`, description: "raw-metadata" } },
    { id: "spaced", metadata: { title: `  前缀\n${spaced}\u0000后缀` } },
  ], { secrets: [secret, spaced] });
  assert.deepEqual(result.offers, [
    offer("x-[已隐藏]", `${"x".repeat(495)}[已隐藏]`),
    offer("spaced", "前缀 [已隐藏] 后缀"),
  ]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|COOKIE|VALUE|raw-metadata/);
  assert.equal(parse({ id: "length", title: "x".repeat(600) }).offers[0].label.length, 500);
});

test("500 个活动和 5000 条记录恰好可处理，超限不返回不完整的筛选数据", () => {
  const offers = Array.from({ length: 500 }, (_, index) => ({ id: `offer-${index}` }));
  assert.equal(parse(offers).offers.length, 500);
  const rejected = Array.from({ length: 4_999 }, () => ({ eligible: false }));
  assert.deepEqual(parse([...rejected, { id: "last" }]).offers, [offer("last")]);
  for (const campaigns of [
    [...offers, { id: "overflow" }],
    { first: [{ id: "first" }, ...rejected], second: [{ id: "overflow" }] },
  ]) {
    const result = parse(campaigns);
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.offers, []);
  }
});
