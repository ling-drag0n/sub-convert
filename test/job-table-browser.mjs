import assert from "node:assert/strict";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const email = (index) => `row${String(index).padStart(2, "0")}@example.test`;
const time = (minutes) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

test("高级授权任务表格支持跨页排序、快速搜索、名单交集与键盘操作", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const client = fixture.client();
  const { data: { identity } } = await client.login();
  for (let index = 0; index < 25; index++) {
    const job = {
      id: `table-${index}`, scope: identity.scope, email: email(index),
      status: index === 3 ? "canceled" : index === 21 ? "queued" : "completed",
      prompt: index === 9 ? "A" : "B",
      ...(index === 3 && { loginMode: "password", hasPassword: true, hasTotpKey: true, autoEmailOtp: true }),
      ...(index === 21 && { authorizationMode: "web", loginMode: "password", hasPassword: false, hasTotpKey: true }),
      createdAt: time((index + 5) % 25),
      updatedAt: time(index),
      lastOperationAt: time((index + 8) % 25),
    };
    await fixture.database.query(
      `INSERT INTO app_jobs (id,scope,email,status,created_at,updated_at,payload,view)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [job.id, job.scope, job.email, job.status, job.createdAt, job.updatedAt, "{}", JSON.stringify(job)],
    );
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  page.setDefaultTimeout(5_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => new URL(route.request().url()).origin === fixture.baseUrl
    ? route.continue() : route.abort());
  await installSessionCookie(page.context(), client, fixture.baseUrl);
  await page.goto(fixture.baseUrl);
  await page.locator('[data-view="relogin"]').click();
  await page.locator(".studio-advanced-launcher").click();
  const panel = page.locator(".authorization-console");
  const rows = panel.locator("tr.job-row");
  const first = rows.first().locator(".account-details strong");
  const search = panel.getByRole("searchbox", { name: "快速筛选邮箱" });
  const heading = (name) => panel.locator("th").filter({ hasText: name });
  const account = heading("账号").getByRole("button");
  const selection = panel.locator(".selection-summary");
  await expect(rows).toHaveCount(20);
  await expect(first).toHaveText(email(24));
  const queued = rows.filter({ hasText: email(21) });
  await expect(queued.locator(".job-account-meta")).toContainText("Web Session");
  await expect(queued.locator(".job-account-meta")).toContainText("已配置：2FA 密钥");
  await expect(queued.locator(".job-account-meta")).not.toContainText("密码");
  await expect(queued.locator(".status-badge")).toHaveText("排队中");
  await rows.first().getByRole("checkbox").check();
  await panel.getByTitle("下一页").click();
  await expect(first).toHaveText(email(4));
  const canceled = rows.filter({ hasText: email(3) });
  await expect(canceled.locator(".job-account-meta")).toContainText("已配置：密码、2FA 密钥、自动收码");
  await expect(canceled.locator(".status-badge")).toHaveText("已取消");
  await expect(canceled.locator(".job-account-meta .lucide-shield-check")).toHaveCount(0);
  await rows.first().getByRole("checkbox").check();
  await account.press("Enter");
  await expect(heading("账号")).toHaveAttribute("aria-sort", "ascending");
  await expect(first).toHaveText(email(0));
  await expect(selection).toContainText("跨页已选 2 条");
  await expect(rows.filter({ hasText: email(4) }).getByRole("checkbox")).toBeChecked();
  await account.press("Space");
  await expect(heading("账号")).toHaveAttribute("aria-sort", "descending");
  await expect(first).toHaveText(email(24));
  await expect(rows.first().getByRole("checkbox")).toBeChecked();
  await account.click();
  await expect(panel.locator("th[aria-sort]")).toHaveCount(0);
  for (const [name, index] of [["状态", 3], ["当前操作", 9], ["开始时间", 20], ["最近操作时间", 17]]) {
    await heading(name).getByRole("button").click();
    await expect(panel.locator("th[aria-sort]")).toHaveCount(1);
    await expect(heading(name)).toHaveAttribute("aria-sort", "ascending");
    await expect(first).toHaveText(email(index));
  }

  await account.click();
  await expect(first).toHaveText(email(0));
  await panel.getByTitle("下一页").click();
  await expect(first).toHaveText(email(20));
  await search.fill("  ROW2  ");
  await expect(panel.locator(".section-heading")).toContainText("匹配 5 条任务");
  await expect(panel.getByRole("navigation", { name: "任务分页" })).toHaveCount(0);
  await expect(selection).toContainText("跨页已选 0 条");
  await expect(rows).toHaveCount(5);
  await expect(first).toHaveText(email(20));
  const confirmation = page.waitForEvent("dialog");
  const stopClick = panel.getByRole("button", { name: "停止全部" }).click();
  const dialog = await confirmation;
  const message = dialog.message();
  await dialog.dismiss();
  await stopClick;
  assert.match(message, /所有工作区.*筛选范围外/);
  await panel.getByRole("button", { name: "筛选账号" }).click();
  await panel.locator("#filter-input").fill(`${email(4)}\n${email(22)}`);
  await panel.getByRole("button", { name: "应用筛选" }).click();
  await expect(rows).toHaveCount(1);
  await expect(first).toHaveText(email(22));
  const poll = await page.waitForRequest("**/api/jobs/query");
  assert.deepEqual(poll.postDataJSON(), {
    page: 1, emails: [email(4), email(22)], search: "row2", sortBy: "email", sortDir: "asc",
  });
  await search.press("Escape");
  await expect(rows).toHaveCount(2);
  await expect(first).toHaveText(email(4));
  await panel.getByRole("button", { name: "清除名单" }).click();
  await expect(rows).toHaveCount(20);

  // 只模拟本地新增通知，确保筛选页不会被默认的首行插入逻辑覆盖。
  await page.route("**/api/jobs", (route) => route.fulfill({
    status: 201, json: { job: { id: "new-row", email: "new@example.test", status: "completed" } },
  }));
  await search.fill("row22");
  await expect(first).toHaveText(email(22));
  const queryGate = Promise.withResolvers();
  let rejectQuery = false;
  await page.route("**/api/jobs/query", async (route) => {
    await queryGate.promise;
    if (rejectQuery) return route.fulfill({ status: 503, json: { error: "测试读取失败" } });
    return route.continue();
  });
  const add = panel.getByLabel("邮箱地址", { exact: true });
  try {
    await add.fill("new@example.test");
    await panel.getByRole("button", { name: "添加任务", exact: true }).click();
    await expect(add).toHaveValue("");
    await expect(rows).toHaveCount(1);
    await expect(first).toHaveText(email(22));
  } finally {
    queryGate.resolve();
  }

  rejectQuery = true;
  await search.fill("missing");
  await search.press("Enter");
  await expect(panel.getByText("暂未获取任务，正在重试…")).toBeVisible();
  await expect(panel.getByText("没有匹配账号")).toHaveCount(0);
  rejectQuery = false;
  await expect(panel.getByText("没有匹配账号")).toBeVisible();
  await panel.getByRole("button", { name: "清空搜索" }).click();
  await expect(search).toBeFocused();
  await expect(first).toHaveText(email(0));

  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    assert.ok(await panel.locator(".task-filters").evaluate((element) => element.scrollWidth <= element.clientWidth));
    assert.ok(await panel.locator(".job-sort").evaluateAll((buttons) => (
      buttons.length === 5 && buttons.every((button) => button.scrollWidth <= button.clientWidth + 1)
    )), `宽度 ${width} 的排序表头被截断`);
  }
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await assertReadableText(page, [".task-search input", ".job-sort"]);
  }
  assert.deepEqual(errors, []);
});
