import assert from "node:assert/strict";
import test from "node:test";
import { createPromotionService } from "../src/console/application/promotion-service.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { publicJob } from "../src/console/domain/job-view.mjs";
import { matchesPromotion, promotionResultKey } from "../shared/promotion-contract.mjs";

const principal = { scope: "key:one", kind: "key", maxConcurrency: 2 };
const at = "2026-12-15T01:00:00.000Z";
const payload = () => ({
  accounts: { accounts: {
    personal: {
      account: { id: "personal", structure: "personal", name: "个人空间" },
      eligible_promo_campaigns: {
        plus: { id: "trial-one", metadata: { title: "试用活动" } },
        annual: { id: "discount-one", metadata: { title: "订阅折扣" } },
      },
      eligible_offers: [{ id: "ignored", metadata: { title: "其他字段" } }],
    },
    other: {
      account: { id: "other" },
      eligible_promo_campaigns: [{ id: "foreign", metadata: { title: "其他空间" } }],
    },
  } },
});
const job = (id, mode = "web", scope = principal.scope) => ({
  id, scope, email: `${id}@example.test`, status: "completed",
  authorizationMode: mode, resultAuthorizationMode: mode, resultSaved: true,
  resultOperationId: `operation-${id}`, completedAt: at, createdAt: at,
  outputPath: `/fixture/${id}.json`, workspaceId: "personal", workspaces: [],
});

function fixture(t, { check = async () => payload(), save = async () => {}, shared = false } = {}) {
  const rows = new Map([job("web"), job("second"), job("oauth", "oauth"), job("foreign", "web", "key:other")]
    .map((value) => [value.id, structuredClone(value)]));
  const locks = createJobLocks();
  const writes = [];
  let allowed = true;
  let calls = 0;
  const tasks = {
    async get(id, owner) {
      const value = rows.get(id);
      if (!value || value.scope !== owner.scope) throw Object.assign(new Error("任务不存在"), { status: 404 });
      return shared ? value : structuredClone(value);
    },
    withLock: locks.run,
    present: publicJob,
    forPrincipal(owner) {
      return { resolveForUpload: async (ids) => {
        if (!Array.isArray(ids) || !ids.length) throw Object.assign(new Error("请选择账号"), { status: 400 });
        return Promise.all([...new Set(ids)].map((id) => tasks.get(id, owner)));
      } };
    },
  };
  const persistence = {
    async saveMetadata(value) {
      if (!rows.has(value.id)) throw Object.assign(new Error("任务不存在"), { status: 404 });
      await save(value);
      rows.set(value.id, structuredClone(value));
      writes.push(structuredClone(value));
    },
    async get(id, scope) { return rows.get(id)?.scope === scope ? structuredClone(rows.get(id)) : null; },
    async query() { return { jobs: [...rows.values()].filter((value) => value.promotion?.status === "checking").map(publicJob) }; },
  };
  const service = createPromotionService({
    tasks, persistence,
    outcomes: { async readValidated(value) {
      return { data: { type: "chatgpt-web-session", session: { accessToken: `AT-${value.id}` },
        credentials: { access_token: `AT-${value.id}`, workspace_id: "personal" },
        cookies: [{ name: "session", value: "PRIVATE_COOKIE" }] } };
    } },
    access: {
      require() { if (!allowed) throw Object.assign(new Error("module denied"), { status: 403 }); },
      async checkScope() { if (!allowed) throw Object.assign(new Error("module denied"), { status: 403 }); return principal; },
      getSettings() { return { integrations: { proxyEnabled: true, proxyUrl: "http://proxy.fixture:8080" } }; },
    },
    admission: { run: ({ operation, signal }) => operation(signal) },
    fingerprints: { select: async () => "chrome146" },
    client: {
      async check(bundle, options) { calls += 1; return check(bundle, options); },
      async close() {},
    },
    now: () => at,
  });
  t.after(() => service.close());
  return { rows, writes, service, persistence, calls: () => calls, revoke: () => { allowed = false; } };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
async function eventually(predicate) {
  for (let count = 0; count < 200; count += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("测试同步条件未满足");
}

test("优惠独立保存当前空间的活动，不改原授权、工作区、订阅或凭据", async (t) => {
  const f = fixture(t);
  const before = structuredClone(f.rows.get("web"));
  const result = await f.service.check("web", principal);
  assert.equal(result.promotion.status, "eligible");
  assert.deepEqual(result.promotion.offers, [
    { key: "id:trial-one", id: "trial-one", label: "试用活动" },
    { key: "id:discount-one", id: "discount-one", label: "订阅折扣" },
  ]);
  assert.equal(result.promotion.checkedAt, at);
  assert.equal(result.job.canCheckPromotions, true);
  const { promotion, ...rest } = f.rows.get("web");
  assert.deepEqual(rest, before);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_COOKIE|AT-web|outputPath|checkId|resultKey/);
  assert.equal(promotion.resultKey, promotionResultKey(before));
  assert.equal(f.calls(), 1);
});

test("任务未记录空间时读取已验证结果中的空间，已知空间缺失时不展示别人的活动", async (t) => {
  const f = fixture(t);
  f.rows.get("web").workspaceId = "";
  assert.deepEqual((await f.service.check("web", principal)).promotion.offers.map(item => item.id),
    ["trial-one", "discount-one"]);
  f.rows.get("second").workspaceId = "not-in-directory";
  const { promotion } = await f.service.check("second", principal);
  assert.equal(promotion.status, "unknown");
  assert.deepEqual(promotion.offers, []);
});

test("失败保留上次活动但标记过期，筛选不会把旧活动算成有效优惠", async (t) => {
  let fail = false;
  const f = fixture(t, { check: async () => {
    if (fail) throw Object.assign(new Error("PRIVATE_COOKIE AT-web"), { code: "promotion_auth_expired" });
    return payload();
  } });
  const success = await f.service.check("web", principal);
  fail = true;
  const failed = await f.service.check("web", principal);
  assert.equal(failed.promotion.status, "expired");
  assert.equal(failed.promotion.stale, true);
  assert.deepEqual(failed.promotion.offers, success.promotion.offers);
  assert.equal(failed.promotion.checkedAt, at);
  assert.equal(matchesPromotion(failed.promotion, { promotionOffer: "id:trial-one" }), false);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_COOKIE|AT-web/);
});

