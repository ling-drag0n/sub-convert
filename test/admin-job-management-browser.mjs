import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const artifactRoot = path.join(projectRoot, "artifacts");
await fs.mkdir(artifactRoot, { recursive: true });

async function waitFor(predicate, {
  timeout = 15_000,
  interval = 100,
  message = "等待条件超时",
} = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(message);
}

async function login(page, baseUrl) {
  await page.goto(`${baseUrl}/admin`, {
    waitUntil: "networkidle",
  });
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

test("管理员任务 CRUD 浏览器链路：详情、日志、编辑、新建与删除", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyResponse = await admin.request("/api/admin/keys", {
    name: "浏览器任务 CRUD",
    modules: ["authorization"],
    maxConcurrency: 2,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));

  const owner = fixture.client();
  assert.equal((await owner.key(keyResponse.data.secret)).status, 200);
  const created = await owner.request("/api/jobs", {
    email: "browser-admin-crud@example.test",
    password: "fixture-original-password",
    totpSecret: "NB2W45DFOIZAQWER",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;
  await waitFor(async () => {
    const response = await owner.request(`/api/jobs/${jobId}`);
    return response.data?.job?.status === "completed";
  }, { message: "任务未在浏览器 CRUD 测试前完成" });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
    acceptDownloads: true,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  try {
    await login(page, fixture.baseUrl);
    await openJobs(page);
    const refresh = page.getByRole("button", { name: "刷新", exact: true });
    await refresh.click();

    const row = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-crud@example.test",
    });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "详情与日志", exact: true }).click();
    const logs = row.locator(".job-logs");
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText(
      "[automation]",
    );

    await logs.getByRole("button", { name: "复制协议日志" }).click();
    await expect(logs.getByRole("button", { name: "复制协议日志" })).toContainText("已复制");
    const downloadPromise = page.waitForEvent("download");
    await logs.getByRole("button", { name: "导出协议日志" }).click();
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /^job-.*-logs\.txt$/);

    page.once("dialog", (dialog) => dialog.accept());
    await logs.getByRole("button", { name: "清空服务端协议日志" }).click();
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText("暂无日志");
    await logs.getByRole("button", { name: "刷新协议日志" }).click();
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText("暂无日志");

    await row.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑任务配置" });
    await expect(editor).toBeVisible();
    await editor.getByLabel(/^登录密码/).fill("fixture-updated-password");
    await editor.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(editor).not.toBeVisible();

    await row.getByRole("button", { name: "编辑", exact: true }).click();
    const secondEditor = page.getByRole("dialog", { name: "编辑任务配置" });
    await secondEditor.getByLabel("清除登录密码", { exact: true }).check();
    await secondEditor.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(secondEditor).not.toBeVisible();
    await expect(row).toContainText("未保存密码");

    await page.getByRole("button", { name: "新建任务", exact: true }).click();
    const createEditor = page.getByRole("dialog", { name: "新建授权任务" });
    await createEditor.getByLabel("账号邮箱", { exact: true }).fill(
      "browser-admin-created@example.test",
    );
    await createEditor.getByLabel("登录密码", { exact: true }).fill("fixture-created-password");
    await createEditor.getByRole("button", { name: "创建任务", exact: true }).click();
    await expect(createEditor).not.toBeVisible();
    const createdRow = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-created@example.test",
    });
    await expect(createdRow).toBeVisible();

    page.once("dialog", (dialog) => dialog.accept());
    await createdRow.getByRole("button", { name: "删除", exact: true }).click();
    await expect(createdRow).toHaveCount(0);

    await page.screenshot({
      path: path.join(artifactRoot, "admin-jobs-crud.png"),
      fullPage: true,
    });
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("管理员任务浏览器链路：运行中编辑禁用，取消后恢复编辑", {
  timeout: 90_000,
}, async (t) => {
  let child;
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    spawnImpl() {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      return child;
    },
    terminateProtocolProcess(process, signal) {
      return process.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyResponse = await admin.request("/api/admin/keys", {
    name: "浏览器活动任务",
    modules: ["authorization"],
    maxConcurrency: 1,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));

  const owner = fixture.client();
  assert.equal((await owner.key(keyResponse.data.secret)).status, 200);
  const created = await owner.request("/api/jobs", {
    email: "browser-admin-active@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const secondCreated = await owner.request("/api/jobs", {
    email: "browser-admin-active-second@example.test",
  });
  assert.equal(secondCreated.status, 201, JSON.stringify(secondCreated.data));

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1024, height: 900 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  const page = await context.newPage();
  try {
    await login(page, fixture.baseUrl);
    await openJobs(page);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const row = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-active@example.test",
    });
    const secondRow = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-active-second@example.test",
    });
    await expect(row).toBeVisible();
    await expect(secondRow).toBeVisible();
    await expect(row.locator(".status-badge")).toHaveClass(/starting|working|queued/);
    await expect(row.getByRole("button", { name: "编辑", exact: true })).toBeDisabled();

    const logRequests = new Map();
    page.on("request", (request) => {
      const match = /\/api\/jobs\/([^/]+)\/logs$/.exec(request.url());
      if (match && request.method() === "GET") {
        logRequests.set(match[1], (logRequests.get(match[1]) || 0) + 1);
      }
    });
    await row.getByRole("button", { name: "详情与日志", exact: true }).click();
    const firstLogs = row.getByRole("log", { name: "协议日志内容" });
    await expect(firstLogs).toBeVisible();
    await expect.poll(() => logRequests.get(created.data.job.id) || 0).toBeGreaterThan(0);
    await secondRow.getByRole("button", { name: "详情与日志", exact: true }).click();
    const secondLogs = secondRow.getByRole("log", { name: "协议日志内容" });
    await expect(secondLogs).toBeVisible();
    await expect(firstLogs).toHaveCount(0);
    await expect.poll(() => logRequests.get(secondCreated.data.job.id) || 0).toBeGreaterThan(0);
    const firstRequestCount = logRequests.get(created.data.job.id) || 0;
    await page.waitForTimeout(2_500);
    assert.equal(
      logRequests.get(created.data.job.id) || 0,
      firstRequestCount,
      "切换到第二个任务后不得继续轮询第一个任务日志",
    );
    await secondRow.getByRole("button", { name: "收起详情", exact: true }).click();
    const secondRequestCount = logRequests.get(secondCreated.data.job.id) || 0;
    await page.waitForTimeout(2_500);
    assert.equal(
      logRequests.get(secondCreated.data.job.id) || 0,
      secondRequestCount,
      "收起任务详情后不得继续轮询日志",
    );
    await page.getByRole("link", { name: /概览/ }).click();
    await page.waitForTimeout(1_500);
    assert.equal(
      logRequests.get(secondCreated.data.job.id) || 0,
      secondRequestCount,
      "离开任务页后不得继续轮询日志",
    );
    await openJobs(page);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const refreshedRow = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-active@example.test",
    });
    await expect(refreshedRow).toBeVisible();

    await refreshedRow.getByRole("button", { name: "取消", exact: true }).click();
    await expect(refreshedRow.locator(".status-badge")).toHaveClass(/canceled/);
    await expect(refreshedRow.getByRole("button", { name: "编辑", exact: true })).toBeEnabled();
    const retryResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/jobs/${created.data.job.id}/retry`)
      && response.request().method() === "POST");
    await refreshedRow.getByRole("button", { name: "重试", exact: true }).click();
    await retryResponse;
    await expect(refreshedRow.locator(".status-badge")).toHaveClass(/queued|starting|working/);
    await expect(refreshedRow.getByRole("button", { name: "编辑", exact: true })).toBeDisabled();
    await refreshedRow.getByRole("button", { name: "取消", exact: true }).click();
    await expect(refreshedRow.locator(".status-badge")).toHaveClass(/canceled/);
    await expect(refreshedRow.getByRole("button", { name: "重新登录", exact: true })).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    const reloginResponse = page.waitForResponse((response) =>
      response.url().endsWith(`/api/jobs/${created.data.job.id}/relogin`)
      && response.request().method() === "POST");
    await refreshedRow.getByRole("button", { name: "重新登录", exact: true }).click();
    await reloginResponse;
    await expect(refreshedRow.locator(".status-badge")).toHaveClass(/queued|starting|working/);
    await refreshedRow.getByRole("button", { name: "取消", exact: true }).click();
    await expect(refreshedRow.locator(".status-badge")).toHaveClass(/canceled/);
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("管理员任务日志与编辑器浏览器契约：错误恢复、焦点、主题和窄屏布局", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const created = await admin.request("/api/jobs", {
    email: "browser-admin-visual@example.test",
    password: "fixture-visual-password",
    totpSecret: "NB2W45DFOIZAQWER",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;
  await waitFor(async () => {
    const response = await admin.request(`/api/jobs/${jobId}`);
    return response.data?.job?.status === "completed";
  }, { message: "视觉契约任务未完成" });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
    acceptDownloads: true,
  });
  const page = await context.newPage();
  try {
    await login(page, fixture.baseUrl);
    await openJobs(page);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const row = page.locator(".admin-job-row").filter({
      hasText: "browser-admin-visual@example.test",
    });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "详情与日志", exact: true }).click();
    const logs = row.locator(".job-logs");
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText("[automation]");

    await page.screenshot({
      path: path.join(artifactRoot, "admin-jobs-light-1440.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "暗色", exact: true }).click();
    await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", "dark");
    await assertReadableText(page, [
      ".admin-brand small",
      ".admin-nav-group h2",
      ".admin-muted",
      ".admin-job-account strong",
      ".admin-job-owner",
      ".admin-job-facts dd",
      ".job-logs__title strong",
      ".job-logs__viewport pre",
      ".job-logs__button",
      ".status-badge",
    ]);
    await page.screenshot({
      path: path.join(artifactRoot, "admin-jobs-dark-1440.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "亮色", exact: true }).click();

    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: width < 500 ? 760 : 1000 });
      await page.waitForTimeout(100);
      const dimensions = await page.evaluate(
        () => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }),
      );
      assert.ok(
        dimensions.scrollWidth <= dimensions.innerWidth,
        `${width}px 任务页出现横向溢出：${JSON.stringify(dimensions)}`,
      );
      if (width === 320) {
        await page.screenshot({
          path: path.join(artifactRoot, "admin-jobs-320.png"),
          fullPage: true,
        });
      }
      const trigger = row.getByRole("button", { name: "编辑", exact: true });
      await trigger.click();
      const responsiveEditor = page.getByRole("dialog", { name: "编辑任务配置" });
      await expect(responsiveEditor).toBeVisible();
      const editorFits = await responsiveEditor.evaluate((element) => (
        element.getBoundingClientRect().width <= window.innerWidth
        && element.scrollWidth <= element.clientWidth
      ));
      assert.equal(editorFits, true, `${width}px 编辑器发生横向溢出`);
      await page.keyboard.press("Escape");
      await expect(responsiveEditor).toBeHidden();
    }
    await page.setViewportSize({ width: 1440, height: 1100 });

    const editTrigger = row.getByRole("button", { name: "编辑", exact: true });
    await editTrigger.focus();
    await editTrigger.click();
    const editor = page.getByRole("dialog", { name: "编辑任务配置" });
    await expect(editor).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).not.toBeVisible();
    await expect(editTrigger).toBeFocused();

    await editTrigger.click();
    const failedEditor = page.getByRole("dialog", { name: "编辑任务配置" });
    const draftInput = failedEditor.getByLabel(/^登录密码/);
    await draftInput.fill("fixture-unsaved-draft");
    const patchUrl = `${fixture.baseUrl}/api/jobs/${jobId}`;
    await page.route(patchUrl, async (route) => {
      if (route.request().method() === "PATCH") {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "保存任务配置失败 fixture" }),
        });
        return;
      }
      await route.continue();
    });
    await failedEditor.getByRole("button", { name: "保存配置", exact: true }).click();
    await expect(failedEditor.getByRole("alert")).toContainText("保存任务配置失败 fixture");
    await expect(draftInput).toHaveValue("fixture-unsaved-draft");
    await page.unroute(patchUrl);
    await failedEditor.getByRole("button", { name: "取消", exact: true }).click();
    await editTrigger.click();
    const reopenedEditor = page.getByRole("dialog", { name: "编辑任务配置" });
    await expect(reopenedEditor.getByLabel(/^登录密码/)).toHaveValue("");
    await reopenedEditor.getByRole("button", { name: "取消", exact: true }).click();

    const exportedText = await logs.getByRole("log", { name: "协议日志内容" }).innerText();
    const downloadPromise = page.waitForEvent("download");
    await logs.getByRole("button", { name: "导出协议日志" }).click();
    const download = await downloadPromise;
    assert.equal(await fs.readFile(await download.path(), "utf8"), exportedText);

    const logUrl = `${fixture.baseUrl}/api/jobs/${jobId}/logs`;
    let clearRequests = 0;
    const onRequest = (request) => {
      if (request.url() === logUrl && request.method() === "DELETE") clearRequests += 1;
    };
    page.on("request", onRequest);
    page.once("dialog", (dialog) => dialog.dismiss());
    await logs.getByRole("button", { name: "清空服务端协议日志" }).click();
    await page.waitForTimeout(250);
    assert.equal(clearRequests, 0, "取消清空后不得发送 DELETE");

    await page.route(logUrl, async (route) => {
      if (route.request().method() === "DELETE") {
        await route.fulfill({
          status: 502, contentType: "application/json",
          body: JSON.stringify({ error: "日志清空失败 fixture" }),
        });
      } else await route.continue();
    });
    page.once("dialog", (dialog) => dialog.accept());
    await logs.getByRole("button", { name: "清空服务端协议日志" }).click();
    await expect(logs.getByRole("alert")).toContainText("日志清空失败 fixture");
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toHaveText(exportedText);
    await page.unroute(logUrl);

    await page.route(logUrl, async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({ error: "日志读取失败 fixture" }),
        });
        return;
      }
      await route.continue();
    });
    await logs.getByRole("button", { name: "刷新协议日志" }).click();
    await expect(logs.getByRole("alert")).toContainText("日志读取失败 fixture");
    await page.unroute(logUrl);
    await logs.getByRole("button", { name: "重试", exact: true }).click();
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText("[automation]");

    page.off("request", onRequest);
    page.once("dialog", (dialog) => dialog.accept());
    await logs.getByRole("button", { name: "清空服务端协议日志" }).click();
    await expect(logs.getByRole("log", { name: "协议日志内容" })).toContainText("暂无日志");
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test("管理员任务浏览器契约：筛选分页钳位与无结果状态", {
  timeout: 120_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true, fingerprintCatalog: { list: async () => ["chrome146"] } });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const emails = Array.from({ length: 25 }, (_, index) =>
    `browser-admin-page-${String(index + 1).padStart(2, "0")}@example.test`);
  const results = await Promise.all(emails.map((email) => admin.request("/api/jobs", {
    email,
    password: "fixture-page-password",
  })));
  assert.ok(results.every((result) => [200, 201].includes(result.status)));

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
    const toolbar = page.locator(".admin-jobs-toolbar");
    const search = toolbar.getByLabel("按邮箱精确筛选");
    await expect(page.locator(".admin-pagination")).toContainText("25");
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");
    await page.waitForTimeout(3_300);
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");

    await search.fill(emails[0]);
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.locator(".admin-job-row")).toHaveCount(1);
    await expect(page.locator(".admin-job-row")).toContainText(emails[0]);
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("25");

    await search.fill("browser-admin-no-such@example.test");
    await toolbar.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("当前筛选没有匹配的任务");
    await toolbar.getByRole("button", { name: "清除筛选", exact: true }).click();
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(page.locator(".admin-pagination")).toContainText("第 2 页");

    for (let index = 0; index < 5; index += 1) {
      const lastRow = page.locator(".admin-job-row").last();
      await expect(lastRow).toBeVisible();
      page.once("dialog", (dialog) => dialog.accept());
      const deletion = page.waitForResponse((response) =>
        response.url().endsWith("/api/jobs/delete-batch") && response.request().method() === "POST");
      await lastRow.getByRole("button", { name: "删除", exact: true }).click();
      await deletion;
      await page.waitForTimeout(300);
    }
    await expect(page.locator(".admin-pagination")).toContainText("第 1 页");
    await expect(page.locator(".admin-pagination")).toContainText("20");
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});
