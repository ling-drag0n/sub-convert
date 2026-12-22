import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bootstrapConsole } from "../web/src/api/console-client.mjs";
import { createReloginController } from "../web/src/studio/controllers/relogin-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

const offers = [
  { key: "id:trial", id: "trial", label: "试用活动" },
  { key: "id:discount", id: "discount", label: "折扣活动" },
];
const promotion = (status = "eligible") => ({
  status, offers: status === "eligible" ? offers : [],
  checkedAt: "2026-12-14T00:00:00.000Z", reason: "本地检测结果",
});
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});
const gate = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
async function until(predicate) {
  for (let count = 0; count < 100; count += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("本地 UI 状态未按预期收口");
}

async function fixture(t, network = async () => json({ promotion: promotion() })) {
  const fetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    if (url === "/api/bootstrap") return json({
      identity: { kind: "admin", scope: "admin:admin" }, csrf: "fixture-promotion-csrf",
      modules: { authorization: true }, features: { proxyAvailable: true },
    });
    assert.match(url, /^\/api\/jobs\/(?:[^/]+\/promotions\/check|promotions\/check-batch)$/);
    requests.push({ url, body: JSON.parse(options.body), signal: options.signal });
    return network(url, options);
  };
  await bootstrapConsole({ force: true });
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/", pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notices = [];
  let active = false;
  const controller = createReloginController({
    root, elements, lifecycle, accounts,
    operations: {
      isBusy: () => active,
      assertMutationAllowed: () => !active,
      setReloginActive: (value) => { active = value; },
      registerAbortController: () => () => {},
    },
    downloads: { copyText: async () => {}, downloadJson() {} },
    notify: (message, tone) => notices.push({ message, tone }),
  });
  t.after(() => {
    controller.dispose();
    lifecycle.dispose();
    accounts.dispose();
    dom.window.close();
    globalThis.fetch = fetch;
  });
  const state = controller.store.get();
  async function seed(count = 2) {
    await controller.importFiles(Array.from({ length: count }, (_, index) => ({
      name: `account-${index}.json`,
      text: async () => JSON.stringify({
        email: `account-${index}@example.test`, password: "FIXTURE_PASSWORD",
      }),
    })));
    for (const [index, candidate] of state.candidates.entries()) {
      const accessToken = `fixture-at-${index}`;
      state.results.set(candidate.uid, {
        candidate, jobId: `job-${index}`, authorizationMode: "web",
        credential: { access_token: accessToken },
        webSession: {
          type: "chatgpt-web-session", session: { accessToken, user: { email: candidate.email } },
          credentials: { access_token: accessToken }, cookies: [{ name: "session", value: "PRIVATE_COOKIE" }],
        },
      });
      state.jobs.set(candidate.uid, { status: "success" });
    }
    controller.render();
  }
  function click(selector) { root.querySelector(selector).click(); }
  function selectAll() {
    elements.reloginSelectAll.checked = true;
    elements.reloginSelectAll.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  }
  function filter(id, value) {
    const element = root.querySelector(id);
    element.value = value;
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  }
  return { root, elements, controller, state, notices, requests, seed, click, selectAll, filter };
}

test("逐条优惠检测只提交 jobId，保留 Web Session 与复制选择", async (t) => {
  const f = await fixture(t);
  await f.seed(1);
  f.selectAll();
  const result = [...f.state.results.values()][0];
  const original = JSON.stringify(result.webSession);
  f.click('[data-relogin-action="promotions"]');
  await until(() => result.promotion?.status === "eligible" && !f.state.promotionChecking);
  assert.deepEqual(f.requests.map(({ url, body }) => ({ url, body })), [
    { url: "/api/jobs/job-0/promotions/check", body: {} },
  ]);
  assert.equal(result.promotion.offers.length, 2);
  assert.equal(JSON.stringify(result.webSession), original);
  assert.equal(f.state.selected.size, 1);
  assert.equal(f.elements.copyReloginSession.disabled, false);
  assert.doesNotMatch(f.root.textContent, /PRIVATE_COOKIE|fixture-at-/);
});

test("只保留是否有优惠和具体活动，筛选清除选择，全选只作用于可见行", async (t) => {
  const f = await fixture(t);
  await f.seed(4);
  const { reloginPromotionStatus: status, reloginPromotionOffer: activity } = f.elements;
  assert.equal(f.root.querySelectorAll(".relogin-promotion-toolbar select").length, 2);
  assert.deepEqual([...status.options].map(option => option.textContent), ["全部", "有优惠", "无优惠"]);
  assert.equal(activity.disabled, true);
  const results = [...f.state.results.values()];
  results[0].promotion = promotion();
  results[1].promotion = promotion("none");
  results[2].promotion = { ...promotion(), offers: [offers[1]] };
  results[3].promotion = { ...promotion("error"), stale: true, offers: [{ key: "old", label: "历史活动" }] };
  f.controller.render();
  assert.equal(activity.disabled, false);
  assert.deepEqual([...activity.options].map(option => option.value).sort(), ["", "id:discount", "id:trial"]);
  assert.doesNotMatch(f.root.textContent, /历史活动/);
  f.selectAll();
  assert.equal(f.state.selected.size, 4);
  f.filter("#relogin-promotion-status", "eligible");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 2);
  assert.equal(f.state.selected.size, 0);
  f.filter("#relogin-promotion-offer", "id:trial");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 1);
  f.selectAll();
  assert.equal(f.state.selected.size, 1);
  f.filter("#relogin-promotion-status", "none");
  assert.equal(f.state.selected.size, 0);
  assert.equal(activity.value, "");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 1);
  assert.match(f.elements.reloginRows.textContent, /account-1@example\.test/);
  f.filter("#relogin-promotion-offer", "id:discount");
  assert.equal(status.value, "eligible");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 2);
  f.filter("#relogin-promotion-status", "");
  f.filter("#relogin-promotion-offer", "");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 4);
  f.filter("#relogin-promotion-offer", "id:trial");
  assert.equal(status.value, "");
  assert.equal(f.root.querySelectorAll("#relogin-rows tr").length, 1);
  results[0].promotion = promotion("none");
  results[2].promotion = promotion("none");
  f.controller.render();
  assert.equal(activity.disabled, false, "活动已变化时仍能清空");
  f.filter("#relogin-promotion-offer", "");
  assert.equal(activity.disabled, true);
  assert.equal(f.requests.length, 0);
});