test("取消恢复旧事实，重复检测返回409，迟到成功不会写回", async (t) => {
  const gate = deferred();
  const f = fixture(t, { check: async () => gate.promise });
  const controller = new AbortController();
  const pending = f.service.check("web", principal, { signal: controller.signal });
  await eventually(() => f.calls() === 1);
  await assert.rejects(f.service.check("web", principal), { status: 409 });
  assert.equal(f.rows.get("web").promotion.status, "checking");
  controller.abort();
  gate.resolve(payload());
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(f.rows.get("web").promotion, undefined);
});

test("检测期间换授权或删除任务不被旧快照覆盖；撤权后不发布结果", async (t) => {
  for (const action of ["replace", "delete", "revoke"]) {
    const gate = deferred();
    const f = fixture(t, { check: async () => gate.promise });
    const pending = f.service.check("web", principal);
    await eventually(() => f.calls() === 1);
    if (action === "replace") {
      const current = f.rows.get("web");
      current.resultOperationId = "new-operation";
      current.status = "completed";
      current.prompt = "new result";
    } else if (action === "delete") f.rows.delete("web");
    else f.revoke();
    gate.resolve(payload());
    await assert.rejects(pending, (failure) => [403, 404, 409].includes(failure.status));
    if (action === "replace") assert.equal(f.rows.get("web").resultOperationId, "new-operation");
    if (action === "delete") assert.equal(f.rows.has("web"), false);
    if (action === "revoke") assert.equal(f.rows.get("web").promotion, undefined);
  }
});

test("批量逐账号返回结果、保序并控制并发，越权在请求上游前整批阻止", async (t) => {
  let active = 0;
  let peak = 0;
  const f = fixture(t, { check: async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    return payload();
  } });
  await assert.rejects(f.service.batch(["web", "foreign"], principal), { status: 404 });
  assert.equal(f.calls(), 0);
  const result = await f.service.batch(["second", "oauth", "web"], principal);
  assert.deepEqual(result.results.map(({ id }) => id), ["second", "oauth", "web"]);
  assert.equal(result.succeeded, 2);
  assert.equal(result.unsupported, 1);
  assert.equal(result.failed, 0);
  assert.ok(peak <= principal.maxConcurrency);
  assert.equal(f.calls(), 2);
});

test("启动恢复异常中断的 checking，不会让历史账号永久显示检测中", async (t) => {
  const f = fixture(t);
  const value = f.rows.get("web");
  const previous = { status: "none", offers: [], checkedAt: at, resultKey: promotionResultKey(value) };
  value.promotion = { status: "checking", previousResult: previous, resultKey: previous.resultKey };
  await f.service.recover();
  assert.deepEqual(f.rows.get("web").promotion, previous);
});

test("保存检测中失败时回滚共享缓存，不留下 checking，也不调用上游", async (t) => {
  const f = fixture(t, {
    shared: true,
    save: async () => { throw new Error("fixture storage failed"); },
  });
  await assert.rejects(f.service.check("web", principal), /fixture storage failed/);
  assert.equal(f.rows.get("web").promotion, undefined);
  assert.equal(f.calls(), 0);
});

test("发布优惠失败时回滚共享缓存并恢复旧结果，后续可重新检测", async (t) => {
  let fail = true;
  const f = fixture(t, {
    shared: true,
    save: async (value) => {
      if (fail && value.promotion?.status === "eligible") throw new Error("fixture publish failed");
    },
  });
  await assert.rejects(f.service.check("web", principal), /fixture publish failed/);
  assert.equal(f.rows.get("web").promotion, undefined);
  fail = false;
  assert.equal((await f.service.check("web", principal)).promotion.status, "eligible");
});

test("关闭会取消在途检测并恢复旧事实，重复关闭幂等", async (t) => {
  const f = fixture(t, { check: async (_bundle, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) });
  const pending = f.service.check("web", principal);
  await eventually(() => f.calls() === 1);
  const rejected = assert.rejects(pending, { name: "AbortError" });
  const closing = f.service.close();
  assert.strictEqual(closing, f.service.close());
  await Promise.all([closing, rejected]);
  assert.equal(f.rows.get("web").promotion, undefined);
  await assert.rejects(f.service.check("web", principal), { status: 503 });
});

test("恢复无法前进的损坏投影会明确失败，不无限读取同一页", async (t) => {
  const f = fixture(t);
  f.persistence.query = async () => ({ jobs: [publicJob(f.rows.get("web"))] });
  await assert.rejects(f.service.recover(), { code: "promotion_recovery_failed" });
});
