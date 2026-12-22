import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const protocolScript = path.resolve(import.meta.dirname, "mock-authorization-mode-protocol.mjs");

function directory(email, mode = "eligible") {
  return { accounts: { accounts: {
    "workspace-a": {
      account: { id: "workspace-a", structure: "personal", name: "个人空间" },
      ...(mode === "unknown" ? {} : {
        eligible_promo_campaigns: mode === "none" ? {} : {
          plus: { id: "fixture-trial", metadata: { title: `${email} 试用`, promotion_type: "free_trial" } },
          annual: { id: "fixture-discount", status: "discount", metadata: { title: "折扣活动" } },
        },
        eligible_offers: [{ id: "excluded", metadata: { title: "不计入活动" } }],
      }),
    },
    "workspace-other": { eligible_promo_campaigns: [{ id: "another-workspace" }] },
  } } };
}

async function fixture(t) {
  const webRoot = await fs.mkdtemp(path.join(os.tmpdir(), "promotion-api-web-"));
  await fs.mkdir(path.join(webRoot, "dist"));
  await fs.writeFile(path.join(webRoot, "dist", "index.html"), "<html><body>API fixture</body></html>");
  const modes = new Map();
  const calls = [];
  const value = await createAdminFixture({
    databaseDriver: "sqlite", authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    webRoot, protocolScript,
    promotionClient: {
      async check(bundle, { signal, proxyUrl }) {
        signal.throwIfAborted();
        assert.ok(proxyUrl.includes("proxy.fixture"));
        const email = bundle.credentials.email;
        calls.push(email);
        if (modes.get(email) === "expired") {
          throw Object.assign(new Error(`${bundle.credentials.access_token} PRIVATE_UPSTREAM_BODY`),
            { code: "promotion_auth_expired" });
        }
        return directory(email, modes.get(email));
      },
      async close() {},
    },
  });
  t.after(async () => {
    try { await value.close(); }
    finally {
      const relative = path.relative(os.tmpdir(), webRoot);
      assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
      await fs.rm(webRoot, { recursive: true, force: true });
    }
  });
  const admin = value.client();
  assert.equal((await admin.login()).status, 200);
  async function create(email, authorizationMode = "web") {
    const response = await admin.request("/api/jobs", {
      email, authorizationMode, password: "FIXTURE_PASSWORD",
    });
    assert.equal(response.status, 201, JSON.stringify(response.data));
    for (let count = 0; count < 500; count += 1) {
      const current = await admin.request(`/api/jobs/${response.data.job.id}`);
      if (current.data.job.status === "completed") return current.data.job;
      assert.notEqual(current.data.job.status, "failed", JSON.stringify(current.data));
      await delay(10);
    }
    assert.fail("本地授权夹具未结束");
  }
  return { value, admin, modes, calls, create };
}