test("勾选检测使用批量接口，按逐项状态统计失败而不是 HTTP200 计成功", async (t) => {
  const f = await fixture(t, async () => json({
    results: [
      { id: "job-0", promotion: promotion() },
      { id: "job-1", promotion: { ...promotion("expired"), reason: "Web 登录已失效" } },
    ], succeeded: 1, failed: 1, unsupported: 0,
  }));
  await f.seed();
  f.selectAll();
  f.click("#check-relogin-promotions");
  await until(() => f.requests.length === 1 && !f.state.promotionChecking);
  assert.equal(f.requests[0].url, "/api/jobs/promotions/check-batch");
  assert.deepEqual(f.requests[0].body, { ids: ["job-0", "job-1"] });
  assert.match(f.notices.at(-1).message, /成功 1，失败 1/);
  assert.equal(f.notices.at(-1).tone, "danger");
});

test("取消后恢复旧事实，旧请求收尾不清除新请求的 checking", async (t) => {
  const first = gate();
  const second = gate();
  let calls = 0;
  const f = await fixture(t, () => ++calls === 1 ? first.promise : second.promise);
  await f.seed(1);
  const result = [...f.state.results.values()][0];
  const previous = promotion("none");
  result.promotion = previous;
  f.controller.render();
  f.click('[data-relogin-action="promotions"]');
  await until(() => f.requests.length === 1);
  assert.equal(f.elements.stopRelogin.hidden, false);
  assert.equal(f.elements.stopRelogin.disabled, false);
  assert.equal(f.elements.stopRelogin.getAttribute("aria-label"), "停止优惠检测");
  f.controller.cancelAll();
  assert.equal(result.promotion, previous);
  assert.equal(f.state.promotionChecking, false);
  f.click('[data-relogin-action="promotions"]');
  await until(() => f.requests.length === 2);
  first.resolve(json({ promotion: promotion("eligible") }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(result.promotion.status, "checking");
  assert.equal(f.state.promotionChecking, true);
  second.resolve(json({ promotion: promotion() }));
  await until(() => result.promotion?.status === "eligible" && !f.state.promotionChecking);
});

test("批量逐行取消明确取消本批，恢复全部账号并忽略迟到响应", async (t) => {
  const pending = gate();
  const f = await fixture(t, () => pending.promise);
  await f.seed();
  const results = [...f.state.results.values()];
  for (const result of results) result.promotion = promotion("none");
  f.controller.render();
  f.selectAll();
  f.click("#check-relogin-promotions");
  await until(() => f.requests.length === 1);
  const cancel = f.root.querySelector('[data-relogin-action="cancel"]');
  assert.equal(cancel.getAttribute("aria-label"), "取消本批优惠检测");
  cancel.click();
  assert.equal(f.state.promotionChecking, false);
  assert.equal(results.every((result) => result.promotion.status === "none"), true);
  const count = f.notices.length;
  pending.resolve(json({ results: results.map((_, index) => ({ id: `job-${index}`, promotion: promotion() })) }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(results.every((result) => result.promotion.status === "none"), true);
  assert.equal(f.notices.length, count);
});

test("请求错误不显示正文凭据，销毁或替换结果后不回写", async (t) => {
  const pending = gate();
  let fail = true;
  const f = await fixture(t, () => fail
    ? json({ error: "PRIVATE_UPSTREAM_TOKEN" }, 500) : pending.promise);
  await f.seed(1);
  const result = [...f.state.results.values()][0];
  f.click('[data-relogin-action="promotions"]');
  await until(() => result.promotion?.status === "error" && !f.state.promotionChecking);
  assert.doesNotMatch(f.root.textContent + JSON.stringify(f.notices), /PRIVATE_UPSTREAM_TOKEN/);
  fail = false;
  f.click('[data-relogin-action="promotions"]');
  await until(() => f.requests.length === 2);
  const uid = f.state.candidates[0].uid;
  const replacement = { ...result, promotion: promotion("none") };
  f.state.results.set(uid, replacement);
  const count = f.notices.length;
  f.controller.dispose();
  pending.resolve(json({ promotion: promotion() }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(replacement.promotion.status, "none");
  assert.equal(f.notices.length, count);
});
