import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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
await fs.mkdir(path.join(projectRoot, "artifacts", "screenshots"), { recursive: true });
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-personal-settings-"));
const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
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
  String(port),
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
let browser;
let context;
let page;

async function waitForServer() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseUrl}/api/bootstrap`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`本地控制台未启动：\n${serverLogs}`);
}

async function stopServer() {
  if (server.exitCode === null && server.connected) server.send({ type: "test-shutdown" });
  const stopped = await Promise.race([
    serverExited.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3_000)),
  ]);
  if (!stopped && server.exitCode === null) server.kill("SIGKILL");
  await serverExited;
}

async function readPersonal(scope) {
  const storageKey = `sub-convert:personal-settings:v1:${encodeURIComponent(scope)}`;
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? { key, value: JSON.parse(raw) } : null;
  }, storageKey);
}

async function installBrowserClient(client) {
  await context.clearCookies();
  await installSessionCookie(context, client, baseUrl);
}

async function refreshBrowserIdentity() {
  const previousWorkspace = await page.locator(".authorization-console").elementHandle();
  assert.ok(previousWorkspace, "切换身份前应存在当前工作区");
  const refreshed = page.waitForResponse((response) => (
    new URL(response.url()).pathname === "/api/bootstrap"
      && response.request().method() === "GET"
  ));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal((await refreshed).status(), 200);
  // focus 仅发起异步刷新；等旧工作区卸载后再展开新身份的配置。
  // 否则 openAdvanced 会操作旧 details，新工作区挂载后仍保持折叠。
  await expect.poll(() => previousWorkspace.evaluate((element) => element.isConnected)).toBe(false);
  await previousWorkspace.dispose();
  await expect(page.locator(".authorization-console")).toBeVisible();
}

async function openAdvanced() {
  const dialog = page.locator(".studio-advanced-dialog");
  if (!(await dialog.isVisible())) {
    await page.locator('[data-view="relogin"]').click();
    await expect(page.locator("#relogin-view")).toBeVisible();
    await page.locator(".studio-advanced-launcher").click();
    await expect(dialog).toBeVisible();
  }
  // 切换工作区后外层弹窗仍可见，内部配置面板会随新身份重新挂载。
  const configuration = page.locator("details.console-configuration");
  await expect(configuration.locator("summary")).toBeVisible();
  if (!(await configuration.evaluate((node) => node.open))) await configuration.locator("summary").click();
  return dialog;
}

async function assertPrivateDialogResponsive(dialog, label) {
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(dialog).toBeVisible();
    const layout = await page.evaluate(() => {
      const element = document.querySelector('[role="dialog"]:not([hidden])');
      const box = element?.getBoundingClientRect();
      return {
        viewportWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        left: box?.left ?? -1,
        right: box?.right ?? -1,
      };
    });
    assert.ok(layout.scrollWidth <= layout.viewportWidth, `${label} ${width}px 出现横向溢出：${JSON.stringify(layout)}`);
    assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1, `${label} ${width}px 弹窗越界：${JSON.stringify(layout)}`);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

try {
  await waitForServer();
  const login = await adminClient.login();
  assert.equal(login.status, 200, `管理员 Session 初始化失败：${JSON.stringify(login.data)}`);
  const settings = await adminClient.request("/api/admin/settings", {
    policies: {
      authorization: "key",
      sms: "key",
      sub2api_upload: "key",
    },
    integrations: {
      mail: {
        method: "POST",
        url: "https://mail-default.fixture/messages",
        headers: { Authorization: "Bearer default-mail-token" },
      },
      sms: {
        providerId: "smsbower",
        config: { apiKey: "default-sms-key", service: "dr", country: "7", maxPrice: "0.18" },
      },
      sub2api: {
        baseUrl: "https://sub2api-default.fixture",
        adminApiKey: "default-sub2api-key",
        groupIds: ["11"],
        monitorEnabled: true,
      },
    },
  }, { method: "PATCH" });
  assert.equal(settings.status, 200, `管理员 Fixture 初始化失败：${JSON.stringify(settings.data)}`);

  const createKey = async (name, modules) => {
    const response = await adminClient.request("/api/admin/keys", {
      name,
      modules,
      maxConcurrency: 2,
    });
    assert.equal(response.status, 201, `${name} Key 创建失败：${JSON.stringify(response.data)}`);
    return response.data;
  };
  const keyA = await createKey("浏览器工作区 A", ["authorization", "sms", "sub2api_upload"]);
  const keyB = await createKey("浏览器工作区 B", ["authorization", "sms", "sub2api_upload"]);
  const limitedKey = await createKey("仅授权工作区", ["authorization"]);
  const scopeA = `key:key:${keyA.id}`;
  const scopeB = `key:key:${keyB.id}`;
  const keyAClient = createSessionClient(() => baseUrl);
  const keyBClient = createSessionClient(() => baseUrl);
  const limitedClient = createSessionClient(() => baseUrl);
  assert.equal((await keyAClient.key(keyA.secret)).status, 200);
  assert.equal((await keyBClient.key(keyB.secret)).status, 200);
  assert.equal((await limitedClient.key(limitedKey.secret)).status, 200);

  const executablePath = await fs.access("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
    .then(() => "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
    .catch(() => undefined);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await installSessionCookie(context, keyAClient, baseUrl);
  page = await context.newPage();

  const adminSettingWrites = [];
  const externalRequests = [];
  const browserErrors = [];
  let monitorCheckRequests = 0;
  let monitorStatusRequests = 0;
  let monitorStatusUnavailable = true;
  let monitorStatusError = null;
  let monitorStatusEnabled = true;
  let monitorStatusConfigured = true;
  page.on("request", (request) => {
    const requestUrl = new URL(request.url());
    if (requestUrl.pathname === "/api/admin/settings" && request.method() !== "GET") adminSettingWrites.push(request);
    if (requestUrl.origin !== baseUrl && ["http:", "https:"].includes(requestUrl.protocol)) externalRequests.push(requestUrl.href);
  });
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== baseUrl && ["http:", "https:"].includes(requestUrl.protocol)) return route.abort();
    return route.continue();
  });
  await page.route("**/api/jobs?page=1", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({
      json: {
        jobs: [], stats: { active: 0, queued: 0, completed: 0 },
        pagination: { page: 1, pageSize: 20, total: 0, totalAll: 0, totalPages: 1 },
      },
    });
  });
  await page.route("**/api/sub2api/monitor", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    monitorStatusRequests += 1;
    if (monitorStatusUnavailable) {
      return route.fulfill({ status: 502, json: { error: "fixture 巡检状态暂不可用" } });
    }
    return route.fulfill({
      json: {
        configured: monitorStatusConfigured,
        enabled: monitorStatusEnabled,
        running: false,
        lastCheckAt: null,
        nextCheckAt: null,
        lastError: monitorStatusError,
        lastResult: null,
        intervalMinutes: 5,
      },
    });
  });
  await page.route("**/api/sub2api/monitor/check", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    monitorCheckRequests += 1;
    return route.fulfill({
      json: {
        configured: true,
        enabled: true,
        running: false,
        lastCheckAt: new Date().toISOString(),
        nextCheckAt: null,
        lastError: null,
        lastResult: { checked: 0 },
        intervalMinutes: 5,
        result: { checked: 0 },
      },
    });
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  const dialog = await openAdvanced();

  const mailButton = page.locator(".mail-request-toolbar").getByRole("button", { name: "配置" });
  await mailButton.click();
  const mailDialog = page.getByRole("dialog", { name: "邮件 API 请求配置" });
  await expect(mailDialog).toBeVisible();
  await expect(mailDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(mailDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await assertPrivateDialogResponsive(mailDialog, "Key 邮件个人配置");
  await page.screenshot({
    path: path.join(projectRoot, "artifacts", "screenshots", "personal-default-settings.png"),
    fullPage: true,
  });
  await mailDialog.getByRole("tab", { name: "POST" }).click();
  await mailDialog.locator('input[type="url"]').fill("https://mail-personal.fixture/messages");
  await mailDialog.locator("textarea").fill('{"Authorization":"Bearer personal-mail-token"}');
  await mailDialog.locator("details.mail-retrieval-options summary").click();
  await mailDialog.getByLabel("邮件正文地址模板").fill("/reader/{cursor}/body");
  await mailDialog.getByLabel("邮件列表字段路径").fill("data.messages");
  await assertPrivateDialogResponsive(mailDialog, "通用列表与正文配置");
  await mailDialog.getByRole("button", { name: "保存到本机" }).click();
  await expect(mailDialog).toBeHidden();
  const mailSettings = (await readPersonal(scopeA))?.value;
  assert.equal(mailSettings.mail.source, "personal");
  assert.equal(mailSettings.mail.config.url, "https://mail-personal.fixture/messages");
  assert.equal(mailSettings.mail.config.headers.Authorization, "Bearer personal-mail-token");
  assert.equal(mailSettings.mail.config.detailUrl, "/reader/{cursor}/body");
  assert.equal(mailSettings.mail.config.messagesPath, "data.messages");
  assert.equal(adminSettingWrites.length, 0, "个人邮件配置不应写入后台 settings");

  const personalBeforeCancel = JSON.stringify(await readPersonal(scopeA));
  await mailButton.click();
  await expect(mailDialog.locator('input[type="url"]')).toHaveValue("https://mail-personal.fixture/messages");
  await mailDialog.locator("details.mail-retrieval-options summary").click();
  await expect(mailDialog.getByLabel("邮件正文地址模板")).toHaveValue("/reader/{cursor}/body");
  await expect(mailDialog.getByLabel("邮件列表字段路径")).toHaveValue("data.messages");
  console.log("通用邮件列表/正文配置：浏览器填写、保存、回显与响应式布局通过");
  await expect(mailDialog.locator("textarea")).toHaveValue(JSON.stringify({
    Authorization: "Bearer personal-mail-token",
  }, null, 2));
  await mailDialog.locator("textarea").fill('{"Authorization":"Bearer changed-but-cancelled"}');
  await mailDialog.getByRole("button", { name: "取消" }).click();
  assert.equal(JSON.stringify(await readPersonal(scopeA)), personalBeforeCancel, "取消个人配置编辑不应写入本机存储");

  const smsButton = page.locator(".sms-provider-toolbar").getByRole("button", { name: "配置" });
  await smsButton.click();
  const smsDialog = page.getByRole("dialog", { name: "接码平台配置" });
  await expect(smsDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(smsDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await assertPrivateDialogResponsive(smsDialog, "Key 短信个人配置");
  await smsDialog.getByRole("tab", { name: "SMSBower" }).click();
  await smsDialog.locator('input[type="password"]').fill("personal-sms-key");
  let smsOptionsBody;
  let smsOptionsFailed = true;
  await page.route("**/api/sms-providers/smsbower/options", async (route) => {
    smsOptionsBody = route.request().postDataJSON();
    await route.fulfill(smsOptionsFailed
      ? { status: 502, json: { error: "fixture 接码平台暂不可用" } }
      : { json: { providerId: "smsbower", options: [
        { country: "7", title: "测试国家甲", price: "0.18", count: 8 },
        { country: "8", title: "测试国家乙", price: "0.21", count: 12 },
      ] } });
  });
  await smsDialog.getByRole("button", { name: "查询价格" }).click();
  await expect(smsDialog.getByRole("alert")).toContainText("fixture 接码平台暂不可用");
  smsOptionsFailed = false;
  await smsDialog.getByRole("button", { name: /^(查询价格|刷新价格)$/ }).click();
  await expect(smsDialog.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => smsOptionsBody).toBeTruthy();
  assert.equal(smsOptionsBody.integrations.sms.source, "personal");
  assert.equal(smsOptionsBody.integrations.sms.config.providerId, "smsbower");
  assert.equal(smsOptionsBody.integrations.sms.config.config.apiKey, "personal-sms-key");
  assert.deepEqual(Object.keys(smsOptionsBody.integrations), ["sms"]);
  assert.doesNotMatch(JSON.stringify(smsOptionsBody), /(?:mail|sub2api|default-.*-key)/i);
  const smsPriceEight = smsDialog.getByRole("checkbox", { name: "选择 测试国家乙 价格 0.21", exact: true });
  const smsPriceSeven = smsDialog.getByRole("checkbox", { name: "选择 测试国家甲 价格 0.18", exact: true });
  await smsPriceEight.check();
  await expect(smsPriceEight).toBeChecked();
  await expect(smsDialog.getByRole("checkbox")).toHaveCount(2);
  await smsPriceEight.uncheck();
  await smsPriceSeven.check();
  await expect(smsPriceSeven).toBeChecked();
  await page.evaluate(() => {
    window.fixtureStorageSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error("fixture storage full"); };
  });
  await smsDialog.getByRole("button", { name: "保存到本机" }).click();
  await expect(smsDialog.getByRole("alert")).toContainText("本机存储不可用");
  await page.evaluate(() => {
    Storage.prototype.setItem = window.fixtureStorageSetItem;
    delete window.fixtureStorageSetItem;
  });
  await smsDialog.getByRole("button", { name: "保存到本机" }).click();
  const smsSettings = (await readPersonal(scopeA))?.value;
  assert.equal(smsSettings.sms.source, "personal");
  assert.equal(smsSettings.sms.config.configs.smsbower.apiKey, "personal-sms-key");
  await page.unroute("**/api/sms-providers/smsbower/options");

  const subButton = page.locator(".sub2api-toolbar").getByRole("button", { name: "配置" });
  await subButton.click();
  const subDialog = page.getByRole("dialog", { name: "Sub2API 配置" });
  await expect(subDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(subDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await assertPrivateDialogResponsive(subDialog, "Key Sub2API 个人配置");
  const subUrl = subDialog.locator('input[type="url"]');
  const subKey = subDialog.locator('input[type="password"]');
  const refreshOptions = subDialog.getByRole("button", { name: "刷新号池" });
  const subProxy = subDialog.getByRole("combobox", { name: "代理 IP" });
  const selectedGroup = subDialog.getByRole("checkbox", { name: /ID: 22/ });
  await subUrl.fill("https://sub2api-personal.fixture");
  await subKey.fill("personal-sub2api-key");
  await expect(subDialog.getByText("每 5 分钟监控异常账号")).toHaveCount(0);
  await expect(subDialog.getByRole("button", { name: "立即巡检" })).toHaveCount(0);
  let subOptionsBody;
  const groupOptions = [{ id: 22, name: "个人号池" }];
  const proxyOptions = [{ id: 3, name: "个人代理", host: "proxy.fixture", port: 8080 }];
  let subOptions = { groups: groupOptions, proxies: proxyOptions };
  await page.route("**/api/sub2api/options", async (route) => {
    subOptionsBody = route.request().postDataJSON();
    await route.fulfill({ json: subOptions });
  });
  await refreshOptions.click();
  await expect.poll(() => subOptionsBody).toBeTruthy();
  assert.equal(subOptionsBody.integrations.sub2api.source, "personal");
  assert.equal(subOptionsBody.integrations.sub2api.config.baseUrl, "https://sub2api-personal.fixture");
  assert.equal(subOptionsBody.integrations.sub2api.config.adminApiKey, "personal-sub2api-key");
  assert.deepEqual(Object.keys(subOptionsBody.integrations), ["sub2api"]);
  assert.doesNotMatch(JSON.stringify(subOptionsBody), /(?:mail|sms|default-.*-key)/i);
  await selectedGroup.check();
  await subProxy.selectOption("3");
  await subDialog.getByLabel("并发数").fill("4");
  await subDialog.getByLabel("模型白名单").fill("fixture-model");
  await subUrl.fill("https://sub2api-personal.fixture/");
  await expect(subKey).toHaveValue("personal-sub2api-key");
  await expect(subDialog.getByRole("checkbox", { name: /个人号池/ })).toBeChecked();
  await expect(subProxy.locator("option:checked")).toContainText("个人代理");

  subOptions = { groups: [], proxies: proxyOptions, errors: { groups: "fixture 暂不可用" } };
  await refreshOptions.click();
  await expect(subDialog.getByRole("alert")).toContainText("号池列表：fixture 暂不可用");
  await expect(selectedGroup).toBeChecked();
  await expect(subProxy.locator("option:checked")).toContainText("个人代理");
  subOptions = { groups: [{ id: 23, name: "另一个号池" }], proxies: [], errors: { proxies: "fixture 暂不可用" } };
  await refreshOptions.click();
  await expect(subDialog.getByRole("alert")).toContainText("代理列表：fixture 暂不可用");
  await expect(subProxy.locator("option:checked")).toContainText("ID: 3");
  await subDialog.getByRole("button", { name: "全选" }).click();
  await expect(selectedGroup).toBeChecked();
  await expect(subDialog.getByRole("checkbox", { name: /另一个号池/ })).toBeChecked();
  await subDialog.getByRole("button", { name: "保存到本机" }).click();
  const subSettings = (await readPersonal(scopeA))?.value;
  assert.equal(subSettings.sub2api.source, "personal");
  assert.equal(subSettings.sub2api.config.baseUrl, "https://sub2api-personal.fixture");
  assert.equal(subSettings.sub2api.config.adminApiKey, "personal-sub2api-key");
  assert.deepEqual(subSettings.sub2api.config.groupIds, ["22", "23"]);
  assert.equal(subSettings.sub2api.config.proxyId, "3");
  assert.equal(subSettings.sub2api.config.monitorEnabled, undefined);
  await expect(page.locator(".sub2api-toolbar .monitor-ready")).toHaveCount(0);
  await expect(page.locator(".sub2api-toolbar .monitor-check-button")).toHaveCount(0);

  await subButton.click();
  await expect(selectedGroup).toBeChecked();
  await expect(subProxy.locator("option:checked")).toContainText("ID: 3");
  await selectedGroup.click();
  await subProxy.selectOption("");
  await expect(subDialog.getByText("已选 1 个")).toBeVisible();
  await expect(subProxy).toHaveValue("");
  await subDialog.getByRole("button", { name: "取消" }).click();
  await subButton.click();
  await subKey.fill("different-key");
  await expect(subDialog.getByText("已选 0 个")).toBeVisible();
  await expect(subProxy).toHaveValue("");
  await subDialog.getByRole("button", { name: "取消" }).click();
  await subButton.click();
  subOptions = { groups: groupOptions, proxies: proxyOptions };
  await refreshOptions.click();
  await expect(subDialog.getByRole("checkbox", { name: /个人号池/ })).toBeChecked();
  await subUrl.fill("https://sub2api-personal.fixture/another");
  await expect(subKey).toHaveValue("");
  await expect(subDialog.getByRole("checkbox")).toHaveCount(0);
  await expect(subProxy.locator("option")).toHaveCount(1);
  await expect(subDialog.getByLabel("并发数")).toHaveValue("4");
  subOptionsBody = null;
  await refreshOptions.click();
  await expect(subDialog.getByRole("alert")).toContainText("管理 API Key");
  assert.equal(subOptionsBody, null, "切换服务后未输入密钥时，不应请求候选列表");
  await subDialog.getByRole("button", { name: "取消" }).click();
  assert.deepEqual((await readPersonal(scopeA)).value.sub2api, subSettings.sub2api, "取消编辑不应污染原目标的配置");
  await page.unroute("**/api/sub2api/options");

  await mailButton.click();
  await mailDialog.getByRole("button", { name: "保存到本机" }).click();

  let createBody;
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    createBody = route.request().postDataJSON();
    return route.fulfill({
      json: {
        created: true,
        job: {
          id: "00000000-0000-4000-8000-000000000099",
          email: createBody.email,
          status: "queued",
          prompt: "已加入任务队列",
          createdAt: new Date().toISOString(),
        },
      },
    });
  });
  const taskEmailInput = dialog.locator('input[aria-label="邮箱地址"]');
  await expect(taskEmailInput).toBeVisible();
  await taskEmailInput.fill("personal@example.test");
  await dialog.getByRole("button", { name: "添加任务" }).click();
  await expect.poll(() => createBody).toBeTruthy();
  assert.equal(createBody.integrations.mail.source, "personal");
  assert.equal(createBody.integrations.mail.config.headers.Authorization, "Bearer personal-mail-token");
  assert.equal(createBody.integrations.mail.config.detailUrl, "/reader/{cursor}/body");
  assert.equal(createBody.integrations.mail.config.messagesPath, "data.messages");
  assert.equal(createBody.integrations.sms, undefined);
  assert.equal(createBody.integrations.sub2api, undefined);
  assert.doesNotMatch(JSON.stringify(createBody), /(?:default-sms-key|default-sub2api-key)/);
  await page.unroute("**/api/jobs");

  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  await openAdvanced();
  await mailButton.click();
  await expect(mailDialog.locator('input[type="url"]')).toHaveValue("https://mail-personal.fixture/messages");
  await mailDialog.getByRole("button", { name: "取消" }).click();

  await mailButton.click();
  await installBrowserClient(keyBClient);
  await refreshBrowserIdentity();
  await expect(mailDialog).toBeHidden();
  await expect(page.locator(".access-launcher")).toContainText("Key");

  await openAdvanced();
  await mailButton.click();
  await expect(mailDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(mailDialog.locator('input[type="url"]')).not.toHaveValue("https://mail-personal.fixture/messages");
  await mailDialog.getByRole("tab", { name: "POST" }).click();
  await mailDialog.locator('input[type="url"]').fill("https://mail-b.fixture/messages");
  await mailDialog.locator("textarea").fill('{"Authorization":"Bearer mail-b-token"}');
  await mailDialog.getByRole("button", { name: "保存到本机" }).click();
  const mailBSettings = (await readPersonal(scopeB))?.value;
  assert.equal(mailBSettings.mail.source, "personal");
  assert.equal(mailBSettings.mail.config.url, "https://mail-b.fixture/messages");
  assert.equal(mailBSettings.mail.config.headers.Authorization, "Bearer mail-b-token");
  assert.equal((await readPersonal(scopeA))?.value.mail.config.url, "https://mail-personal.fixture/messages");

  await page.reload({ waitUntil: "networkidle" });
  await openAdvanced();
  await mailButton.click();
  await expect(mailDialog.locator('input[type="url"]')).toHaveValue("https://mail-b.fixture/messages");
  await mailDialog.getByRole("button", { name: "取消" }).click();

  await mailButton.click();
  await installBrowserClient(keyAClient);
  await refreshBrowserIdentity();
  await expect(mailDialog).toBeHidden();
  await openAdvanced();
  await mailButton.click();
  await expect(mailDialog.locator('input[type="url"]')).toHaveValue("https://mail-personal.fixture/messages");
  await mailDialog.getByRole("button", { name: "取消" }).click();

  await mailButton.click();
  await mailDialog.getByRole("button", { name: "清除本机配置" }).click();
  let personalA = (await readPersonal(scopeA))?.value;
  assert.deepEqual(personalA.mail, { source: "personal", config: {} });
  assert.equal(personalA.sms.config.configs.smsbower.apiKey, "personal-sms-key");
  assert.equal(personalA.sub2api.config.adminApiKey, "personal-sub2api-key");
  await mailDialog.getByRole("button", { name: "取消" }).click();

  await smsButton.click();
  await smsDialog.getByRole("button", { name: "清除本机配置" }).click();
  personalA = (await readPersonal(scopeA))?.value;
  assert.deepEqual(personalA.sms, { source: "personal", config: {} });
  assert.equal(personalA.sub2api.config.adminApiKey, "personal-sub2api-key");
  await smsDialog.getByRole("button", { name: "取消" }).click();

  await subButton.click();
  await subDialog.getByRole("button", { name: "清除本机配置" }).click();
  personalA = (await readPersonal(scopeA))?.value;
  assert.deepEqual(personalA?.mail, { source: "personal", config: {} });
  assert.deepEqual(personalA?.sms, { source: "personal", config: {} });
  assert.deepEqual(personalA?.sub2api, { source: "personal", config: {} });
  await subDialog.getByRole("button", { name: "取消" }).click();

  await installBrowserClient(adminClient);
  await refreshBrowserIdentity();
  await expect(subDialog).toBeHidden();
  await openAdvanced();
  await subButton.click();
  await expect(subDialog.getByRole("tab", { name: /后台默认/ })).toHaveAttribute("aria-selected", "true");
  const monitorToolbar = page.locator(".sub2api-toolbar");
  await expect(monitorToolbar.locator(".monitor-ready")).toContainText("状态获取失败");
  await expect(monitorToolbar.locator(".monitor-ready")).toContainText("上次状态，仅供参考");
  await expect(monitorToolbar.locator(".monitor-check-button")).toHaveCount(0);
  await expect(subDialog.getByRole("status")).toContainText("状态获取失败");
  await expect(subDialog.getByRole("status")).toContainText("上次状态，仅供参考");
  await expect(subDialog.getByRole("button", { name: "立即巡检" })).toHaveCount(0);
  await page.screenshot({
    path: path.join(projectRoot, "artifacts", "screenshots", "monitor-status-request-error.png"),
    fullPage: true,
  });
  const failedRequests = monitorStatusRequests;
  monitorStatusUnavailable = false;
  await expect.poll(() => monitorStatusRequests, { timeout: 8_000 }).toBeGreaterThan(failedRequests);
  await expect(monitorToolbar.locator(".monitor-ready")).toContainText("号池监控已启用");
  await expect(monitorToolbar.locator(".monitor-ready")).not.toContainText("状态获取失败");
  await expect(subDialog.getByText("尚未执行号池巡检")).toBeVisible();
  const monitorCheckButton = subDialog.getByRole("button", { name: "立即巡检" });
  await expect(monitorCheckButton).toBeVisible();
  await monitorCheckButton.click();
  await expect.poll(() => monitorCheckRequests).toBe(1);
  monitorStatusConfigured = false;
  monitorStatusEnabled = false;
  monitorStatusError = "巡检状态保存失败，巡检已暂停，请重新保存配置";
  await expect(subDialog.getByRole("status")).toContainText("巡检已暂停", { timeout: 8_000 });
  await expect(monitorToolbar.locator(".monitor-ready")).toContainText("巡检已暂停");
  await expect(monitorToolbar.locator(".monitor-check-button")).toHaveCount(0);
  await expect(subDialog.getByRole("button", { name: "立即巡检" })).toHaveCount(0);
  await page.screenshot({
    path: path.join(projectRoot, "artifacts", "screenshots", "monitor-status-paused.png"),
    fullPage: true,
  });
  await subDialog.getByRole("tab", { name: /本机个人/ }).click();
  await expect(subDialog.getByRole("status")).toHaveCount(0);
  await expect(subDialog.getByText("每 5 分钟监控异常账号")).toHaveCount(0);
  await expect(subDialog.getByRole("button", { name: "立即巡检" })).toHaveCount(0);
  await subDialog.getByRole("button", { name: "取消" }).click();

  await mailButton.click();
  const adminMailDialog = page.getByRole("dialog", { name: "邮件 API 请求配置" });
  await expect(adminMailDialog.getByRole("tab", { name: /后台默认/ })).toHaveAttribute("aria-selected", "true");
  await expect(adminMailDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(1);
  await adminMailDialog.getByRole("button", { name: "取消" }).click();
  await smsButton.click();
  const adminSmsDialog = page.getByRole("dialog", { name: "接码平台配置" });
  await expect(adminSmsDialog.getByRole("tab", { name: /后台默认/ })).toHaveAttribute("aria-selected", "true");
  await expect(adminSmsDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(1);
  await adminSmsDialog.getByRole("button", { name: "取消" }).click();

  await installBrowserClient(limitedClient);
  await refreshBrowserIdentity();
  await expect(subDialog).toBeHidden();
  const limitedBootstrap = await limitedClient.request("/api/bootstrap");
  assert.equal(limitedBootstrap.status, 200);
  assert.equal(limitedBootstrap.data.modules.authorization, true);
  assert.equal(limitedBootstrap.data.modules.sms, false);
  assert.equal(limitedBootstrap.data.modules.sub2api_upload, false);
  await openAdvanced();
  const configuration = page.locator("details.console-configuration");
  await expect(configuration.locator(".mail-request-toolbar button")).toBeEnabled();
  await expect(configuration.locator(".sms-provider-toolbar button")).toBeDisabled();
  await expect(configuration.locator(".sub2api-toolbar button")).toBeDisabled();

  const publicPolicies = await adminClient.request("/api/admin/settings", {
    policies: {
      authorization: "public",
      sms: "public",
      sub2api_upload: "public",
    },
  }, { method: "PATCH" });
  assert.equal(publicPolicies.status, 200, `公开模块 Fixture 初始化失败：${JSON.stringify(publicPolicies.data)}`);
  const guestClient = createSessionClient(() => baseUrl);
  assert.equal((await guestClient.guest()).status, 201);
  await installBrowserClient(guestClient);
  await refreshBrowserIdentity();
  await expect(page.locator(".access-launcher")).toContainText("访客");
  await openAdvanced();
  const guestMailDialog = page.getByRole("dialog", { name: "邮件 API 请求配置" });
  await mailButton.click();
  await expect(guestMailDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(guestMailDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await expect(guestMailDialog.locator('input[type="url"]')).toHaveValue("");
  await assertPrivateDialogResponsive(guestMailDialog, "访客邮件个人配置");
  await guestMailDialog.getByRole("tab", { name: "POST" }).click();
  await guestMailDialog.locator('input[type="url"]').fill("https://mail-guest.fixture/messages");
  await guestMailDialog.locator("textarea").fill('{"Authorization":"Bearer guest-mail-token"}');
  await guestMailDialog.getByRole("button", { name: "保存到本机" }).click();
  const guestPersonalEntries = await page.evaluate(() => Object.entries(localStorage)
    .filter(([key, value]) => key.startsWith("sub-convert:personal-settings:v1:") && value.includes("mail-guest.fixture")));
  assert.equal(guestPersonalEntries.length, 1, "访客个人邮件配置必须写入独立浏览器工作区");
  assert.equal(guestPersonalEntries[0][0].includes(encodeURIComponent(`key:key:${keyA.id}`)), false);
  await mailButton.click();
  await expect(guestMailDialog.locator('input[type="url"]')).toHaveValue("https://mail-guest.fixture/messages");
  await guestMailDialog.getByRole("button", { name: "取消" }).click();
  const guestSmsDialog = page.getByRole("dialog", { name: "接码平台配置" });
  await smsButton.click();
  await expect(guestSmsDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(guestSmsDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await assertPrivateDialogResponsive(guestSmsDialog, "访客短信个人配置");
  await guestSmsDialog.getByRole("button", { name: "取消" }).click();
  const guestSubDialog = page.getByRole("dialog", { name: "Sub2API 配置" });
  await subButton.click();
  await expect(guestSubDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await expect(guestSubDialog.getByRole("tab", { name: /本机个人/ })).toHaveCount(0);
  await assertPrivateDialogResponsive(guestSubDialog, "访客 Sub2API 个人配置");
  await page.screenshot({
    path: path.join(projectRoot, "artifacts", "screenshots", "private-sub2api-key.png"),
    fullPage: true,
  });
  await guestSubDialog.getByRole("button", { name: "取消" }).click();

  assert.deepEqual(externalRequests, [], "个人配置不应让浏览器直接访问外部服务");
  assert.deepEqual(
    browserErrors.filter((message) => !message.includes("status of 502")),
    [],
    `浏览器控制台出现错误：${browserErrors.join("\n")}`,
  );
  assert.equal(adminSettingWrites.length, 0, "高级面板个人/default 选择不应写入管理员设置");
  console.log("authorization personal settings browser tests passed");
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
      const { port: value } = socket.address();
      socket.close((error) => error ? reject(error) : resolve(value));
    });
  });
}
