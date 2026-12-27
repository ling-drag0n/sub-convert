import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture, FIXTURE_PASSWORD } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const COLUMNS = [
  ["email", "账号"], ["source", "所属来源"], ["status", "状态"],
  ["prompt", "当前进度"], ["createdAt", "创建时间"], ["lastOperationAt", "最近操作"],
];

async function openTable(t) {
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] },
  });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const sources = [
    { scope: "admin:admin", source: "管理员" },
    { scope: "guest:sort-fixture", source: "访客" },
    { scope: "key:missing", source: "Key 工作区" },
  ];
  for (const name of ["Zebra team", "Alpha team"]) {
    const result = await admin.request("/api/admin/keys", { name, modules: ["authorization"], maxConcurrency: 2 });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    sources.push({ scope: `key:${result.data.id}`, source: name });
  }
  const time = (index) => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  const box = createSecretBox(fixture.key);
  const jobs = Array.from({ length: 25 }, (_, index) => ({
    id: `sort-job-${String(index).padStart(2, "0")}`,
    ...sources[index % sources.length],
    email: `sort-${String(index * 7 % 25).padStart(2, "0")}@example.test`,
    status: ["completed", "failed", "canceled"][index % 3],
    prompt: `Step ${index % 4}`, lastError: index % 3 === 1 ? `Error ${index % 5}` : "",
    createdAt: time(index * 3 % 25), updatedAt: time(24 - index),
    lastOperationAt: index % 6 ? time(index * 11 % 25) : null,
  }));
  await fixture.database.transaction(async ({ query }) => {
    for (const { source, ...job } of jobs) {
      await query(`INSERT INTO app_jobs(id,scope,email,status,created_at,updated_at,payload,view,selection)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
        job.id, job.scope, job.email, job.status, job.createdAt, job.updatedAt,
        JSON.stringify(box.seal({ ...job, logs: "", child: null }, `job:${job.scope}:${job.id}`)),
        JSON.stringify(job), "{}",
      ]);
    }
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await page.getByLabel("账号", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill(FIXTURE_PASSWORD);
  await page.getByRole("button", { name: "登录管理端", exact: true }).click();
  await page.getByRole("link", { name: /全局任务/ }).click();
  const table = page.getByRole("table", { name: "全局任务表格", exact: true });
  await expect(table.locator("tbody.admin-job-row")).toHaveCount(20);
  return { page, table, jobs, fixture };
}

function sorted(jobs, field = "updatedAt", direction = "desc") {
  const value = (job) => field === "prompt" ? job.lastError || job.prompt
    : field === "lastOperationAt" ? job.lastOperationAt || job.createdAt : job[field];
  return [...jobs].sort((left, right) => {
    const a = value(left), b = value(right);
    if (a === b) return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
    return (a < b ? -1 : 1) * (direction === "asc" ? 1 : -1);
  }).map((job) => job.email);
}

async function expectRows(table, emails) {
  await expect(table.locator(".admin-job-account strong")).toHaveText(emails);
}

test("后台六个数据字段可点击三态排序，跨页、筛选、刷新与键盘保持一致", { timeout: 60_000 }, async (t) => {
  const { page, table, jobs } = await openTable(t);
  await expectRows(table, sorted(jobs).slice(0, 20));
  await expect(table.locator(".admin-job-sort")).toHaveCount(6);
  await table.getByRole("checkbox", { name: `选择任务 ${jobs[0].email}`, exact: true }).check();
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(page.getByLabel("全局任务分页", { exact: true })).toContainText("第 2 页");
  await table.getByRole("button", { name: "账号", exact: true }).click();
  await expectRows(table, sorted(jobs, "email", "asc").slice(0, 20));
  await expect(page.getByLabel("全局任务分页", { exact: true })).toContainText("第 1 页");
  await expect(page.getByRole("region", { name: "批量任务操作" })).toContainText("已选择 1 条");
  await expect(table.getByRole("checkbox", { name: `选择任务 ${jobs[0].email}`, exact: true })).toBeChecked();
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expectRows(table, sorted(jobs, "email", "asc").slice(20));
  await page.getByLabel("全局任务分页每页数量", { exact: true }).selectOption("50");
  await expectRows(table, sorted(jobs, "email", "asc"));
  // 回到默认后，逐一验证所有字段的升序、降序和恢复默认。
  await table.getByRole("button", { name: "账号", exact: true }).click();
  await table.getByRole("button", { name: "账号", exact: true }).click();
  await expectRows(table, sorted(jobs));
  for (const [field, label] of COLUMNS) {
    const button = table.getByRole("button", { name: label, exact: true });
    for (const [direction, aria] of [["asc", "ascending"], ["desc", "descending"]]) {
      await button.click();
      await expectRows(table, sorted(jobs, field, direction));
      await expect(button.locator("..")).toHaveAttribute("aria-sort", aria);
      await expect(table.locator("thead th[aria-sort]")).toHaveCount(1);
    }
    await button.click();
    await expectRows(table, sorted(jobs));
    await expect(table.locator("thead th[aria-sort]")).toHaveCount(0);
  }
  await table.getByRole("button", { name: "创建时间", exact: true }).click();
  const filters = page.locator(".admin-job-filters");
  await filters.locator("select").first().selectOption("failed");
  await filters.getByRole("button", { name: "筛选", exact: true }).click();
  const failed = jobs.filter((job) => job.status === "failed");
  await expectRows(table, sorted(failed, "createdAt", "asc"));
  await table.getByRole("button", { name: "账号", exact: true }).click();
  await expectRows(table, sorted(failed, "email", "asc"));
  await filters.getByRole("button", { name: "清除筛选", exact: true }).click();
  await expectRows(table, sorted(jobs, "email", "asc"));
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expectRows(table, sorted(jobs, "email", "asc"));
  await page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/admin/jobs" && url.searchParams.get("sortBy") === "email"
      && url.searchParams.get("sortDir") === "asc" && response.ok();
  });
  await expectRows(table, sorted(jobs, "email", "asc"));
  const account = table.getByRole("button", { name: "账号", exact: true });
  await account.focus();
  await account.press("Enter");
  await expectRows(table, sorted(jobs, "email", "desc"));
  await expect(account).toBeFocused();
  await fs.mkdir(path.resolve("artifacts"), { recursive: true });
  await page.screenshot({ path: path.resolve("artifacts/admin-table-sort.png"), fullPage: true });
  await account.press("Space");
  await expectRows(table, sorted(jobs));
});

test("后台排序快速切换忽略迟到结果，排序失败后可切换恢复", { timeout: 60_000 }, async (t) => {
  const { page, table, jobs, fixture } = await openTable(t);
  let release;
  let arrived;
  let delivered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const intercepted = new Promise((resolve) => { arrived = resolve; });
  const settled = new Promise((resolve) => { delivered = resolve; });
  t.after(() => release());
  const routePattern = `${fixture.baseUrl}/api/admin/jobs?**`;
  await page.route(routePattern, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("sortBy") === "email" && params.get("sortDir") === "asc") {
      const response = await route.fetch();
      arrived();
      await blocked;
      try { await route.fulfill({ response }); } catch { /* 被新排序中止的旧请求无需回填。 */ }
      finally { delivered(); }
    } else if (params.get("sortBy") === "status" && params.get("sortDir") === "asc") {
      await route.fulfill({ status: 503, json: { error: "fixture sort failure" } });
    } else await route.continue();
  });
  const account = table.getByRole("button", { name: "账号", exact: true });
  await account.click();
  await intercepted;
  await account.click();
  await expectRows(table, sorted(jobs, "email", "desc").slice(0, 20));
  release();
  await settled;
  await expectRows(table, sorted(jobs, "email", "desc").slice(0, 20));
  await expect(account.locator("..")).toHaveAttribute("aria-sort", "descending");
  const status = table.getByRole("button", { name: "状态", exact: true });
  await status.click();
  await expect(page.getByRole("alert")).toContainText("fixture sort failure");
  await expect(table.locator("tbody.admin-job-row")).toHaveCount(0);
  await status.click();
  await expectRows(table, sorted(jobs, "status", "desc").slice(0, 20));
  await expect(page.getByRole("alert")).toHaveCount(0);
});
