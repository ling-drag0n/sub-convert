import assert from "node:assert/strict";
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
  seedPublicAccess,
  writeMasterKeyFile,
} from "./helpers/database-fixture.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-authorization-browser-"));
const consolePort = await freePort();
const baseUrl = `http://127.0.0.1:${consolePort}`;
const databaseFixture = await createDatabaseFixture(null, { startDatabase: false });
await seedPublicAccess(databaseFixture.pool);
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

const fixtureJob = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "completed-fixture@example.test",
  status: "completed",
  prompt: "授权已完成",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastOperationAt: "2026-01-01T00:00:00.000Z",
  lastOperationType: "initial_authorization",
  canDownload: true,
  resultSaved: true,
  canRegenerate: false,
  canRetry: false,
  canReauthorize: false,
  canForceRelogin: false,
  canSetupTotp: false,
  canAddPassword: false,
};

function jobsPayload() {
  return {
    jobs: [fixtureJob],
    stats: { active: 0, queued: 0, completed: 1 },
    pagination: { page: 1, pageSize: 20, total: 1, totalAll: 1, totalPages: 1 },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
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
  if (server.exitCode === null && server.connected) {
    server.send({ type: "test-shutdown" });
  }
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
const externalRequests = [];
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
        groupIds: ["11"],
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
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
  });
  await installSessionCookie(context, adminClient, baseUrl);
  page = await context.newPage();

  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (
      ["http:", "https:"].includes(requestUrl.protocol)
      && requestUrl.origin !== baseUrl
    ) {
      externalRequests.push(requestUrl.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.route("**/api/jobs?page=1", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(jobsPayload()),
    });
  });
  await page.route("**/api/jobs/selection", async (route) => {
    assert.deepEqual(route.request().postDataJSON(), { cursor: null });
    await route.fulfill({ json: { selection: [fixtureJob], nextCursor: null } });
  });
  page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  await page.locator('[data-view="relogin"]').click();
  await expect(page.locator("#relogin-view")).toBeVisible();

  await page.locator(".studio-advanced-launcher").click();
  const advancedDialog = page.locator(".studio-advanced-dialog");
  await expect(advancedDialog).toBeVisible();
  await expect(page.getByRole("heading", { name: "高级授权与集成" })).toBeVisible();
  await expect(page.locator("details.console-configuration > summary")).toBeVisible();
  await page.locator("details.console-configuration > summary").click();

  const smsToolbar = page.locator(".sms-provider-toolbar");
  const smsButton = smsToolbar.getByRole("button", { name: "配置" });
  await smsButton.click();
  const smsDialog = page.getByRole("dialog", { name: "接码平台配置" });
  await expect(smsDialog).toBeVisible();
  await smsDialog.getByRole("button", { name: "取消" }).click();
  await expect(smsDialog).toBeHidden();
  await smsButton.click();
  await smsDialog.getByRole("tab", { name: "SMSBower" }).click();
  const smsKey = smsDialog.locator('input[type="password"]');
  await smsKey.fill("old-sms-key-fixture");

  const smsRequests = [];
  const smsDone = [];
  const smsErrors = [];
  await page.route("**/api/sms-providers/smsbower/options", async (route) => {
    assert.deepEqual(route.request().postDataJSON(), {}, "读取短信选项不得上传集成密钥");
    const index = smsRequests.length;
    const gate = deferred();
    const complete = deferred();
    smsRequests.push(gate);
    smsDone.push(complete.promise);
    try {
      await gate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          options: index === 0
            ? [{ country: "1001", price: "9.99" }]
            : [{ country: "7", price: "0.18" }, { country: "1001", price: "0.42" }],
        }),
      });
    } catch (error) {
      smsErrors.push(error.message);
    } finally {
      complete.resolve();
    }
  });

  await smsDialog.getByRole("button", { name: "查询价格" }).click();
  await waitForCondition(() => smsRequests.length === 1, "SMSBower 首次价格请求未发出");
  await smsKey.fill("new-sms-key-fixture");
  await smsDialog.getByRole("button", { name: "查询价格" }).click();
  await waitForCondition(() => smsRequests.length === 2, "SMSBower 第二次价格请求未发出");
  smsRequests[0].resolve();
  smsRequests[1].resolve();
  await Promise.all(smsDone);
  await expect(smsDialog.locator('select[aria-label="SMSBower 国家与价格"]')).toHaveValue("7");
  await smsDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(smsDialog).toBeHidden();

  const mailToolbar = page.locator(".mail-request-toolbar");
  const mailButton = mailToolbar.getByRole("button", { name: "配置" });
  await mailButton.click();
  const mailDialog = page.getByRole("dialog", { name: "邮件 API 请求配置" });
  await expect(mailDialog).toBeVisible();
  await mailDialog.getByRole("button", { name: "取消" }).click();
  await expect(mailDialog).toBeHidden();
  await mailButton.click();
  await mailDialog.getByRole("tab", { name: "POST" }).click();
  await mailDialog.locator('input[type="url"]').fill("http://mail-api.fixture/messages");
  await mailDialog.locator("textarea").fill("{");
  await mailDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(mailDialog.getByRole("alert")).toHaveText("请求头必须是有效的 JSON 对象");
  await mailDialog.locator("textarea").fill('{"Authorization":"Bearer fixture-mail-token"}');
  await page.route("**/api/admin/settings", async (route) => {
    const payload = route.request().postDataJSON();
    if (route.request().method() !== "PATCH" || !payload?.integrations?.mail) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: "邮件配置保存失败 fixture" }),
    });
  });
  await mailDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(mailDialog.getByRole("alert")).toHaveText("邮件配置保存失败 fixture");
  await page.unroute("**/api/admin/settings");
  let successfulMailSaves = 0;
  await page.route("**/api/admin/settings", async (route) => {
    const payload = route.request().postDataJSON();
    if (route.request().method() === "PATCH" && payload?.integrations?.mail) successfulMailSaves += 1;
    await route.continue();
  });
  await mailDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(mailDialog).toBeHidden();
  await page.waitForLoadState("networkidle");
  assert.equal(successfulMailSaves, 1, "一次邮件配置保存只能发送一次同步请求");
  await page.unroute("**/api/admin/settings");

  const mailRaceGate = deferred();
  const mailRaceDone = deferred();
  let mailRaceSeen = false;
  let mailRaceFulfilled = false;
  let mailRaceError = "";
  await page.route("**/api/admin/settings", async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.fallback();
      return;
    }
    let payload;
    try {
      payload = route.request().postDataJSON();
    } catch {
      await route.fallback();
      return;
    }
    if (payload?.integrations?.mail?.headers?.["X-Race"] !== "old") {
      await route.fallback();
      return;
    }
    mailRaceSeen = true;
    try {
      await mailRaceGate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          integrations: {
            mail: {
              method: payload.integrations.mail.method,
              url: payload.integrations.mail.url,
              headers: { configured: true },
            },
          },
        }),
      });
      mailRaceFulfilled = true;
    } catch (error) {
      mailRaceError = error.message;
    } finally {
      mailRaceDone.resolve();
    }
  });
  await mailButton.click();
  await expect(mailDialog).toBeVisible();
  await mailDialog.getByRole("tab", { name: "POST" }).click();
  await mailDialog.locator('input[type="url"]').fill("http://mail-race-old.fixture/messages");
  await mailDialog.locator("textarea").fill('{"X-Race":"old"}');
  await mailDialog.getByRole("button", { name: "保存配置" }).click();
  await waitForCondition(() => mailRaceSeen, "邮件延迟保存请求未发出");
  await page.locator(".studio-advanced-close").evaluate((button) => button.click());
  await expect(advancedDialog).toBeHidden();
  await page.locator(".studio-advanced-launcher").click();
  await expect(advancedDialog).toBeVisible();
  await page.locator("details.console-configuration > summary").click();
  await expect(mailButton).toBeVisible();
  await mailButton.click();
  await expect(mailDialog).toBeVisible();
  await mailDialog.getByRole("tab", { name: "POST" }).click();
  await mailDialog.locator('input[type="url"]').fill("http://mail-race-new.fixture/messages");
  await mailDialog.locator("textarea").fill('{"X-Race":"new"}');
  mailRaceGate.resolve();
  await mailRaceDone.promise;
  await expect(mailDialog).toBeVisible();
  await expect(mailDialog.locator("textarea")).toHaveValue('{"X-Race":"new"}');
  await page.unroute("**/api/admin/settings");
  await mailDialog.getByRole("button", { name: "取消" }).click();
  await expect(mailDialog).toBeHidden();

  const subToolbar = page.locator(".sub2api-toolbar");
  const subButton = subToolbar.getByRole("button", { name: "配置" });
  await subButton.click();
  const subDialog = page.getByRole("dialog", { name: "Sub2API 配置" });
  await expect(subDialog).toBeVisible();
  const subBaseUrl = subDialog.locator('input[type="url"]');
  const subApiKey = subDialog.locator('input[type="password"]');
  await subBaseUrl.fill("http://sub2api-old.fixture");
  await subApiKey.fill("sub2api-key-fixture");

  const subRequests = [];
  const subDone = [];
  const subErrors = [];
  await page.route("**/api/sub2api/options", async (route) => {
    assert.deepEqual(route.request().postDataJSON(), {}, "读取 Sub2API 选项不得上传集成密钥");
    const index = subRequests.length;
    const gate = deferred();
    const complete = deferred();
    subRequests.push(gate);
    subDone.push(complete.promise);
    try {
      await gate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          groups: index === 0
            ? [{ id: 11, name: "旧号池" }]
            : [{ id: 22, name: "新号池" }],
          proxies: [{ id: 31, name: "fixture-proxy", protocol: "http", host: "127.0.0.1", port: 8080 }],
        }),
      });
    } catch (error) {
      subErrors.push(error.message);
    } finally {
      complete.resolve();
    }
  });

  await subDialog.getByRole("button", { name: "刷新号池" }).click();
  await waitForCondition(() => subRequests.length === 1, "Sub2API 首次号池请求未发出");
  await subBaseUrl.fill("http://sub2api-new.fixture");
  subRequests[0].resolve();
  await subDone[0];
  await expect(subDialog).not.toContainText("旧号池");
  await page.route("**/api/admin/settings", async (route) => {
    const payload = route.request().postDataJSON();
    if (route.request().method() !== "PATCH" || !payload?.integrations?.sub2api) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: "Sub2API 保存失败 fixture" }),
    });
  });
  await subDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(subDialog.getByRole("alert")).toHaveText("Sub2API 保存失败 fixture");
  await page.unroute("**/api/admin/settings");
  await subDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(subDialog).toBeHidden();
  await subButton.click();
  await expect(subDialog).toBeVisible();
  await subDialog.getByRole("button", { name: "取消" }).click();
  await expect(subDialog).toBeHidden();

  const subRaceGate = deferred();
  const subRaceDone = deferred();
  let subRaceSeen = false;
  let subRaceFulfilled = false;
  let subRaceError = "";
  await page.route("**/api/admin/settings", async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.fallback();
      return;
    }
    let payload;
    try {
      payload = route.request().postDataJSON();
    } catch {
      await route.fallback();
      return;
    }
    if (payload?.integrations?.sub2api?.baseUrl !== "http://sub2api-race-old.fixture") {
      await route.fallback();
      return;
    }
    subRaceSeen = true;
    try {
      await subRaceGate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          integrations: {
            sub2api: {
              baseUrl: payload.integrations.sub2api.baseUrl,
              adminApiKey: { configured: true },
            },
          },
        }),
      });
      subRaceFulfilled = true;
    } catch (error) {
      subRaceError = error.message;
    } finally {
      subRaceDone.resolve();
    }
  });
  await subButton.click();
  await expect(subDialog).toBeVisible();
  await subBaseUrl.fill("http://sub2api-race-old.fixture");
  await subDialog.getByRole("button", { name: "保存配置" }).click();
  await waitForCondition(() => subRaceSeen, "Sub2API 延迟保存请求未发出");
  await page.locator(".studio-advanced-close").evaluate((button) => button.click());
  await expect(advancedDialog).toBeHidden();
  await page.locator(".studio-advanced-launcher").click();
  await expect(advancedDialog).toBeVisible();
  await page.locator("details.console-configuration > summary").click();
  await expect(subButton).toBeVisible();
  await subButton.click();
  await expect(subDialog).toBeVisible();
  await subBaseUrl.fill("http://sub2api-race-new.fixture");
  subRaceGate.resolve();
  await subRaceDone.promise;
  await expect(subDialog).toBeVisible();
  await expect(subBaseUrl).toHaveValue("http://sub2api-race-new.fixture");
  await page.unroute("**/api/admin/settings");
  await subDialog.getByRole("button", { name: "取消" }).click();
  await expect(subDialog).toBeHidden();

  await subButton.click();
  await expect(subDialog).toBeVisible();
  await subDialog.locator(".sub2api-monitor-toggle input[type='checkbox']").check();
  await subDialog.getByRole("button", { name: "保存配置" }).click();
  await expect(subDialog).toBeHidden();
  await subButton.click();
  await expect(subDialog).toBeVisible();
  const monitorCheckButton = subDialog.getByRole("button", { name: "立即巡检" });
  await expect(monitorCheckButton).toBeVisible();
  const monitorRaceGate = deferred();
  const monitorRaceDone = deferred();
  let monitorRaceSeen = false;
  let monitorRaceFulfilled = false;
  let monitorRaceError = "";
  await page.route("**/api/sub2api/monitor/check", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    monitorRaceSeen = true;
    try {
      await monitorRaceGate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          configured: true,
          enabled: true,
          running: false,
          lastCheckAt: null,
          nextCheckAt: null,
          lastError: null,
          lastResult: { checked: 0 },
          intervalMinutes: 5,
        }),
      });
      monitorRaceFulfilled = true;
    } catch (error) {
      monitorRaceError = error.message;
    } finally {
      monitorRaceDone.resolve();
    }
  });
  await monitorCheckButton.click();
  await waitForCondition(() => monitorRaceSeen, "手动号池巡检请求未发出");
  await page.locator(".studio-advanced-close").evaluate((button) => button.click());
  await expect(advancedDialog).toBeHidden();
  monitorRaceGate.resolve();
  await monitorRaceDone.promise;
  await page.unroute("**/api/sub2api/monitor/check");
  assert.equal(mailRaceFulfilled || Boolean(mailRaceError), true, "邮件延迟保存响应未完成释放");
  assert.equal(subRaceFulfilled || Boolean(subRaceError), true, "Sub2API 延迟保存响应未完成释放");
  assert.equal(monitorRaceFulfilled || Boolean(monitorRaceError), true, "手动巡检延迟响应未完成释放");

  await page.locator(".studio-advanced-launcher").click();
  await expect(advancedDialog).toBeVisible();
  await expect(page.getByRole("button", { name: "导入本机授权结果" })).toBeVisible();

  const downloadGate = deferred();
  const downloadDone = deferred();
  let downloadSeen = false;
  let downloadFulfilled = false;
  let downloadError = "";
  await page.route("**/api/jobs/download-batch", async (route) => {
    downloadSeen = true;
    try {
      await downloadGate.promise;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          accounts: [{
            credentials: {
              email: "delayed-import@example.test",
              access_token: "delayed-access-fixture",
              refresh_token: "delayed-refresh-fixture",
              id_token: "delayed-id-fixture",
            },
          }],
          proxies: [],
        }),
      });
      downloadFulfilled = true;
    } catch (error) {
      downloadError = error.message;
    } finally {
      downloadDone.resolve();
    }
  });

  await page.getByRole("button", { name: "导入本机授权结果" }).click();
  await waitForCondition(() => downloadSeen, "延迟下载请求未发出");
  await page.locator(".studio-advanced-close").click();
  await expect(advancedDialog).toBeHidden();
  await delay(100);
  downloadGate.resolve();
  await downloadDone.promise;
  await page.locator('[data-view="convert"]').click();
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  await expect(page.locator("#account-rows")).not.toContainText("delayed-import@example.test");
  await expect(page.locator("#tab-account-count")).toHaveText("0");

  assert.deepEqual(externalRequests, [], "浏览器发起了未允许的外部请求");
  const unexpectedBrowserErrors = browserErrors.filter(
    (error) => !error.includes("status of 502 (Bad Gateway)"),
  );
  assert.deepEqual(unexpectedBrowserErrors, [], `浏览器控制台出现错误：${unexpectedBrowserErrors.join("\n")}`);
  assert.equal(
    browserErrors.filter((error) => error.includes("status of 502 (Bad Gateway)")).length,
    2,
    "预期的两个保存失败响应未完整到达浏览器",
  );
  assert.equal(smsErrors.length, 0, `SMSBower 路由释放失败：${smsErrors.join("\n")}`);
  assert.equal(subErrors.length, 0, `Sub2API 路由释放失败：${subErrors.join("\n")}`);
  assert.equal(downloadFulfilled || Boolean(downloadError), true, "延迟下载响应未完成释放");
  console.log("authorization settings browser tests passed");
} catch (error) {
  error.message = `${error.message}\nConsole output:\n${serverLogs}`;
  throw error;
} finally {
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
      socket.close((error) => error ? reject(error) : resolve(port));
    });
  });
}
