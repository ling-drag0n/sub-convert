import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { buildWebSessionResult } from "../src/web-session-result.mjs";

const calls = [];
const failures = new Set();
const external = [];
const labels = ["浏览器试用活动", "订阅折扣活动", "第三项限时订阅优惠（仅部分测试账号可用）"];
const thirdOffer = "id:limited-browser";

async function checkSummary(page, row, prefix) {
  const summary = row.locator(`.account-cell .${prefix}-result[data-promotion-status="eligible"]`);
  await expect(summary).toBeVisible();
  await expect(summary).toHaveAttribute("title", `优惠：${labels.join(" · ")}`);
  await expect(summary).not.toContainText("有优惠");
  await expect(summary.locator(`.${prefix}-offer`)).toHaveText(labels.slice(0, 2));
  await expect(summary.locator(`.${prefix}-more`)).toHaveText("+1");
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await summary.evaluate(element => {
      const style = getComputedStyle(element);
      const cell = element.closest("td").getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const bounds = [...element.children].map(part => part.getBoundingClientRect());
      return {
        transparent: style.backgroundColor === "rgba(0, 0, 0, 0)" && style.backgroundImage === "none",
        borderless: ["Top", "Right", "Bottom", "Left"].every(side => parseFloat(style[`border${side}Width`]) === 0),
        singleLine: style.whiteSpace === "nowrap"
          && Math.max(...bounds.map(rect => rect.top)) < Math.min(...bounds.map(rect => rect.bottom)),
        fitsCell: [box, ...bounds].every(rect => rect.width > 0 && rect.left >= cell.left - 1 && rect.right <= cell.right + 1),
        visibleHorizontally: box.left >= 0 && box.right <= innerWidth + 1,
        fitsViewport: document.documentElement.scrollWidth <= innerWidth + 1,
      };
    });
    assert.deepEqual(layout, {
      transparent: true, borderless: true, singleLine: true, fitsCell: true, visibleHorizontally: true, fitsViewport: true,
    }, `${prefix} 在 ${width}px 下应是单行、透明、无边框的列内摘要`);
  }
}

const fixture = await createAdminFixture({
  databaseDriver: "sqlite", authorizationProxy: true,
  fingerprintCatalog: { list: async () => ["chrome146"] },
  protocolScript: path.resolve(import.meta.dirname, "mock-authorization-mode-protocol.mjs"),
  promotionClient: {
    async check(bundle, { signal }) {
      signal.throwIfAborted();
      const email = bundle.credentials.email;
      const workspace = bundle.credentials.workspace_id || bundle.credentials.account_id;
      calls.push(email);
      if (failures.has(email)) throw Object.assign(new Error("PRIVATE_UPSTREAM_TOKEN"), { code: "promotion_timeout" });
      return { accounts: { accounts: {
        [workspace]: {
          account: { id: workspace, plan_type: "free" },
          eligible_promo_campaigns: {
            plus: { id: "trial-browser", metadata: { promotion_type_label: labels[0] } },
            annual: { id: "saving-browser", status: "discount", metadata: { title: labels[1] } },
            ...(email === "offer-02@example.test" ? {} : {
              limited: { id: "limited-browser", metadata: { title: labels[2] } },
            }),
          },
          eligible_offers: [{ id: "ignored", metadata: { title: "不应出现的活动" } }],
        },
        "other": { eligible_promo_campaigns: [{ id: "other", label: "其他空间活动" }] },
      } } };
    },
    async close() {},
  },
});
const admin = fixture.client();
let browser;
let context;
let page;
const errors = [];