test("真实HTTP检测、筛选与重启持久化，授权原始结果不被修改", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const withOffer = await f.create("promotion-one@example.test");
  const none = await f.create("promotion-none@example.test");
  const unknown = await f.create("promotion-unknown@example.test");
  const oauth = await f.create("promotion-oauth@example.test", "oauth");
  const unchecked = await f.create("promotion-unchecked@example.test");
  const before = (await f.admin.request(`/api/jobs/${withOffer.id}/download`)).data;
  f.modes.set(none.email, "none");
  f.modes.set(unknown.email, "unknown");

  const single = await f.admin.request(`/api/jobs/${withOffer.id}/promotions/check`, {});
  assert.equal(single.status, 200, JSON.stringify(single.data));
  assert.equal(single.data.promotion.status, "eligible");
  assert.deepEqual(single.data.promotion.offers.map(item => item.id), ["fixture-trial", "fixture-discount"]);
  const batch = await f.admin.request("/api/jobs/promotions/check-batch", {
    ids: [none.id, oauth.id, unknown.id],
  });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  assert.deepEqual(batch.data.results.map(({ promotion }) => promotion.status), ["none", "unsupported", "unknown"]);
  assert.equal(batch.data.unsupported, 1);

  const query = async (filters) => {
    const response = await f.admin.request("/api/jobs/query", { page: 1, ...filters });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  };
  assert.deepEqual((await query({ promotionStatus: "eligible" })).jobs.map(({ id }) => id), [withOffer.id]);
  assert.deepEqual((await query({ promotionStatus: "none" })).jobs.map(({ id }) => id), [none.id]);
  assert.deepEqual((await query({ promotionStatus: "not_checked" })).jobs.map(({ id }) => id), [unchecked.id]);
  assert.deepEqual((await query({ promotionStatus: "unknown" })).jobs.map(({ id }) => id), [unknown.id]);
  const offer = single.data.promotion.offers.find(({ id }) => id === "fixture-trial");
  const trialQuery = await query({ search: "promotion-one@", promotionOffer: offer.key });
  assert.equal(trialQuery.pagination.total, 1);
  assert.ok(trialQuery.promotionOptions.offers.some(({ value, count }) => value === offer.key && count === 1),
    JSON.stringify(trialQuery.promotionOptions));
  const selections = await f.admin.request("/api/jobs/selection", {
    promotionStatus: "eligible", promotionOffer: offer.key,
  });
  assert.deepEqual(selections.data.selection.map(({ id }) => id), [withOffer.id]);
  assert.deepEqual((await f.admin.request(`/api/jobs/${withOffer.id}/download`)).data, before);
  assert.equal(f.calls.length, 3, "分页筛选与读取不发起检测");

  await f.value.restart();
  await f.admin.login();
  const restored = (await f.admin.request(`/api/jobs/${withOffer.id}`)).data.job;
  assert.equal(restored.promotion.status, "eligible");
  assert.equal(restored.promotion.offers.length, 2);
  assert.deepEqual((await f.admin.request(`/api/jobs/${withOffer.id}/download`)).data, before);
  f.modes.set(withOffer.email, "expired");
  const expired = await f.admin.request(`/api/jobs/${withOffer.id}/promotions/check`, {});
  assert.equal(expired.status, 200);
  assert.equal(expired.data.promotion.status, "expired");
  assert.equal(expired.data.promotion.stale, true);
  assert.equal(expired.data.promotion.offers.length, 2);
  assert.doesNotMatch(JSON.stringify(expired.data), /PRIVATE_UPSTREAM_BODY|fixture\.[A-Za-z0-9_-]+\.signature|fixture-web-cookie/);
  assert.equal((await query({ promotionOffer: offer.key })).pagination.total, 0);
  assert.deepEqual((await f.admin.request(`/api/jobs/${withOffer.id}/download`)).data, before);
});

test("接口校验CSRF与工作区归属，不接受token/任意地址；OAuth不发上游请求", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const web = await f.create("promotion-secure@example.test");
  const oauth = await f.create("promotion-secure-oauth@example.test", "oauth");
  const path = `/api/jobs/${web.id}/promotions/check`;
  assert.equal((await f.admin.request(path, {}, { omitCsrf: true })).status, 403);
  for (const body of [
    { access_token: "PRIVATE" }, { url: "https://other.fixture" }, { scope: "admin:admin" },
  ]) assert.equal((await f.admin.request(path, body)).status, 400);
  assert.equal((await f.admin.request("/api/jobs/promotions/check-batch", { ids: [] })).status, 400);
  assert.equal((await f.admin.request(path, undefined, { method: "GET" })).status, 405);
  const unsupported = await f.admin.request(`/api/jobs/${oauth.id}/promotions/check`, {});
  assert.equal(unsupported.status, 200);
  assert.equal(unsupported.data.promotion.status, "unsupported");
  assert.equal(f.calls.length, 0);

  assert.equal((await f.admin.request("/api/admin/settings", {
    policies: { promotion: "public" },
  }, { method: "PATCH" })).status, 200);
  const guest = f.value.client();
  assert.equal((await guest.guest()).status, 201);
  assert.equal((await guest.request(path, {})).status, 404);
  assert.equal((await guest.request("/api/jobs/promotions/check-batch", { ids: [web.id] })).status, 404);
  assert.equal(f.calls.length, 0);
  for (const filters of [
    { promotionStatus: "wrong" }, { promotionType: "trial" }, { promotionType: ["trial"] },
    { promotionOffer: "\u0000" }, { promotionOffer: "a".repeat(513) },
  ]) assert.equal((await f.admin.request("/api/jobs/query", filters)).status, 400);
});
