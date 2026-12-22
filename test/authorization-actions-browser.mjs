import assert from "node:assert/strict";
import { assertReadableText } from "./helpers/ui-contrast.mjs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import {
  createDatabaseFixture,
  installSessionCookie,
  seedAdminAccount,
  seedAuthorizationProxy,
  seedPublicAccess,
  writeMasterKeyFile,
} from "./helpers/database-fixture.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-authorization-actions-"));
const consolePort = await freePort();
const baseUrl = `http://127.0.0.1:${consolePort}`;
const databaseFixture = await createDatabaseFixture(null, { startDatabase: false });
await seedPublicAccess(databaseFixture.pool);
await seedAuthorizationProxy(databaseFixture.pool, databaseFixture.masterKey);
await seedAdminAccount(databaseFixture.pool);
await databaseFixture.releaseSetup();
const masterKeyFile = await writeMasterKeyFile(outputRoot, databaseFixture.masterKey);
const adminClient = createSessionClient(() => baseUrl);
const server = spawn(process.execPath, [
  path.join(projectRoot, "test", "console-test-entry.mjs"),
  "--port",
  String(consolePort),
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    NODE_ENV: "development",
    ...databaseFixture.env,
    SUB_CONVERT_MASTER_KEY_FILE: masterKeyFile,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    ONBOARDING_PROTOCOL_SCRIPT: path.join(projectRoot, "test", "mock-protocol-login.mjs"),
    TOSUB2_TLS_PROFILE: "chrome142",
  },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});

