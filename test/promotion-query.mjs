import assert from "node:assert/strict";
import test from "node:test";

import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

function viewFor(promotion) {
  return {
    id: "view-id",
    email: "fixture@example.test",
    status: "completed",
    resultSaved: true,
    authorizationMode: "web",
    resultAuthorizationMode: "web",
    promotion,
  };
}

async function insertJob(database, {
  id, scope = "key:fixture", email, promotion, status = "completed",
}) {
  const createdAt = `2026-12-15T00:00:${String(Number(id.replace(/\D/g, "")) % 60).padStart(2, "0")}.000Z`;
  await database.query(
    `INSERT INTO app_jobs
       (id,scope,email,status,created_at,updated_at,payload,view,selection)
     VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
    [id, scope, email, status, createdAt, "{}", JSON.stringify(viewFor(promotion)), "{}"],
  );
}

test("优惠筛选在数据库分页前执行，并返回动态选项", async (t) => {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite" });
  const { database } = fixture;
  const store = createJobRecordStore({ database });
  const eligibleTrial = {
    status: "eligible",
    offers: [{ key: "trial-a", label: "14 天试用" }],
  };
  const eligibleDiscount = {
    status: "eligible",
    offers: [{ key: "discount-a", label: "年度折扣" }],
  };
  const eligibleBoth = {
    status: "eligible",
    offers: [...eligibleTrial.offers, ...eligibleDiscount.offers],
  };
  const statuses = [
    eligibleTrial, eligibleDiscount, eligibleBoth,
    { status: "none", offers: [] },
    { status: "unknown", offers: [] },
    { status: "error", offers: [] },
    {},
  ];
  for (let index = 0; index < 25; index += 1) {
    await insertJob(database, {
      id: `job-${index + 1}`,
      email: `user-${index + 1}@example.test`,
      promotion: statuses[index % statuses.length],
    });
  }
  await insertJob(database, {
    id: "other-scope",
    scope: "key:other",
    email: "other@example.test",
    promotion: eligibleTrial,
  });

  const eligible = await store.query("key:fixture", 1, null, { promotionStatus: "eligible" });
  assert.equal(eligible.pagination.total, 12);
  assert.equal(eligible.rows.every((row) => row.view.promotion.status === "eligible"), true);
  const none = await store.query("key:fixture", 1, null, { promotionStatus: "none" });
  assert.equal(none.pagination.total, 4);
  assert.equal(none.rows.every((row) => row.view.promotion.status === "none"), true);

  const sameOffer = await store.query("key:fixture", 1, null, {
    promotionStatus: "none",
    promotionOffer: "discount-a",
  });
  assert.equal(sameOffer.pagination.total, 0);

  const offer = await store.query("key:fixture", 1, null, {
    promotionOffer: "trial-a",
    includePromotionOptions: true,
  });
  assert.equal(offer.pagination.total, 8);
  assert.ok(offer.rows.every((row) => row.view.promotion.offers.some(item => item.key === "trial-a")));
  assert.deepEqual(Object.keys(offer.promotionOptions), ["offers"]);
  assert.equal(offer.promotionOptions.offers.find((item) => item.value === "trial-a").count, 8);
  assert.equal(offer.promotionOptions.offers.find((item) => item.value === "discount-a").count, 8);

  const injection = await store.query("key:fixture", 1, null, {
    promotionOffer: "trial-a' OR 1=1 --",
  });
  assert.equal(injection.pagination.total, 0);
});

test("旧跨空间结果和失效活动不参与筛选、勾选和下拉统计；检测中仍能恢复", async (t) => {
  const { database } = await createDatabaseFixture(t, { driver: "sqlite" });
  const store = createJobRecordStore({ database });
  const legacy = { coverage: "returned_workspaces" };
  const offers = [{ key: "id:old", id: "old", label: "已过期活动" }];
  const entries = [
    { ...legacy, status: "eligible", offers },
    { ...legacy, status: "none" },
    { status: "eligible", stale: true, offers },
    { status: "none", stale: true },
    { ...legacy, status: "checking", stale: true, offers },
  ];
  for (const [index, promotion] of entries.entries()) {
    await insertJob(database, { id: `old-${index}`, email: `old-${index}@example.test`, promotion });
  }
  for (const filter of [{ promotionStatus: "eligible" }, { promotionStatus: "none" }, { promotionOffer: "id:old" }]) {
    const result = await store.query("key:fixture", 1, null, { ...filter, includePromotionOptions: true });
    assert.equal(result.pagination.total, 0);
    assert.deepEqual(result.promotionOptions, { offers: [] });
    assert.deepEqual((await store.selection("key:fixture", null, null, filter)).rows, []);
  }
  assert.equal((await store.query("key:fixture", 1, null, { promotionStatus: "checking" })).pagination.total, 1);
});

test("优惠筛选支持邮箱和基础条件组合，且选择接口保持兼容", async (t) => {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite" });
  const { database } = fixture;
  const store = createJobRecordStore({ database });
  await insertJob(database, {
    id: "combo-1",
    email: "match@example.test",
    promotion: {
      status: "eligible",
      offers: [{ key: "trial-a", label: "试用" }],
    },
  });
  await insertJob(database, {
    id: "combo-2",
    email: "other@example.test",
    promotion: {
      status: "eligible",
      offers: [{ key: "trial-a", label: "试用" }],
    },
  });
  const result = await store.query("key:fixture", 1, ["match@example.test"], {
    search: "match",
    promotionStatus: "eligible",
  });
  assert.equal(result.pagination.total, 1);
  assert.equal(result.rows[0].email, "match@example.test");
  const selected = await store.selection("key:fixture", null, ["match@example.test"], {
    promotionStatus: "eligible",
  });
  assert.equal(selected.rows.length, 1);
  assert.equal(selected.rows[0].email, "match@example.test");
});

test("畸形 offers 数组条目不破坏数据库筛选或统计", async (t) => {
  const { database } = await createDatabaseFixture(t, { driver: "sqlite" });
  const store = createJobRecordStore({ database });
  await insertJob(database, {
    id: "malformed-1", email: "malformed@example.test",
    promotion: {
      status: "eligible",
      offers: ["not-json", true, null, 42, { key: "valid", label: "有效活动" }],
    },
  });
  const result = await store.query("key:fixture", 1, null, {
    promotionOffer: "valid", includePromotionOptions: true,
  });
  assert.equal(result.pagination.total, 1);
  assert.deepEqual(result.promotionOptions.offers, [{ value: "valid", label: "有效活动", count: 1 }]);
});

test("普通分页不计算优惠选项，开启时由 SQL 按账号聚合而非读取全部 view", async (t) => {
  const { database } = await createDatabaseFixture(t, { driver: "sqlite" });
  const queries = [];
  const store = createJobRecordStore({ database: {
    kind: database.kind,
    query(sql, params) { queries.push(sql); return database.query(sql, params); },
    transaction: database.transaction.bind(database),
  } });
  await store.query("key:fixture");
  assert.equal(queries.length, 2);
  await store.query("key:fixture", 1, null, { includePromotionOptions: true });
  assert.equal(queries.some((sql) => /COUNT\s*\(\s*DISTINCT\s+id\s*\)/i.test(sql)), true);
  assert.equal(queries.some((sql) => /SELECT id,\s*view\s+FROM app_jobs/i.test(sql)
    && !/WITH\s+eligible/i.test(sql)), false);
});

test("旧版 OAuth 已完成结果缺少优惠投影时归为需要 Web 授权，而非未检测", async (t) => {
  const { database } = await createDatabaseFixture(t, { driver: "sqlite" });
  const store = createJobRecordStore({ database });
  await insertJob(database, { id: "legacy-1", email: "oauth-legacy@example.test" });
  await database.query("UPDATE app_jobs SET view=$1 WHERE id=$2", [
    JSON.stringify({ authorizationMode: "oauth", canDownload: true }), "legacy-1",
  ]);
  const result = await store.query("key:fixture", 1, null, {
    promotionStatus: "unsupported", includePromotionOptions: true,
  });
  assert.equal(result.pagination.total, 1);
  assert.deepEqual(result.promotionOptions, { offers: [] });
});
