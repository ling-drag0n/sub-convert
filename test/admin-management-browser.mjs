import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const artifactRoot = path.join(projectRoot, "artifacts");

async function seedJobs(fixture, count = 25) {
  const secrets = createSecretBox(fixture.key);
  const jobs = [];
  await fixture.database.transaction(async ({ query }) => {
    for (let index = 0; index < count; index += 1) {
      const id = crypto.randomUUID();
      const scope = `key:browser-management-${index % 5}`;
      const email = `managed-${String(index).padStart(2, "0")}@example.test`;
      const status = ["completed", "failed", "queued", "working", "canceled"][index % 5];
      const createdAt = new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString();
      const view = {
        id, scope, email, status, createdAt, updatedAt: createdAt,
        resultSaved: status === "completed",
        canDownload: status === "completed",
        prompt: "browser management fixture",
      };
      const payload = {
        ...view,
        pendingCreation: false,
        deleted: false,
        child: null,
        runId: null,
        queueRunId: null,
        runMode: null,
      };
      await query(
        `INSERT INTO app_jobs
          (id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
        [
          id, scope, email, status, createdAt,
          JSON.stringify(secrets.seal(payload, `job:${scope}:${id}`)),
          JSON.stringify(view), "{}",
        ],
      );
      jobs.push({ id, email, index });
    }
  });
  return jobs;
}

async function login(page, baseUrl) {
  await page.goto(`${baseUrl}/admin`, { waitUntil: "networkidle" });
  await page.getByLabel("账号", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill("fixture-admin-password");
  await page.getByRole("button", { name: "登录管理端", exact: true }).click();
  await expect(page.getByRole("heading", { name: "控制台概览" })).toBeVisible();
}

async function openJobs(page) {
  await page.getByRole("link", { name: /全局任务/ }).click();
  await expect(page).toHaveURL(/view=operations.*panel=jobs/);
  await expect(page.getByRole("heading", { name: "全局任务", level: 2 })).toBeVisible();
}

test("管理员任务管理浏览器合同：筛选、分页、跨页选择与显式批量删除", {
  timeout: 120_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const jobs = await seedJobs(fixture);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  const page = await context.newPage();
  try {
    await login(page, fixture.baseUrl);
    await openJobs(page);

    const toolbar = page.locator(".admin-job-filters");
    const search = toolbar.locator("input").first();
    const status = toolbar.locator("select").first();
    const scopeType = toolbar.locator("select").nth(1);
    await expect(search).toBeVisible();
    await expect(status).toBeVisible();
    await expect(scopeType).toBeVisible();
    await expect(page.getByLabel("全局任务分页每页数量", { exact: true })).toHaveValue("20");
    await expect(page.locator(".admin-pagination")).toContainText("25 条");

    await status.selectOption("completed");
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("5 条");
    await expect(page.locator(".status-badge")).toHaveCount(5);
    await expect(page.locator(".status-badge").first()).toHaveText("已完成");
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("25 条");

    const dateInputs = toolbar.locator('input[type="date"]');
    await dateInputs.nth(0).fill("2026-01-06");
    await dateInputs.nth(1).fill("2026-01-11");
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    // 2026-01-06 至 2026-01-11 是包含结束日期的六天窗口。
    await expect(page.locator(".admin-pagination")).toContainText("6 条");
    await expect(page.locator(".admin-job-row")).toHaveCount(6);
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("25 条");

    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");
    await page.getByLabel("全局任务分页每页数量", { exact: true }).selectOption("50");
    await expect(page.locator(".admin-pagination")).toContainText("1–25 / 25 条");

    await page.getByLabel("全局任务分页每页数量", { exact: true }).selectOption("20");
    await expect(page.locator(".admin-pagination")).toContainText("第 1 页");

    const firstPageJobs = [jobs[24], jobs[23]];
    for (const job of firstPageJobs) {
      const row = page.locator(".admin-job-row").filter({ hasText: job.email });
      await row.getByRole("checkbox", { name: `选择任务 ${job.email}`, exact: true }).check();
    }
    await expect(page.getByRole("region", { name: "批量任务操作" })).toContainText("已选择 2 条");
    let bulkRequestCount = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/admin/jobs/bulk") && request.method() === "POST") bulkRequestCount += 1;
    });
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("region", { name: "批量任务操作" })
      .getByRole("button", { name: "删除任务", exact: true }).click();
    await page.waitForTimeout(200);
    assert.equal(bulkRequestCount, 0, "取消删除确认后不得发送批量请求");

    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");
    const secondPageJobs = [jobs[4], jobs[3]];
    for (const job of secondPageJobs) {
      const row = page.locator(".admin-job-row").filter({ hasText: job.email });
      await row.getByRole("checkbox", { name: `选择任务 ${job.email}`, exact: true }).check();
    }
    await expect(page.getByRole("region", { name: "批量任务操作" })).toContainText("已选择 4 条");

    const selectedIds = [...firstPageJobs, ...secondPageJobs].map((job) => job.id);
    let interceptedBody;
    const bulkRoute = `${fixture.baseUrl}/api/admin/jobs/bulk`;
    await page.route(bulkRoute, async (route) => {
      interceptedBody = JSON.parse(route.request().postData() || "{}");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          action: "delete",
          succeeded: 3,
          failed: 1,
          results: selectedIds.map((id, index) => ({
            id,
            ok: index !== 1,
            ...(index === 1 ? { status: 404, error: "任务不存在" } : {}),
          })),
        }),
      });
    });
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("region", { name: "批量任务操作" })
      .getByRole("button", { name: "删除任务", exact: true }).click();
    await expect.poll(() => interceptedBody).toEqual({ action: "delete", ids: selectedIds });
    await expect(page.locator(".app-notifications")).toContainText("1 条失败");
    await expect(page.getByRole("region", { name: "批量任务操作" })).toContainText("已选择 1 条");
    await expect(page.getByRole("region", { name: "批量操作失败明细" })).toContainText("任务不存在");
    const failedJob = firstPageJobs[1];
    await expect(page.getByRole("region", { name: "批量操作失败明细" })).toContainText(failedJob.email);
    await page.getByRole("button", { name: "首页", exact: true }).click();
    await expect(page.locator(".admin-job-row").filter({ hasText: failedJob.email })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: `选择任务 ${failedJob.email}`, exact: true })).toBeChecked();
    await page.unroute(bulkRoute);

    const firstEmail = jobs[24].email;
    await search.fill(firstEmail);
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.locator(".admin-job-row")).toHaveCount(1);
    await expect(page.locator(".admin-job-row")).toContainText(firstEmail);
    await expect(page.getByRole("region", { name: "批量任务操作" })).toHaveCount(0);
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(page.locator(".admin-job-row")).toHaveCount(20);
    await page.getByLabel("全局任务分页跳转页码", { exact: true }).fill("2");
    await page.getByRole("button", { name: "跳转", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");
    await page.getByLabel("全局任务分页每页数量", { exact: true }).selectOption("100");
    await expect(page.locator(".admin-job-row")).toHaveCount(25);

    let searchParams;
    const listRoute = `${fixture.baseUrl}/api/admin/jobs?**`;
    await page.route(listRoute, async (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("status") === "failed") {
        searchParams = Object.fromEntries(params);
        await route.fulfill({ status: 503, json: { error: "fixture list failure" } });
      } else await route.continue();
    });
    await status.selectOption("failed");
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("fixture list failure");
    assert.equal(searchParams.status, "failed");
    assert.equal(searchParams.pageSize, "100");
    await expect(page.locator(".admin-job-row")).toHaveCount(0);
    await page.unroute(listRoute);
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(page.locator(".admin-job-row")).toHaveCount(25);

    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole("button", { name: theme === "dark" ? "暗色" : "亮色", exact: true }).click();
      await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", theme);
      await assertReadableText(page, [".admin-job-filters input", ".admin-job-filters select"]);
      for (const width of [320, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true,
          `${theme} ${width}不得横向溢出`);
      }
    }
    await page.getByRole("checkbox", { name: `选择任务 ${jobs[24].email}`, exact: true }).check();
    await page.getByRole("checkbox", { name: `选择任务 ${jobs[23].email}`, exact: true }).check();

    await fs.mkdir(artifactRoot, { recursive: true });
    await page.screenshot({
      path: path.join(artifactRoot, "admin-management-browser.png"),
      fullPage: true,
    });
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("管理记录浏览器合同：历史分页、类型日期筛选和页码跳转", {
  timeout: 120_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());
  await fixture.pool.transaction(async ({ query }) => {
    for (let index = 0; index < 155; index += 1) {
      await query("INSERT INTO app_audit(at,action,detail) VALUES ($1,$2,$3)", [
        new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString(),
        index % 2 ? "settings.update" : "key.create",
        JSON.stringify({ fixture: index }),
      ]);
    }
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: "Asia/Hong_Kong" });
  try {
    await login(page, fixture.baseUrl);
    await page.getByRole("link", { name: /管理记录/ }).click();
    const panel = page.getByRole("region", { name: "管理记录", exact: true });
    await expect(panel.locator(".admin-audit-row")).toHaveCount(20);
    await expect(panel.locator(".admin-pagination")).toContainText("155 条");
    await panel.getByLabel("管理记录分页跳转页码", { exact: true }).fill("1");
    await panel.getByRole("button", { name: "跳转", exact: true }).click();
    await expect(panel.locator(".admin-audit-row")).toHaveCount(20);
    await expect(panel.getByLabel("管理记录分页每页数量", { exact: true })).toBeEnabled();
    await panel.getByLabel("管理记录分页跳转页码", { exact: true }).fill("8");
    await panel.getByRole("button", { name: "跳转", exact: true }).click();
    await expect(panel.locator(".admin-audit-row")).toHaveCount(15);
    await panel.getByLabel("管理记录分页每页数量", { exact: true }).selectOption("100");
    await expect(panel.locator(".admin-audit-row")).toHaveCount(100);
    await panel.getByLabel("操作类型", { exact: true }).fill("settings.update");
    await panel.getByLabel("开始日期", { exact: true }).fill("2026-01-01");
    await panel.getByLabel("结束日期", { exact: true }).fill("2026-01-10");
    await panel.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(panel.locator(".admin-audit-row")).toHaveCount(5);
    await expect(panel.locator(".admin-pagination")).toContainText("5 条");
    await expect(panel.locator(".admin-audit-row").first()).toContainText("settings.update");
    await panel.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(panel.locator(".admin-audit-row")).toHaveCount(100);
    const auditRoute = `${fixture.baseUrl}/api/admin/audit?**`;
    await page.route(auditRoute, async (route) => {
      if (new URL(route.request().url()).searchParams.get("action") === "key.delete") {
        await route.fulfill({ status: 503, json: { error: "fixture audit failure" } });
      } else await route.continue();
    });
    await panel.getByLabel("操作类型", { exact: true }).fill("key.delete");
    await panel.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("fixture audit failure");
    await expect(panel.locator(".admin-audit-row")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "下一页", exact: true })).toBeDisabled();
    await panel.getByRole("button", { name: "关闭提示", exact: true }).click();
    await expect(panel.locator(".admin-empty")).toContainText("查询失败");
    await page.unroute(auditRoute);
    await panel.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.locator(".admin-audit-row")).toHaveCount(0);
    await expect(panel.locator(".admin-pagination")).toContainText("0 条");
    await panel.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(panel.locator(".admin-audit-row")).toHaveCount(100);
    await page.screenshot({ path: path.join(artifactRoot, "admin-management-audit.png"), fullPage: true });
  } finally { await page.close(); await browser.close(); }
});

test("管理记录初始化并发不会丢失审计查询就绪状态", {
  timeout: 120_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  const auditPayload = {
    entries: [{
      id: "fixture-audit-initialization-race",
      at: "2026-12-10T10:00:00.000Z",
      action: "settings.update",
      detail: { source: "initialization-race-fixture" },
    }],
    pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
  };
  const events = [];
  let auditRequests = 0;
  let initializedRequests = 0;
  let parentJobsSeen = 0;
  let releaseInitialization;
  let releaseFirstAudit;
  let firstAuditSeen;
  const initializationReleased = new Promise((resolve) => { releaseInitialization = resolve; });
  const parentJobsRequest = new Promise((resolve) => { releaseFirstAudit = resolve; });
  const firstAuditRequest = new Promise((resolve) => { firstAuditSeen = resolve; });
  const auditRoute = new RegExp(`${fixture.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/admin/audit\\?`);
  const initializationRoute = new RegExp(
    `${fixture.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/admin/(keys|settings|fingerprint-profiles)(\\?|$)`,
  );
  const jobsRoute = new RegExp(`${fixture.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/admin/jobs\\?`);
  await page.route(initializationRoute, async (route) => {
    await firstAuditRequest;
    await initializationReleased;
    const response = await route.fetch();
    await route.fulfill({ response });
    initializedRequests += 1;
  });
  await page.route(jobsRoute, async (route) => {
    parentJobsSeen += 1;
    events.push({ event: "parent-jobs-request", count: parentJobsSeen });
    releaseFirstAudit();
    await route.continue();
  });
  await page.route(auditRoute, async (route) => {
    const sequence = ++auditRequests;
    events.push({ event: "audit-request", sequence });
    if (sequence === 1) {
      firstAuditSeen();
      await parentJobsRequest;
      try {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(auditPayload),
        });
        events.push({ event: "audit-first-fulfilled", sequence });
      } catch (error) {
        events.push({ event: "audit-first-aborted", sequence, error: String(error) });
      }
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(auditPayload),
    });
    events.push({ event: "audit-background-fulfilled", sequence });
  });
  try {
    await page.goto(`${fixture.baseUrl}/admin?view=operations&panel=audit`, {
      waitUntil: "networkidle",
    });
    await page.getByLabel("账号", { exact: true }).fill("admin");
    await page.getByLabel("密码", { exact: true }).fill("fixture-admin-password");
    await page.getByRole("button", { name: "登录管理端", exact: true }).click();
    await page.getByRole("heading", { name: "管理记录", level: 2 }).waitFor();
    await firstAuditRequest;
    // 只有 AuditPanel 已发起自己的查询后，才放行父级初始化请求。
    releaseInitialization();
    await page.getByRole("region", { name: "管理记录", exact: true })
      .locator(".admin-audit-row").first().waitFor({ state: "visible" });
    const panel = page.getByRole("region", { name: "管理记录", exact: true });
    await expect(panel.locator(".admin-audit-row")).toHaveCount(1);
    await expect(panel.getByLabel("管理记录分页每页数量", { exact: true })).toBeEnabled();
    await expect(panel.locator(".admin-empty")).toHaveCount(0);
    assert.equal(auditRequests, 1, JSON.stringify(events));
    assert.equal(initializedRequests, 3, JSON.stringify(events));
    assert.equal(parentJobsSeen, 1, JSON.stringify(events));
    assert.ok(
      events.findIndex((event) => event.event === "audit-request")
        < events.findIndex((event) => event.event === "parent-jobs-request"),
      JSON.stringify(events),
    );
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("跨页批量导出由服务端判定可用结果，失败筛选不沿用旧分页", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());
  const jobs = await seedJobs(fixture, 25);
  const working = jobs[23];
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  try {
    await login(page, fixture.baseUrl);
    await openJobs(page);
    const panel = page.getByRole("region", { name: "全局任务管理", exact: true });
    await panel.getByRole("checkbox", { name: `选择任务 ${working.email}`, exact: true }).check();
    const batch = panel.getByRole("region", { name: "批量任务操作" });
    await panel.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(panel.locator(".admin-pagination")).toContainText("第 2 页");
    await expect(panel.locator(".admin-job-row").filter({ hasText: working.email })).toHaveCount(0);
    await expect(batch.getByRole("button", { name: "导出结果", exact: true })).toBeEnabled();
    await batch.getByRole("button", { name: "导出结果", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("选中的任务里没有已完成的导入文件");
    await expect(batch).toContainText("已选择 1 条");

    // 别页任务稍后完成时，旧摘要不得阻止请求；文件内容由接口负责。
    const exportRoute = `${fixture.baseUrl}/api/jobs/download-batch`;
    let exportBody;
    await page.route(exportRoute, async (route) => {
      exportBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="fixture-export.json"' },
        body: JSON.stringify({ accounts: [{ email: working.email }] }),
      });
    });
    await expect(batch.getByRole("button", { name: "导出结果", exact: true })).toBeEnabled();
    const downloaded = page.waitForEvent("download");
    await batch.getByRole("button", { name: "导出结果", exact: true }).click();
    assert.equal((await downloaded).suggestedFilename(), "fixture-export.json");
    assert.deepEqual(exportBody, { ids: [working.id] });
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await page.unroute(exportRoute);

    const listRoute = `${fixture.baseUrl}/api/admin/jobs?**`;
    await page.route(listRoute, async (route) => {
      if (new URL(route.request().url()).searchParams.get("search") === "failure") {
        await route.fulfill({ status: 503, json: { error: "fixture query failure" } });
      } else await route.continue();
    });
    await panel.locator(".admin-job-filters input").first().fill("failure");
    await panel.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("fixture query failure");
    await expect(panel.locator(".admin-job-row")).toHaveCount(0);
    await expect(panel.getByLabel("全局任务分页每页数量", { exact: true })).toBeDisabled();
    await expect(panel.locator(".admin-pagination")).not.toContainText("25 条");
    await page.unroute(listRoute);
  } finally { await page.close(); await browser.close(); }
});
