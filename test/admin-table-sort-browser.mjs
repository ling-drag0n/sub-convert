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

test("全局任务表头滚动固定且账号行不粘顶", { timeout: 120_000 }, async (t) => {
  const { page, table, jobs } = await openTable(t);
  const scroll = page.locator(".admin-job-table-scroll");
  const screenshotDir = path.resolve("artifacts/screenshots");
  await fs.mkdir(screenshotDir, { recursive: true });

  try {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: 1440, height: 768 });
      const themeButton = page.getByRole("button", {
        name: theme === "light" ? "亮色" : "暗色", exact: true,
      });
      if (await page.locator(".admin-shell").getAttribute("data-theme") !== theme) {
        await themeButton.click();
      }
      await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", theme);

      for (const width of [1440, 768, 320]) {
        await page.setViewportSize({ width, height: 768 });
        await expect(scroll).toBeVisible();
        await expect(scroll.locator("tbody.admin-job-row")).toHaveCount(20);
        const firstAccount = scroll.locator("tbody.admin-job-row").first().locator("th.admin-job-account");

        await scroll.evaluate((element) => {
          element.scrollTop = 0;
          element.scrollLeft = 0;
        });
        await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
        await expect(firstAccount).toBeVisible();
        const baseline = await scroll.evaluate((element) => {
          const headerCell = element.querySelector("thead th:nth-child(2)");
          const account = element.querySelector("tbody.admin-job-row th.admin-job-account");
          const scrollRect = element.getBoundingClientRect();
          const headerRect = headerCell.getBoundingClientRect();
          const accountRect = account.getBoundingClientRect();
          const hit = document.elementFromPoint(
            headerRect.left + Math.min(headerRect.width / 2, Math.max(1, innerWidth - headerRect.left - 1)),
            headerRect.top + Math.min(headerRect.height / 2, Math.max(1, innerHeight - headerRect.top - 1)),
          );
          return {
            scrollTopBoundary: scrollRect.top + 1,
            headerTop: headerRect.top,
            accountTop: accountRect.top,
            accountPosition: getComputedStyle(account).position,
            hitInThead: Boolean(hit?.closest("thead")),
          };
        });
        assert.equal(baseline.accountPosition, "static", `${theme}/${width} 账号行不应使用 sticky`);
        assert.equal(baseline.hitInThead, true, `${theme}/${width} 账号列表头点击区域应命中 thead`);

        for (const requestedTop of [0, 80, 180, 360]) {
          await scroll.evaluate((element, top) => { element.scrollTop = top; }, requestedTop);
          await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(requestedTop);
          const metrics = await scroll.evaluate((element) => {
            const headerCell = element.querySelector("thead th:nth-child(2)");
            const accounts = [...element.querySelectorAll("tbody.admin-job-row th.admin-job-account")].slice(0, 5);
            const scrollRect = element.getBoundingClientRect();
            const headerRect = headerCell.getBoundingClientRect();
            const accountRects = accounts.map((account) => {
              const rect = account.getBoundingClientRect();
              return { top: rect.top, bottom: rect.bottom, position: getComputedStyle(account).position };
            });
            return {
              scrollTopBoundary: scrollRect.top + 1,
              headerTop: headerRect.top,
              accountRects,
            };
          });
          assert.ok(Math.abs(metrics.headerTop - metrics.scrollTopBoundary) <= 3,
            `${theme}/${width}/${requestedTop} 表头应固定在滚动区顶部`);
          assert.equal(metrics.accountRects[0].position, "static",
            `${theme}/${width}/${requestedTop} 首行账号应保持普通文档流`);
          assert.ok(metrics.accountRects.every(({ position }) => position === "static"),
            `${theme}/${width}/${requestedTop} 账号行不得粘顶堆叠`);
          if (requestedTop > 0) {
            assert.ok(metrics.accountRects[0].top <= baseline.accountTop - requestedTop + 3,
              `${theme}/${width}/${requestedTop} 首行账号应随 scrollTop 向上离开`);
          }
          if (requestedTop >= 180) {
            assert.ok(metrics.accountRects[0].bottom <= metrics.scrollTopBoundary + 1,
              `${theme}/${width}/${requestedTop} 首行账号应离开可视滚动区`);
          }
          const roundedTops = new Set(metrics.accountRects.map(({ top }) => Math.round(top)));
          assert.equal(roundedTops.size, metrics.accountRects.length,
            `${theme}/${width}/${requestedTop} 多个账号行不应堆叠在同一顶部位置`);
        }

        await scroll.evaluate((element) => {
          element.scrollTop = 360;
          element.scrollLeft = 0;
        });
        await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(360);
        await page.screenshot({
          path: path.join(screenshotDir, `admin-job-header-${width}-${theme}.png`), fullPage: true,
        });

        await scroll.evaluate((element) => {
          element.scrollTop = 0;
          element.scrollLeft = Math.floor((element.scrollWidth - element.clientWidth) / 2);
        });
        await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
        const horizontal = await scroll.evaluate((element) => {
          const headerCell = element.querySelector("thead th:nth-child(2)");
          const headerRect = headerCell.getBoundingClientRect();
          const scrollRect = element.getBoundingClientRect();
          return {
            scrollLeft: element.scrollLeft,
            headerTop: headerRect.top,
            scrollTopBoundary: scrollRect.top + 1,
          };
        });
        assert.ok(horizontal.scrollLeft > 0 || width === 1440,
          `${theme}/${width} 窄屏表格应支持横向滚动`);
        assert.ok(Math.abs(horizontal.headerTop - horizontal.scrollTopBoundary) <= 3,
          `${theme}/${width} 横向滚动后表头仍应遮挡在顶部`);
        const accountSort = table.getByRole("button", { name: "账号", exact: true });
        await accountSort.click();
        await expectRows(table, sorted(jobs, "email", "asc").slice(0, 20));
        await accountSort.click();
        await expectRows(table, sorted(jobs, "email", "desc").slice(0, 20));
        await accountSort.click();
        await expectRows(table, sorted(jobs).slice(0, 20));
        await scroll.evaluate((element) => { element.scrollTop = 0; });
        await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
        await expect(scroll.locator("tbody.admin-job-row").first().locator("th.admin-job-account")).toBeVisible();
        await page.screenshot({
          path: path.join(screenshotDir, `admin-job-header-${width}-${theme}-returned-to-top.png`), fullPage: true,
        });
      }
    }
  } catch (error) {
    await page.screenshot({
      path: path.join(screenshotDir, "admin-job-header-before.png"), fullPage: true,
    }).catch(() => {});
    throw error;
  }
});