try {
  assert.equal((await admin.login()).status, 200);
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.key),
  });
  const seeds = [];
  for (let index = 0; index < 25; index += 1) {
    const id = crypto.randomUUID();
    const directory = path.join(fixture.directory, "jobs", id);
    await fs.mkdir(directory, { recursive: true });
    const email = `offer-${String(index).padStart(2, "0")}@example.test`;
    const token = `fixture-browser-AT-${index}`;
    const data = buildWebSessionResult({
      session: { user: { email }, accessToken: token, account_id: "workspace-personal" },
      email, cookies: [{ name: "session", value: `fixture-cookie-${index}`, domain: "chatgpt.com", path: "/" }],
      workspaces: [{ id: "workspace-personal", kind: "personal", name: "个人空间" }],
    });
    const outputPath = path.join(directory, "chatgpt-web-session.json");
    await fs.writeFile(outputPath, JSON.stringify(data), { mode: 0o600 });
    const at = new Date(Date.UTC(2026, 11, 14, 0, index)).toISOString();
    const job = {
      id, email, scope: "admin:admin", status: "completed", prompt: "Web 会话授权完成",
      authorizationMode: "web", resultAuthorizationMode: "web", resultSaved: true,
      resultOperationId: `operation-${index}`, operationId: `operation-${index}`,
      outputPath, createdAt: at, updatedAt: at, completedAt: at,
      workspaceId: "workspace-personal", workspaces: data.workspaces, logs: "", attempt: 1,
    };
    await persistence.insert(job);
    seeds.push(job);
  }
  await persistence.close();
  // 前两项覆盖三个账号，第三项仅覆盖其中两个；筛选命中数按账号而不是活动条目计。
  for (const job of seeds.slice(0, 3)) {
    const response = await admin.request(`/api/jobs/${job.id}/promotions/check`, {});
    assert.equal(response.status, 200, JSON.stringify(response.data));
  }

  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  await installSessionCookie(context, admin, fixture.baseUrl);
  page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (failure) => errors.push(failure.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
      external.push(url.href);
      await route.abort();
    } else await route.continue();
  });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await page.locator(".studio-advanced-launcher").click();
  const advanced = page.locator(".studio-advanced-dialog");
  await expect(advanced).toBeVisible();
  const status = advanced.getByLabel("是否有优惠", { exact: true });
  const activity = advanced.getByLabel("具体优惠活动", { exact: true });
  await expect(status).toBeVisible();
  await expect(advanced.locator(".promotion-filter select")).toHaveCount(2);
  await expect(status.locator("option")).toHaveText(["全部", "有优惠", "无优惠"]);
  await expect(activity.locator("option")).toHaveCount(4);
  const beforeFilterCalls = calls.length;
  await status.selectOption("eligible");
  await expect(advanced.locator("tr.job-row")).toHaveCount(3);
  const activityOptions = await activity.locator("option").evaluateAll((options) =>
    options.map((option) => ({ value: option.value, text: option.textContent })));
  const trial = activityOptions.find((option) => option.text.includes("浏览器试用活动"));
  assert.equal(trial?.value, "id:trial-browser");
  assert.match(trial.text, /（3）/);
  const limited = activityOptions.find(option => option.value === thirdOffer);
  assert.equal(limited?.text, `${labels[2]}（2）`);
  assert.doesNotMatch(await advanced.textContent(), /不应出现的活动|其他空间活动/);
  await activity.selectOption(thirdOffer);
  await expect(advanced.locator("tr.job-row")).toHaveCount(2);
  await expect(advanced.locator("tr.job-row").filter({ hasText: seeds[2].email })).toHaveCount(0);
  await activity.selectOption(trial.value);
  await expect(advanced.locator("tr.job-row")).toHaveCount(3);
  assert.equal(calls.length, beforeFilterCalls, "筛选不能自动检测");
  await advanced.locator("tr.job-row").first().getByRole("checkbox").check();
  await status.selectOption("none");
  await expect(activity).toHaveValue("");
  await expect(advanced.locator("tr.job-row")).toHaveCount(0);
  await activity.selectOption(trial.value);
  await expect(status).toHaveValue("eligible");
  await expect(advanced.locator("tr.job-row")).toHaveCount(3);
  await activity.selectOption("");
  await status.selectOption("");
  await expect(advanced.locator(".selection-summary")).toContainText("已选 0");
  await expect(advanced.locator("tr.job-row")).toHaveCount(20);
  const target = advanced.locator("tr.job-row").filter({ hasText: seeds[24].email });
  await expect(target).toHaveCount(1);
  await expect(target.locator(".promotion-result")).toHaveCount(0);
  await target.getByRole("checkbox").check();
  await advanced.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(advanced.locator("tr.job-row")).toHaveCount(5);
  await advanced.locator("tr.job-row").filter({ hasText: seeds[4].email }).getByRole("checkbox").check();
  await expect(advanced.locator(".selection-summary")).toContainText("已选 2");
  const batchComplete = page.waitForResponse((response) =>
    response.url().endsWith("/api/jobs/promotions/check-batch") && response.status() === 200);
  await advanced.getByRole("button", { name: "检测所选优惠", exact: true }).click();
  await batchComplete;
  await expect.poll(() => calls.length).toBe(beforeFilterCalls + 2);
  await expect(advanced.getByRole("button", { name: "检测所选优惠", exact: true })).toBeEnabled();
  await status.selectOption("eligible");
  await expect(advanced.locator("tr.job-row")).toHaveCount(5);
  const resultRow = advanced.locator("tr.job-row").filter({ hasText: seeds[24].email });
  await checkSummary(page, resultRow, "promotion");
  assert.doesNotMatch(await advanced.textContent(), /fixture-browser-AT|fixture-cookie/);

  // 错误不能归入无优惠，也不会破坏已保存 Session。
  failures.add(seeds[24].email);
  const failedCheck = page.waitForResponse((response) =>
    response.url().includes(`/api/jobs/${seeds[24].id}/promotions/check`) && response.status() === 200);
  await resultRow.getByRole("button", { name: "检测优惠/试用", exact: true }).click();
  await failedCheck;
  await expect(advanced.locator("tr.job-row")).toHaveCount(4);
  await status.selectOption("none");
  await expect(advanced.locator("tr.job-row")).toHaveCount(0);
  await status.selectOption("");
  const errorSummary = resultRow.locator('.promotion-result[data-promotion-status="error"]');
  await expect(errorSummary).toHaveText("检测失败");
  await expect(errorSummary).toHaveAttribute("title", /上次结果已过期/);
  await expect(errorSummary).toHaveAttribute("title", /优惠查询超时/);
  await expect(errorSummary).not.toHaveAttribute("title", /PRIVATE_UPSTREAM_TOKEN/);
  await expect(resultRow.locator(".promotion-offer, .promotion-more")).toHaveCount(0);
  assert.doesNotMatch(await advanced.textContent(), /PRIVATE_UPSTREAM_TOKEN/);
  for (const width of [1440, 1024, 768, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fs.mkdir(path.resolve("artifacts"), { recursive: true });
  await page.screenshot({ path: path.resolve("artifacts/promotion-console.png"), fullPage: true });

  await advanced.getByRole("button", { name: "关闭高级授权与集成", exact: true }).click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="web"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: "studio-promotion@example.test", password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("[data-relogin-select]")).toHaveCount(1);
  await expect(page.locator("#relogin-rows .relogin-promotion-result")).toHaveCount(0);
  await page.locator("[data-relogin-select]").check();
  await page.locator("#check-relogin-promotions").click();
  await expect(page.locator("#relogin-rows")).toContainText("浏览器试用活动");
  await expect(page.locator(".relogin-promotion-toolbar select")).toHaveCount(2);
  await expect(page.locator("#relogin-promotion-offer option")).toHaveCount(4);
  await checkSummary(page, page.locator("#relogin-rows"), "relogin-promotion");
  await page.locator("#relogin-promotion-offer").selectOption(thirdOffer);
  await expect(page.locator("#relogin-promotion-offer")).toHaveValue(thirdOffer);
  await expect(page.locator("#relogin-rows tr")).toHaveCount(1);
  await page.locator("#relogin-promotion-offer").selectOption("id:saving-browser");
  await expect(page.locator("#relogin-rows tr")).toHaveCount(1);
  await page.locator("#relogin-promotion-status").selectOption("none");
  await expect(page.locator("#relogin-promotion-offer")).toHaveValue("");
  await expect(page.locator("#relogin-rows tr")).toHaveCount(0);
  await page.locator("#relogin-promotion-status").selectOption("eligible");
  await expect(page.locator("#relogin-rows tr")).toHaveCount(1);
  assert.equal(await page.locator("[data-relogin-select]").isChecked(), false);
  await page.screenshot({ path: path.resolve("artifacts/promotion-studio.png"), fullPage: true });

  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(JSON.stringify({
    status: "passed", seeded: seeds.length, filteredInitially: 3,
    batchAcrossPages: 2, studio: true, externalRequests: external.length,
    screenshots: ["artifacts/promotion-console.png", "artifacts/promotion-studio.png"],
  }, null, 2));
} finally {
  await page?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await fixture.close();
}
