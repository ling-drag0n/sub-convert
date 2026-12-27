import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { EXECUTION_PREFERENCES_STORAGE_KEY } from "../web/src/studio/lib/execution-preferences.mjs";

const artifactRoot = path.resolve("artifacts");
const fixtureOptions = {
  databaseDriver: "sqlite", fingerprintCatalog: { list: async () => ["chrome146"] },
};

test("同时执行账号数默认 5，修改本地保存，刷新和清空资料后保留", { timeout: 40_000 }, async (t) => {
  const fixture = await createAdminFixture(fixtureOptions);
  t.after(() => fixture.close());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  const concurrency = page.locator("#relogin-concurrency");
  await expect(concurrency).toHaveValue("5");
  await expect(concurrency).not.toHaveAttribute("max");
  await concurrency.fill("8");
  await concurrency.press("Tab");
  await expect.poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key)),
    EXECUTION_PREFERENCES_STORAGE_KEY)).toMatchObject({ reloginConcurrency: 8 });
  await page.reload({ waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await expect(concurrency).toHaveValue("8");
  await page.locator("#clear-relogin").click();
  await expect(concurrency).toHaveValue("8");
  await concurrency.fill("0");
  await concurrency.press("Tab");
  await page.reload({ waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await expect(concurrency).toHaveValue("8");
  assert.deepEqual(errors, []);
  await fs.mkdir(artifactRoot, { recursive: true });
  await page.screenshot({ path: path.join(artifactRoot, "relogin-concurrency-local-preference.png"), fullPage: true });
});

test("全局任务使用紧凑表格，展开详情、选择与窄屏滚动均保留", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture(fixtureOptions);
  t.after(() => fixture.close());
  await seedJobs(fixture);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await page.getByLabel("账号", { exact: true }).fill("admin");
  await page.getByLabel("密码", { exact: true }).fill("fixture-admin-password");
  await page.getByRole("button", { name: "登录管理端", exact: true }).click();
  await page.getByRole("link", { name: /全局任务/ }).click();
  const table = page.getByRole("table", { name: "全局任务表格", exact: true });
  await expect(table).toBeVisible();
  await expect(table.locator("tbody.admin-job-row")).toHaveCount(12);
  for (const column of ["账号", "所属来源", "状态", "当前进度", "时间", "操作"]) {
    await expect(table.getByRole("columnheader", { name: column, exact: true })).toBeVisible();
  }
  await expect(page.locator(".admin-context-rail")).toHaveCount(0);
  await expect(page.getByLabel("任务统计", { exact: true })).toContainText("筛选内 12 条");
  const first = table.locator("tbody.admin-job-row").first();
  await expect(first.locator(".admin-job-actions button")).toHaveCount(6);
  const height = await first.locator(".admin-job-summary-row").evaluate((element) => element.getBoundingClientRect().height);
  assert.ok(height <= 72, `桌面表格单行 ${height}px，未达到紧凑展示`);
  await table.getByRole("checkbox", { name: "选择当前页任务", exact: true }).check();
  await expect(page.getByRole("region", { name: "批量任务操作" })).toContainText("已选择 12 条");
  await table.getByRole("checkbox", { name: "选择当前页任务", exact: true }).uncheck();
  await first.getByRole("button", { name: "详情与日志", exact: true }).click();
  await expect(first.locator(".admin-job-expanded-row")).toHaveCount(1);
  await expect(first.getByRole("log", { name: "协议日志内容" })).toContainText("fixture-table-log");
  await first.getByRole("button", { name: "收起详情", exact: true }).click();
  await expect(table.locator(".admin-job-expanded-row")).toHaveCount(0);
  const evidence = [];
  await fs.mkdir(artifactRoot, { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.getByRole("button", { name: theme === "light" ? "亮色" : "暗色", exact: true }).click();
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      const metrics = await page.locator(".admin-job-table-scroll").evaluate((element) => ({
        width: element.clientWidth, scrollWidth: element.scrollWidth,
        pageWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
      }));
      const actionsFit = await table.locator(".admin-job-actions").evaluateAll((elements) => elements.every((element) => (
        element.scrollWidth <= element.clientWidth + 1
      )));
      assert.equal(actionsFit, true, `${theme}/${width} 操作按钮应完整放入操作列，不重叠相邻列`);
      assert.ok(metrics.pageWidth <= width + 1, `${theme}/${width} 页面不应横向溢出`);
      if (width <= 768) assert.ok(metrics.scrollWidth > metrics.width, "窄屏应在表格内部横向滚动");
      evidence.push({ theme, viewport: width, ...metrics, rowHeight: height });
      if ([320, 1440].includes(width)) {
        await page.screenshot({ path: path.join(artifactRoot, `admin-table-${theme}-${width}.png`), fullPage: true });
      }
    }
  }
  await fs.writeFile(path.join(artifactRoot, "admin-table-layout-evidence.json"), JSON.stringify(evidence, null, 2));
  assert.deepEqual(errors, []);
});

async function seedJobs(fixture) {
  const box = createSecretBox(fixture.key);
  await fixture.database.transaction(async ({ query }) => {
    for (let index = 0; index < 12; index += 1) {
      const id = crypto.randomUUID();
      const scope = index % 2 ? "key:team" : "admin:admin";
      const createdAt = new Date(Date.now() - index * 60_000).toISOString();
      const view = {
        id, scope, email: `table-${index}@example.test`, status: index % 3 ? "completed" : "failed",
        prompt: index % 3 ? "授权完成，可以下载导入文件" : "邮箱验证等待超时，可重新授权",
        createdAt, updatedAt: createdAt, lastOperationAt: createdAt, lastOperationType: "initial_authorization",
        canRetry: index % 3 === 0, canForceRelogin: true, canDownload: index === 0, resultSaved: false,
      };
      const payload = { ...view, logs: "fixture-table-log\n", runId: null, runMode: null, child: null };
      await query(`INSERT INTO app_jobs (id,scope,email,status,created_at,updated_at,payload,view,selection)
        VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`, [
        id, scope, view.email, view.status, createdAt,
        JSON.stringify(box.seal(payload, `job:${scope}:${id}`)), JSON.stringify(view), "{}",
      ]);
    }
  });
}