let serverLogs = "";
server.stdout.on("data", (chunk) => { serverLogs += String(chunk); });
server.stderr.on("data", (chunk) => { serverLogs += String(chunk); });
const serverExited = new Promise((resolve) => server.once("exit", resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function job(index, overrides = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    email: `fixture-${index}@example.test`,
    status: "completed",
    prompt: "授权已完成",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastOperationAt: "2026-01-01T00:00:00.000Z",
    lastOperationType: "initial_authorization",
    canDownload: index !== 1,
    resultSaved: index !== 1,
    canRegenerate: false,
    canRetry: false,
    canReauthorize: false,
    canForceRelogin: false,
    canSetupTotp: false,
    canAddPassword: false,
    ...overrides,
  };
}

const inputJobId = job(2).id;
const sparseActionJobId = job(501).id;
let inputStatus = "email_otp";
let sparseOnlyDownloadable = false;
const selection = Array.from({ length: 501 }, (_, index) => {
  const id = index + 1;
  return job(id, {
    status: id === 2 ? "email_otp" : id === 4 ? "failed" : "completed",
    canSetupTotp: id === 501,
    canAddPassword: id === 501,
    canForceRelogin: id === 501,
    canRegenerate: id === 3 || id === 501,
    canRetry: id === 4,
    canReauthorize: id === 501,
  });
});

function jobsPayload(page) {
  const start = (page - 1) * 20;
  const currentSelection = selection.map((item) => (
    sparseOnlyDownloadable
      ? {
        ...item,
        canDownload: item.id === sparseActionJobId,
        resultSaved: item.id === sparseActionJobId,
        ...(item.id === inputJobId ? { status: inputStatus } : {}),
      }
      : item.id === inputJobId ? { ...item, status: inputStatus } : item
  ));
  const jobs = currentSelection.slice(start, start + 20);
  return {
    jobs,
    stats: { active: 0, queued: 0, completed: selection.length },
    pagination: { page, pageSize: 20, total: selection.length, totalPages: 26, totalAll: selection.length },
  };
}

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/bootstrap`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`本地控制台未启动：\n${serverLogs}`);
}

async function waitForCondition(predicate, message, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error(message);
}

async function stopServer() {
  if (server.exitCode === null && server.connected) server.send({ type: "test-shutdown" });
  const stopped = await Promise.race([
    serverExited.then(() => true),
    delay(3_000).then(() => false),
  ]);
  if (!stopped && server.exitCode === null) server.kill("SIGKILL");
  await serverExited;
}

let browser;
let context;
let page;
let deadlineExpired = false;
const deadlineTimer = setTimeout(() => {
  deadlineExpired = true;
  void context?.close();
}, 180_000);
const browserErrors = [];

try {
  await waitForServer();
  const login = await adminClient.login();
  if (login.status !== 200) throw new Error(`管理员 Session 初始化失败：${JSON.stringify(login.data)}`);
  const seededSettings = await adminClient.request("/api/admin/settings", {
    integrations: {
      mail: {
        method: "POST",
        url: "https://mail-seed.fixture/messages",
        headers: { Authorization: "Bearer seed-mail-token" },
      },
      sms: {
        providerId: "smsbower",
        config: { apiKey: "seed-sms-key", service: "dr", country: "7", maxPrice: "0.18" },
      },
      sub2api: {
        baseUrl: "https://sub2api-seed.fixture",
        adminApiKey: "seed-sub2api-key",
        groupIds: [],
        proxyId: "",
        concurrency: 1,
        loadFactor: "",
        priority: "",
        modelWhitelist: "",
        codexFingerprintMode: "session",
        monitorEnabled: false,
      },
    },
  }, { method: "PATCH" });
  if (seededSettings.status !== 200) {
    throw new Error(`管理员集成 Fixture 初始化失败：${JSON.stringify(seededSettings.data)}`);
  }
  const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const launchOptions = { headless: true };
  if (process.platform === "win32") {
    try {
      await fs.access(edgePath);
      launchOptions.executablePath = edgePath;
    } catch {}
  }
  browser = await chromium.launch(launchOptions);
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, adminClient, baseUrl);
  const legacyStorageKey = "sub-convert.sub2api-upload-settings-v1";
  await context.addInitScript(({ key }) => {
    localStorage.setItem(key, JSON.stringify({ adminApiKey: "legacy-secret-fixture" }));
  }, { key: legacyStorageKey });
  page = await context.newPage();
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (["http:", "https:"].includes(requestUrl.protocol) && requestUrl.origin !== baseUrl) {
      await route.abort();
      return;
    }
    await route.continue();
  });
  let capabilityModules = { authorization: true, token_refresh: true };
  await page.route("**/api/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        modules: { ...body.modules, ...capabilityModules },
      },
    });
  });
  await page.route("**/api/jobs?page=*", async (route) => {
    const pageNumber = Number(new URL(route.request().url()).searchParams.get("page") || "1");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(jobsPayload(pageNumber)),
    });
  });
  const inputGate = deferred();
  const inputDone = deferred();
  let inputSeen = false;
  let inputRequestError = "";
  await page.route(`**/api/jobs/${inputJobId}/input`, async (route) => {
    inputSeen = true;
    try {
      await inputGate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ job: jobsPayload(1).jobs.find((item) => item.id === inputJobId) }),
      });
    } catch (error) {
      inputRequestError = error.message;
    } finally {
      inputDone.resolve();
    }
  });
  const logGate = deferred();
  let logRequestCount = 0;
  await page.route(`**/api/jobs/${inputJobId}/logs`, async (route) => {
    logRequestCount += 1;
    if (logRequestCount === 1) {
      await logGate.promise;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: inputJobId, logs: `fixture-log-${logRequestCount}` }),
    });
  });
  page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), legacyStorageKey), null);
  await page.locator('[data-view="relogin"]').click();
  await page.locator(".studio-advanced-launcher").click();
  const advancedDialog = page.locator(".studio-advanced-dialog");
  await expect(advancedDialog).toBeVisible();
  await page.locator("details.console-configuration > summary").click();
  const completedCapabilityRow = page.locator("tr.job-row").filter({ hasText: `fixture-3@example.test` });
  const failedCapabilityRow = page.locator("tr.job-row").filter({ hasText: `fixture-4@example.test` });
  await expect(completedCapabilityRow.getByRole("button", { name: "刷新授权", exact: true })).toBeVisible();
  await expect(failedCapabilityRow.getByRole("button", { name: "重新授权", exact: true })).toBeVisible();

  const reopenAdvancedConsole = async () => {
    await page.locator('[data-view="relogin"]').click();
    await page.locator(".studio-advanced-launcher").click();
    await expect(advancedDialog).toBeVisible();
    await page.locator("details.console-configuration > summary").click();
  };
  capabilityModules = { authorization: false, token_refresh: false };
  await page.reload({ waitUntil: "networkidle" });
  await reopenAdvancedConsole();
  await expect(page.locator("tr.job-row").filter({ hasText: "fixture-3@example.test" }).getByRole("button", { name: "刷新授权", exact: true })).toHaveCount(0);
  await expect(page.locator("tr.job-row").filter({ hasText: "fixture-4@example.test" }).getByRole("button", { name: "重新授权", exact: true })).toHaveCount(0);
  await expect(page.locator("tr.job-row").filter({ hasText: "fixture-2@example.test" }).getByRole("button", { name: "取消任务", exact: true })).toBeVisible();

  capabilityModules = { authorization: true, token_refresh: true };
  await page.reload({ waitUntil: "networkidle" });
  await reopenAdvancedConsole();
  await expect(page.locator("tr.job-row").filter({ hasText: "fixture-3@example.test" }).getByRole("button", { name: "刷新授权", exact: true })).toBeVisible();
  await expect(page.locator("tr.job-row").filter({ hasText: "fixture-4@example.test" }).getByRole("button", { name: "重新授权", exact: true })).toBeVisible();
  console.log("authorization actions: row capability gating passed (UI contract with mocked job state)");

  const checkInnerModal = async (openButton, modalName) => {
    await openButton.click();
    const modal = page.getByRole("dialog", { name: modalName });
    await expect(modal).toBeVisible();
    const focusables = modal.locator('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]');
    const count = await focusables.count();
    assert.ok(count >= 2, `${modalName} 应有至少两个可聚焦元素`);
    await focusables.first().focus();
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator(":focus")).toHaveJSProperty("outerHTML", await focusables.last().evaluate((node) => node.outerHTML));
    await focusables.last().focus();
    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).toHaveJSProperty("outerHTML", await focusables.first().evaluate((node) => node.outerHTML));
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
    await expect(advancedDialog).toBeVisible();
  };

  await checkInnerModal(
    page.locator(".sms-provider-toolbar").getByRole("button", { name: "配置" }),
    "接码平台配置",
  );
  await checkInnerModal(
    page.locator(".mail-request-toolbar").getByRole("button", { name: "配置" }),
    "邮件 API 请求配置",
  );
  await checkInnerModal(
    page.locator(".sub2api-toolbar").getByRole("button", { name: "配置" }),
    "Sub2API 配置",
  );
  await checkInnerModal(page.getByRole("button", { name: "批量添加", exact: true }), "批量添加账号");
  await checkInnerModal(page.getByRole("button", { name: "筛选账号" }), "筛选账号");
  console.log("authorization actions: nested dialogs passed");

  const inputRow = page.locator("tr.job-row").filter({ hasText: "fixture-2@example.test" });
  await inputRow.locator('input[placeholder="6 位邮箱验证码"]').fill("123456");
  await inputRow.locator('button[title="提交邮箱验证码"]').click();
  await waitForCondition(() => inputSeen, "延迟输入请求未发出");
  await expect(inputRow.getByRole("button", { name: "下载", exact: true })).toBeDisabled();
  inputStatus = "phone_otp";
  await expect(inputRow.getByRole("button", { name: "换号" })).toBeVisible();
  await expect(inputRow.getByRole("button", { name: "换号" })).toBeEnabled();
  await page.locator(".studio-advanced-close").click();
  await expect(advancedDialog).toBeHidden();
  inputGate.resolve();
  await inputDone.promise;
  assert.equal(inputRequestError, "", `关闭后的输入请求处理异常：${inputRequestError}`);
  await page.locator(".studio-advanced-launcher").click();
  await expect(advancedDialog).toBeVisible();
  await page.locator("details.console-configuration > summary").click();

  await inputRow.getByRole("button", { name: "查看日志" }).click();
  await waitForCondition(() => logRequestCount === 1, "首个延迟日志请求未发出");
  await delay(1_350);
  assert.equal(logRequestCount, 1, "首个日志请求未完成时不得并发轮询");
  logGate.resolve();
  await expect(page.locator(".job-logs__viewport pre")).toHaveText("fixture-log-1", { timeout: 1_000 });
  await assertReadableText(page, [".job-logs__viewport pre", ".job-logs__title"]);
  await inputRow.getByRole("button", { name: "收起日志" }).click();
  const rowDownloadGate = deferred();
  let rowDownloadSeen = false;
  await page.route(`**/api/jobs/${inputJobId}/download`, async (route) => {
    rowDownloadSeen = true;
    await rowDownloadGate.promise;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ type: "sub2api-data", accounts: [{ name: "row-download-fixture" }] }),
    });
  });
  const rowDownloadPromise = page.waitForEvent("download");
  await inputRow.getByRole("button", { name: "下载", exact: true }).click();
  await waitForCondition(() => rowDownloadSeen, "单行下载未发出");
  await expect(inputRow.getByRole("button", { name: "下载", exact: true })).toBeDisabled();
  await expect(inputRow.getByRole("button", { name: "换号", exact: true })).toBeDisabled();
  rowDownloadGate.resolve();
  await rowDownloadPromise;
  await expect(inputRow.getByRole("button", { name: "下载", exact: true })).toBeEnabled();
  await expect(inputRow.getByRole("button", { name: "换号", exact: true })).toBeEnabled();
  console.log("authorization actions: input lifecycle and sequential logs passed");

  const firstPageCheckboxes = page.locator(".job-table tbody input[type='checkbox']");
  await firstPageCheckboxes.nth(0).check();
  const selectionToolbar = page.locator(".selection-toolbar");
  await expect(selectionToolbar.getByRole("button", { name: "送到格式转换" })).toBeDisabled();
  await firstPageCheckboxes.nth(1).check();
  await expect(selectionToolbar.getByRole("button", { name: "送到格式转换" })).toBeEnabled();
  await selectionToolbar.getByRole("button", { name: "清除选择" }).click();

  const expectPage = async (pageNumber) => {
    await expect(page.locator(".pagination strong")).toHaveText(String(pageNumber));
    await expect(page.locator(".job-table tbody .job-row").first()).toContainText(`fixture-${(pageNumber - 1) * 20 + 1}@example.test`);
  };
  for (let pageNumber = 1; pageNumber <= 26; pageNumber += 1) {
    if (pageNumber !== 1) {
      await page.getByRole("button", { name: "下一页" }).click();
    }
    await expectPage(pageNumber);
    await page.locator('input[aria-label="选择当前页全部任务"]').check();
  }
  await expect(selectionToolbar).toContainText("跨页已选 501 条");

  const downloadGates = [];
  const downloadPayloads = [];
  await page.route("**/api/jobs/download-batch", async (route) => {
    const gate = deferred();
    downloadGates.push(gate);
    try {
      await gate.promise;
      downloadPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          accounts: [{ credentials: { email: `batch-${downloadGates.length}@example.test` } }],
          proxies: [{ id: downloadGates.length, host: "127.0.0.1" }],
        }),
      });
    } catch {}
  });
  const downloadPromise = page.waitForEvent("download");
  await selectionToolbar.getByRole("button", { name: "批量下载" }).click();
  await waitForCondition(() => downloadGates.length === 1, "批量下载首个分片未发出");
  downloadGates[0].resolve();
  await waitForCondition(() => downloadGates.length === 2, "批量下载第二个分片未发出");
  downloadGates[1].resolve();
  await waitForCondition(() => downloadGates.length === 3, "批量下载第三个分片未发出");
  downloadGates[2].resolve();
  const download = await downloadPromise;
  assert.deepEqual(downloadPayloads.map(({ ids }) => ids.length), [200, 200, 100]);
  const downloadedPath = await download.path();
  const downloadedPayload = JSON.parse(await fs.readFile(downloadedPath, "utf8"));
  assert.equal(downloadedPayload.accounts.length, 3, "分片下载结果必须合并账号");
  assert.equal(downloadedPayload.proxies.length, 3, "分片下载结果必须合并代理");
  console.log("authorization actions: cross-page selection and chunked download passed");

  const sourcePayloads = [];
  await page.unroute("**/api/jobs/download-batch");
  await page.route("**/api/jobs/export-source", async (route) => {
    const payload = route.request().postDataJSON();
    sourcePayloads.push(payload);
    if (sourcePayloads.length === 2) {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "分片导出失败 fixture" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { "content-disposition": 'attachment; filename="fixture.txt"' },
      contentType: "text/plain",
      body: `source-${sourcePayloads.length}\n`,
    });
  });
  await selectionToolbar.getByRole("button", { name: "导出原始信息" }).click();
  await waitForCondition(() => sourcePayloads.length === 2, "原始信息导出必须开始第二个分片");
  await expect(page.getByRole("alert")).toContainText("分片导出失败 fixture");
  await expect(selectionToolbar).toContainText("跨页已选 501 条");
  assert.deepEqual(sourcePayloads.map(({ ids }) => ids.length), [200, 200]);

  const commandPayloads = [];
  await page.route("**/api/jobs/setup-2fa-batch", async (route) => {
    const payload = route.request().postDataJSON();
    commandPayloads.push(payload);
    if (!payload.ids.includes(sparseActionJobId)) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "该分片没有符合条件的账号 fixture" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ started: 1, skipped: 0 }),
    });
  });
  await selectionToolbar.getByRole("button", { name: "批量设置 2FA" }).click();
  await waitForCondition(() => commandPayloads.length === 1, "稀疏资格批量命令未发出");
  assert.deepEqual(commandPayloads[0].ids, [sparseActionJobId], "批量命令必须先过滤合格任务再分片");
  await expect(selectionToolbar).toContainText("跨页已选 500 条");

  const previousPage = page.getByRole("button", { name: "上一页" });
  await selectionToolbar.getByRole("button", { name: "清除选择" }).click();
  for (let pageNumber = 25; pageNumber >= 1; pageNumber -= 1) {
    await previousPage.click();
    await expectPage(pageNumber);
  }
  await expect(previousPage).toBeDisabled();
  for (let pageNumber = 1; pageNumber <= 26; pageNumber += 1) {
    if (pageNumber !== 1) await page.getByRole("button", { name: "下一页" }).click();
    await expectPage(pageNumber);
    await page.locator('input[aria-label="选择当前页全部任务"]').check();
  }
  await expect(selectionToolbar).toContainText("跨页已选 501 条");

  const deletePayloads = [];
  await page.route("**/api/jobs/delete-batch", async (route) => {
    const payload = route.request().postDataJSON();
    deletePayloads.push(payload);
    if (deletePayloads.length === 2) {
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        body: JSON.stringify({ error: "第二删除分片失败 fixture" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ deleted: payload.ids.length }),
    });
  });
  await selectionToolbar.getByRole("button", { name: "批量删除" }).click();
  await waitForCondition(() => deletePayloads.length === 2, "批量删除第二分片未发出");
  await expect(page.getByRole("alert")).toContainText("第二删除分片失败 fixture");
  await expect(selectionToolbar).toContainText("跨页已选 301 条");
  assert.deepEqual(deletePayloads.map(({ ids }) => ids.length), [200, 200]);
  console.log("authorization actions: sparse commands and failed delete retention passed");

  const uploadPayloads = [];
  await page.route("**/api/sub2api/upload", async (route) => {
    const payload = route.request().postDataJSON();
    assert.deepEqual(Object.keys(payload).sort(), ["ids", "integrations"], "Sub2API 上传只提交任务 ID 和 Sub2API 配置");
    assert.deepEqual(Object.keys(payload.integrations || {}), ["sub2api"], "Sub2API 上传不得携带其他集成配置");
    uploadPayloads.push(payload);
    if (uploadPayloads.length === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          selected: payload.ids.length,
          uploaded: 199,
          skipped: 0,
          groupIds: [7],
          result: {
            total: payload.ids.length,
            created: 150,
            updated: 49,
            skipped: 0,
            failed: 1,
            items: payload.ids.map((jobId, index) => index === 199
              ? { jobId, index: index + 1, action: "failed" }
              : { jobId, index: index + 1, action: index < 150 ? "created" : "updated", account_id: 10_000 + index }).reverse(),
            errors: [{ index: 200, message: "fixture 账号凭据无效" }],
          },
        }),
      });
      return;
    }
    if (uploadPayloads.length === 3) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          selected: payload.ids.length,
          uploaded: 0,
          skipped: 0,
          groupIds: [7],
          result: {
            total: 1,
            created: 0,
            updated: 0,
            skipped: 1,
            failed: 0,
            items: [{ jobId: payload.ids[0], index: 1, action: "skipped", message: "账号已存在，按幂等规则跳过" }],
            warnings: [{ index: 1, message: "账号已存在，按幂等规则跳过" }],
          },
        }),
      });
      return;
    }
    if (uploadPayloads.length === 5 || uploadPayloads.length === 6) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          selected: 1,
          uploaded: 0,
          skipped: 0,
          groupIds: [7],
          result: uploadPayloads.length === 5 ? {
            total: 1, created: 0, updated: 0, skipped: 0, failed: 1,
            items: [{ jobId: payload.ids[0], index: 1, action: "failed", message: "fixture 全部导入失败" }],
          } : { total: 1, created: null, updated: 0, skipped: 0, failed: 0, items: [] },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        selected: payload.ids.length,
        uploaded: payload.ids.length,
        skipped: 0,
        groupIds: [7],
        result: {
          total: payload.ids.length,
          created: payload.ids.length,
          updated: 0,
          skipped: 0,
          failed: 0,
          items: payload.ids.map((jobId, index) => ({ jobId, index: index + 1, action: "created", account_id: 20_000 + index })),
          warnings: uploadPayloads.length === 7 ? [
            { index: 1, message: "fixture 上游提醒" },
            { index: 1, source: "binding", message: "远端已导入，本地巡检绑定保存未确认" },
          ] : [],
        },
      }),
    });
  });
  await selectionToolbar.getByRole("button", { name: "上传 Sub2API" }).click();
  await waitForCondition(() => uploadPayloads.length === 2, "Sub2API 部分失败后的后续分片未发出");
  await expect(selectionToolbar).toContainText("跨页已选 1 条");
  assert.deepEqual(uploadPayloads.map(({ ids }) => ids.length), [200, 101]);
  const uploadNotice = advancedDialog.getByRole("status").filter({ hasText: "已上传 300 条" });
  await expect(uploadNotice).toHaveClass(/app-feedback--warning/);
  await expect(uploadNotice).toContainText("新建 251，更新 49");
  await expect(uploadNotice).toContainText("失败 1 条：fixture 账号凭据无效");

  const unrelatedUploadRow = page.locator("tr.job-row").filter({ hasText: "fixture-501@example.test" });
  await unrelatedUploadRow.getByRole("checkbox").check();
  await expect(selectionToolbar).toContainText("跨页已选 2 条");
  await unrelatedUploadRow.getByRole("button", { name: "上传", exact: true }).click();
  await waitForCondition(() => uploadPayloads.length === 3, "单行上传未发出");
  assert.deepEqual(uploadPayloads[2].ids, [sparseActionJobId]);
  await expect(selectionToolbar).toContainText("跨页已选 2 条");
  await expect(advancedDialog.getByRole("status").filter({ hasText: "上游跳过 1 条" })).toContainText("账号已存在");
  await unrelatedUploadRow.getByRole("checkbox").uncheck();
  await expect(selectionToolbar).toContainText("跨页已选 1 条");
  await expect(selectionToolbar.getByRole("button", { name: "上传 Sub2API" })).toBeEnabled();

  for (const item of selection) item.canDownload = item.id === sparseActionJobId;
  sparseOnlyDownloadable = true;
  // useJobQuery 只缓存实际访问过的页面；重新走一遍 26 页让服务端
  // 的稀疏可下载状态同步到已缓存任务，再验证上传按钮的资格过滤。
  for (let pageNumber = 25; pageNumber >= 1; pageNumber -= 1) {
    await page.getByRole("button", { name: "上一页" }).click();
    await expectPage(pageNumber);
  }
  for (let pageNumber = 2; pageNumber <= 26; pageNumber += 1) {
    await page.getByRole("button", { name: "下一页" }).click();
    await expectPage(pageNumber);
  }
  await expect(selectionToolbar.getByRole("button", { name: "上传 Sub2API" })).toBeDisabled();
  await unrelatedUploadRow.getByRole("checkbox").check();
  await expect(selectionToolbar).toContainText("跨页已选 2 条");
  await selectionToolbar.getByRole("button", { name: "上传 Sub2API" }).click();
  await waitForCondition(() => uploadPayloads.length === 4, "稀疏资格上传未发出");
  assert.deepEqual(uploadPayloads[3].ids, [sparseActionJobId], "上传必须先过滤可下载任务再分片");
  await expect(selectionToolbar).toContainText("跨页已选 1 条");
  await expect(advancedDialog.getByRole("status").filter({ hasText: "跳过未完成任务 1 条" })).toBeVisible();
  console.log("authorization actions: partial, single-row and sparse uploads passed");

  await unrelatedUploadRow.getByRole("checkbox").check();
  await unrelatedUploadRow.getByRole("button", { name: "上传", exact: true }).click();
  await waitForCondition(() => uploadPayloads.length === 5, "全失败导入请求未发出");
  await expect(advancedDialog.getByRole("alert").filter({ hasText: "没有确认成功的上传" }))
    .toContainText("失败 1 条：fixture 全部导入失败");
  await expect(selectionToolbar).toContainText("跨页已选 2 条");
  await unrelatedUploadRow.getByRole("button", { name: "上传", exact: true }).click();
  await waitForCondition(() => uploadPayloads.length === 6, "异常导入响应请求未发出");
  await expect(page.getByRole("alert")).toContainText("上传响应格式无效");
  await expect(page.getByRole("alert")).toContainText("结果未确认 1 条");
  await expect(selectionToolbar).toContainText("跨页已选 2 条");
  await unrelatedUploadRow.getByRole("button", { name: "上传", exact: true }).click();
  await waitForCondition(() => uploadPayloads.length === 7, "异常响应后的再次上传未发出");
  await expect(selectionToolbar).toContainText("跨页已选 1 条");
  const bindingNotice = advancedDialog.getByRole("status").filter({ hasText: "已上传 1 条" });
  await expect(bindingNotice).toContainText("本地巡检绑定保存未确认");
  await expect(bindingNotice).toContainText("fixture 上游提醒");
  await expect(bindingNotice).toHaveClass(/app-feedback--warning/);
  console.log("authorization actions: failed and invalid upload results retained selection");

  const unexpectedBrowserErrors = browserErrors.filter(
    (error) => !error.includes("status of 502 (Bad Gateway)"),
  );
  assert.deepEqual(unexpectedBrowserErrors, [], `浏览器出现错误：${unexpectedBrowserErrors.join("\n")}`);
  console.log("authorization actions browser tests passed");
} catch (error) {
  error.message = `${deadlineExpired ? "高级动作浏览器测试超过 180 秒：\n" : ""}${error.message}\nConsole output:\n${serverLogs}`;
  throw error;
} finally {
  clearTimeout(deadlineTimer);
  await page?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopServer().catch(() => {});
  await fs.rm(outputRoot, { recursive: true, force: true });
  await databaseFixture.close();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const { port } = socket.address();
      socket.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
