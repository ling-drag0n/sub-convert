import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const screenshotRoot = path.join(projectRoot, "docs", "screenshots");
await fs.mkdir(screenshotRoot, { recursive: true });

const fixture = await createAdminFixture();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1100 },
  locale: "zh-CN", timezoneId: "Asia/Hong_Kong",
  acceptDownloads: true,
});
const page = await context.newPage();
context.setDefaultTimeout(10_000);
const browserErrors = [];
let rotateRequests = 0;
let revokeRequests = 0;
page.on("request", (request) => {
  if (request.method() !== "POST") return;
  if (request.url().includes("/api/admin/keys/") && request.url().endsWith("/rotate")) rotateRequests += 1;
  if (request.url().includes("/api/admin/keys/") && request.url().endsWith("/revoke")) revokeRequests += 1;
});
page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
let keyContext;

try {
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(screenshotRoot, "admin-login.png"), fullPage: true });
  await expect(page.getByRole("heading", { name: "管理员登录" })).toBeVisible();
  await page.getByLabel("账号").fill("admin");
  await page.getByLabel("密码").fill("fixture-admin-password");
  await page.getByRole("button", { name: "登录管理端" }).click();

  await expect(page.getByRole("heading", { name: "简单、明确地分发后台能力" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "模块开放范围" })).toBeVisible();
  const settingsForm = page.locator(".admin-settings-form");
  const policyRows = page.locator(".admin-policy-card .admin-policy-row");
  assert.equal(await policyRows.count(), 7);
  const saveSettings = async () => {
    const request = page.waitForRequest((item) =>
      item.url() === `${fixture.baseUrl}/api/admin/settings`
      && item.method() === "PATCH");
    const response = page.waitForResponse((item) =>
      item.url() === `${fixture.baseUrl}/api/admin/settings`
      && item.request().method() === "PATCH");
    const button = settingsForm.getByRole("button", { name: "保存系统设置" });
    await button.click();
    const patch = await request;
    assert.equal((await response).status(), 200);
    await expect(button).toBeEnabled();
    await expect(page.getByRole("status")).toContainText("系统设置已保存");
    return patch.postDataJSON();
  };
  const savePolicySet = async (value) => {
    for (let index = 0; index < 7; index += 1) {
      await policyRows.nth(index).locator("select").selectOption(value);
    }
    await saveSettings();
    const saved = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
    assert.deepEqual(Object.values(saved.policies), Array(7).fill(value));
  };
  await savePolicySet("off");
  let releasePolicySave, policySaveReached;
  const policySaveSeen = new Promise((resolve) => { policySaveReached = resolve; });
  const policySaveRelease = new Promise((resolve) => { releasePolicySave = resolve; });
  const delayPolicySave = async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    policySaveReached();
    await policySaveRelease;
    await route.continue();
  };
  await page.route("**/api/admin/settings", delayPolicySave);
  const pendingPolicySave = savePolicySet("key");
  try {
    await policySaveSeen;
    await expect(settingsForm.getByRole("button", { name: "保存系统设置" })).toBeDisabled();
    await expect(page.getByRole("status")).not.toBeVisible();
  } finally {
    releasePolicySave();
    await pendingPolicySave;
    await page.unroute("**/api/admin/settings", delayPolicySave);
  }
  await savePolicySet("public");
  const fingerprintProfiles = await page.evaluate(async () => (await fetch("/api/admin/fingerprint-profiles")).json());
  assert.ok(Array.isArray(fingerprintProfiles.profiles));
  assert.ok(fingerprintProfiles.profiles.length >= 2);
  const fingerprintMode = settingsForm.getByLabel("浏览器指纹模式", { exact: true });
  const fixedFingerprint = settingsForm.getByLabel("固定浏览器指纹", { exact: true });
  const fingerprintRows = page.locator(".admin-fingerprint-row").filter({ has: page.locator("input[type=checkbox]") });
  assert.equal(await fingerprintRows.count(), fingerprintProfiles.profiles.length);
  const supportedProfiles = fingerprintProfiles.profiles.filter((profile) => profile.supported);
  assert.ok(supportedProfiles.length >= 2);
  const disabledProfile = supportedProfiles.find((profile) =>
    profile.enabled && profile.profile !== fingerprintProfiles.fixedProfile);
  assert.ok(disabledProfile);
  await fingerprintMode.selectOption("random");
  await expect(fixedFingerprint).toHaveCount(1);
  await settingsForm.getByLabel(`启用 ${disabledProfile.profile}`, { exact: true }).uncheck();
  await expect(settingsForm.getByLabel(`启用 ${disabledProfile.profile}`, { exact: true })).not.toBeChecked();
  const randomPayload = await saveSettings();
  assert.equal(randomPayload.fingerprint.mode, "random");
  assert.ok(randomPayload.fingerprint.disabledProfiles.includes(disabledProfile.profile));
  const refreshedFingerprintProfiles = await page.evaluate(async () => (await fetch("/api/admin/fingerprint-profiles")).json());
  assert.equal(refreshedFingerprintProfiles.profiles.find((profile) => profile.profile === disabledProfile.profile).enabled, false);
  await fingerprintMode.selectOption("fixed");
  const fixedProfile = supportedProfiles.find((profile) =>
    profile.profile !== disabledProfile.profile && profile.enabled);
  assert.ok(fixedProfile);
  await fixedFingerprint.selectOption(fixedProfile.profile);
  const fixedPayload = await saveSettings();
  assert.equal(fixedPayload.fingerprint.mode, "fixed");
  assert.equal(fixedPayload.fingerprint.fixedProfile, await fixedFingerprint.inputValue());
  await page.screenshot({ path: path.join(screenshotRoot, "admin-dashboard.png"), fullPage: true });

  const textareas = settingsForm.locator("textarea");
  await textareas.nth(0).fill('{"Authorization":"Bearer fixture-mail-token"}');
  await settingsForm.getByLabel("协议并发", { exact: true }).fill("3");
  const authorizationPolicy = page.locator(".admin-policy-row").first().locator("select");
  await authorizationPolicy.selectOption("public");
  await expect(textareas.nth(0)).toHaveValue('{"Authorization":"Bearer fixture-mail-token"}');
  await expect(settingsForm.getByLabel("协议并发", { exact: true })).toHaveValue("3");
  await settingsForm.locator('input[placeholder="luban / smsbower / custom"]').fill("custom");
  await textareas.nth(1).fill('{"entries":"+10000000000----https://sms.fixture/messages"}');
  await settingsForm.locator('input[placeholder="https://sub2api.example"]').fill("https://sub2api.fixture");
  await settingsForm.locator('input[placeholder="输入管理密钥"]').fill("fixture-sub2api-key");
  await settingsForm.locator('input[placeholder="http://user:pass@host:port"]').fill("http://proxy-user:proxy-pass@proxy.fixture:8080");
  await saveSettings();
  await expect(settingsForm).toContainText("已配置，留空保持");
  await page.screenshot({ path: path.join(screenshotRoot, "admin-settings.png"), fullPage: true });

  const adminSettings = await page.evaluate(async () => {
    const response = await fetch("/api/admin/settings");
    return response.json();
  });
  const serializedSettings = JSON.stringify(adminSettings);
  assert.equal(serializedSettings.includes("fixture-mail-token"), false);
  assert.equal(serializedSettings.includes("fixture-sub2api-key"), false);
  assert.equal(serializedSettings.includes("proxy-pass"), false);
  assert.equal(adminSettings.integrations.mail.headers.configured, true);
  assert.equal(adminSettings.integrations.sms.config.entries.configured, true);
  assert.equal(adminSettings.integrations.sub2api.adminApiKey.configured, true);
  assert.equal(adminSettings.integrations.proxyUrl.configured, true);

  await settingsForm.locator('input[placeholder="已配置，不回显"]').first().focus();
  await expect(settingsForm.locator('input[type="password"]').first()).toHaveValue("");

  await page.locator('input[placeholder="例如：运营组"]').fill("fixture-ops");
  await page.getByRole("button", { name: "生成一次性 Key" }).click();
  await expect(page.getByRole("status")).toContainText("新 Key：");
  await expect(page.getByText("fixture-ops", { exact: true })).toBeVisible();
  const originalKey = await page.locator(".admin-issued-secret").innerText();
  const keyRows = page.locator(".admin-key-row");
  const row = keyRows.filter({ hasText: "fixture-ops" });
  assert.equal(keyRows && originalKey.length > 30, true);
  await page.screenshot({ path: path.join(screenshotRoot, "admin-keys.png"), fullPage: true });

  await row.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑访问 Key" });
  await expect(editor).toBeVisible();
  await editor.getByLabel("名称", { exact: true }).fill("   ");
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  await expect(editor.getByRole("alert")).toContainText("Key 名称无效");
  await editor.getByLabel("名称", { exact: true }).fill("fixture-edited");
  await editor.getByLabel("最大并发", { exact: true }).fill("1");
  for (const label of ["令牌刷新", "模型测活", "在线 MFA", "账号设置", "短信取号", "Sub2API 上传"]) {
    await editor.getByLabel(label, { exact: true }).uncheck();
  }
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  await expect(editor).not.toBeVisible();
  const edited = keyRows.filter({ hasText: "fixture-edited" });
  await expect(edited).toContainText("1 并发");
  const listedKeys = await page.evaluate(async () => (await fetch("/api/admin/keys")).json());
  assert.equal(listedKeys.keys[0].name, "fixture-edited");
  assert.deepEqual(listedKeys.keys[0].modules, ["authorization"]);
  assert.ok(new Date(listedKeys.keys[0].expiresAt).getTime() > Date.now() + 29 * 86_400_000);

  keyContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const keyPage = await keyContext.newPage();
  keyPage.on("pageerror", (error) => browserErrors.push(error.message));
  let guestSessions = 0;
  keyPage.on("request", (request) => {
    if (request.url().endsWith("/api/auth/guest-session") && request.method() === "POST") guestSessions += 1;
  });
  await keyPage.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await keyPage.locator(".access-launcher").click();
  await keyPage.getByRole("button", { name: "取消", exact: true }).click();
  await expect(keyPage.getByRole("dialog", { name: "访问 Key" })).not.toBeVisible();
  await keyPage.locator("#load-example").click();
  await expect(keyPage.locator("#account-rows tr").first()).toBeVisible();
  await keyPage.locator(".access-launcher").click();
  await keyPage.getByPlaceholder("粘贴访问 Key").fill(originalKey);
  await keyPage.getByRole("button", { name: "连接工作区" }).click();
  await expect(keyPage.locator(".access-launcher")).toContainText("fixture-edited");
  assert.equal(guestSessions, 0, "本地工具和 Key 登录不应创建访客后台工作区");
  await keyPage.locator('[data-view="relogin"]').click();
  await keyPage.getByRole("button", { name: "高级授权与集成" }).click();
  await keyPage.getByRole("textbox", { name: "邮箱地址", exact: true }).fill("key-browser@example.test");
  await keyPage.getByRole("button", { name: "添加任务", exact: true }).click();
  const task = keyPage.locator(".job-row").filter({ hasText: "key-browser@example.test" });
  await expect(task).toHaveClass(/status-completed/);
  await expect(task.getByRole("button", { name: "上传", exact: true })).toBeEnabled();
  await task.getByRole("checkbox").check();
  await expect(keyPage.locator(".selection-toolbar")).toContainText("1");
  const anotherAdmin = fixture.client(); await anotherAdmin.login();
  const keyB = (await anotherAdmin.request("/api/admin/keys", {
    name: "browser-workspace-b", modules: ["authorization"], maxConcurrency: 1,
  })).data;
  const switchKey = async (secret) => {
    await keyPage.locator(".access-launcher").evaluate((button) => button.click());
    await expect(keyPage.locator(".access-launcher")).toHaveText("访客");
    await keyPage.locator(".access-launcher").evaluate((button) => button.click());
    await keyPage.getByPlaceholder("粘贴访问 Key").fill(secret);
    await keyPage.getByRole("button", { name: "连接工作区" }).click();
  };
  await switchKey(keyB.secret);
  await expect(keyPage.locator(".access-launcher")).toContainText("browser-workspace-b");
  await expect(keyPage.locator(".job-row")).toHaveCount(0);
  await expect(keyPage.locator(".selection-toolbar")).toHaveCount(0);
  await switchKey(originalKey);
  await expect(task).toHaveClass(/status-completed/);
  await expect(keyPage.locator(".selection-toolbar")).toContainText("跨页已选 0 条");
  await keyPage.locator(".studio-advanced-close").click();
  await keyPage.locator('[data-view="convert"]').click();
  await expect(keyPage.locator("#account-rows tr").first()).toBeVisible();
  await keyPage.locator('[data-view="relogin"]').click();
  await keyPage.getByRole("button", { name: "高级授权与集成" }).click();
  await page.getByRole("button", { name: "刷新", exact: true }).last().click();
  await expect(page.locator(".admin-job-list")).toContainText("key-browser@example.test");

  await keyPage.getByRole("textbox", { name: "邮箱地址", exact: true }).fill("resume@example.com");
  await keyPage.getByRole("button", { name: "添加任务", exact: true }).click();
  const activeTask = keyPage.locator(".job-row").filter({ hasText: "resume@example.com" });
  await expect(activeTask).toBeVisible();
  await page.getByRole("button", { name: "刷新", exact: true }).last().click();
  const adminActiveTask = page.locator(".admin-job-row").filter({ hasText: "resume@example.com" });
  await expect(adminActiveTask).toContainText("resume@example.com");
  await adminActiveTask.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "刷新", exact: true }).last().click();
  await expect(page.locator(".admin-job-row").filter({ hasText: "resume@example.com" })).toContainText("canceled");
  await page.once("dialog", (dialog) => dialog.accept());
  await page.locator(".admin-job-row").filter({ hasText: "resume@example.com" }).getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.locator(".admin-job-row").filter({ hasText: "resume@example.com" })).toHaveCount(0);

  // 两次显式退出允许回到访客；停用 Key 本身不得创建新的访客会话。
  const guestSessionsBeforeDisable = guestSessions;
  await edited.getByRole("button", { name: "停用", exact: true }).click();
  await expect(edited.getByRole("button", { name: "启用", exact: true })).toBeVisible();
  await expect(keyPage.locator(".access-launcher")).toHaveText("Key 已失效");
  await keyPage.waitForTimeout(1_000);
  assert.equal(guestSessions, guestSessionsBeforeDisable, "Key 停用后不得自动降级创建访客");
  await edited.getByRole("button", { name: "启用", exact: true }).click();
  await expect(edited.getByRole("button", { name: "停用", exact: true })).toBeVisible();
  const rotateBeforeCancel = rotateRequests;
  await page.once("dialog", (dialog) => dialog.dismiss());
  await edited.getByRole("button", { name: "轮换", exact: true }).click();
  await page.waitForTimeout(100);
  assert.equal(rotateRequests, rotateBeforeCancel);
  await page.once("dialog", (dialog) => dialog.accept());
  await edited.getByRole("button", { name: "轮换", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("轮换后的 Key");
  const rotatedKey = await page.locator(".admin-issued-secret").innerText();
  assert.notEqual(rotatedKey, originalKey);
  const revokeBeforeCancel = revokeRequests;
  await page.once("dialog", (dialog) => dialog.dismiss());
  await edited.getByRole("button", { name: "撤销", exact: true }).click();
  await page.waitForTimeout(100);
  assert.equal(revokeRequests, revokeBeforeCancel);
  await page.once("dialog", (dialog) => dialog.accept());
  await edited.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(edited).toContainText("已撤销");
  await expect(edited.getByRole("button", { name: "编辑", exact: true })).toBeDisabled();

  await textareas.nth(0).fill('{"Uncommitted":"discard"}');
  await settingsForm.getByRole("button", { name: "取消修改" }).click();
  await expect(textareas.nth(0)).toHaveValue("");
  await expect(authorizationPolicy).toHaveValue("public");
  await settingsForm.getByLabel("清除已保存的邮件请求头", { exact: true }).check();
  await settingsForm.getByLabel("清除已保存的短信配置", { exact: true }).check();
  await settingsForm.getByLabel("清除已保存的 Sub2API 密钥", { exact: true }).check();
  await settingsForm.getByLabel("清除已保存的服务器代理", { exact: true }).check();
  await saveSettings();
  const cleared = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
  assert.equal(Object.hasOwn(cleared.integrations.sub2api, "adminApiKey"), false);
  assert.equal(Object.hasOwn(cleared.integrations, "proxyUrl"), false);
  assert.equal(Object.hasOwn(cleared.integrations.sms, "config"), false);
  assert.equal(cleared.integrations.mail.headers.configured, false);
  const sealedSettings = await fixture.pool.query("SELECT secret FROM app_settings WHERE id=1");
  const { createSecretBox } = await import("../src/console/infrastructure/secret-box.mjs");
  const secrets = createSecretBox(fixture.key).open(JSON.parse(sealedSettings.rows[0].secret), "app-settings");
  assert.deepEqual(secrets.integrations.mail.headers, {});
  assert.equal(Object.hasOwn(secrets.integrations.sub2api, "adminApiKey"), false);
  await expect(page.getByRole("heading", { name: "全局任务" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "管理记录" })).toBeVisible();
  await expect(page.locator(".admin-audit-list")).toContainText("settings.update");

  let releaseSave, savingReached;
  const savingSeen = new Promise((resolve) => { savingReached = resolve; });
  const release = new Promise((resolve) => { releaseSave = resolve; });
  await page.route("**/api/admin/settings", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    savingReached();
    await release;
    await route.fulfill({
      json: { ...cleared, limits: { ...cleared.limits, protocol: 999 } },
    }).catch(() => {});
  });
  await settingsForm.getByLabel("协议并发", { exact: true }).fill("7");
  await settingsForm.getByRole("button", { name: "保存系统设置" }).click();
  await savingSeen;
  await settingsForm.getByRole("button", { name: "取消等待" }).click();
  releaseSave();
  await expect(settingsForm.getByLabel("协议并发", { exact: true })).toHaveValue("3");
  await page.waitForTimeout(100);
  await expect(settingsForm.getByLabel("协议并发", { exact: true })).toHaveValue("3");
  await page.unroute("**/api/admin/settings");

  await fixture.restart();
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { name: "简单、明确地分发后台能力" })).toBeVisible();
  await expect(page.locator(".admin-policy-row").first().locator("select")).toHaveValue("public");
  await expect(page.getByText("fixture-edited", { exact: true })).toBeVisible();
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px 管理端横向溢出`);
    if ([320, 1440].includes(width)) await page.screenshot({ path: path.join(screenshotRoot, `admin-${width}.png`), fullPage: true });
  }
  assert.deepEqual(browserErrors, []);
  console.log("admin-ui-browser: 登录、真实配置保存/清除、Key 编辑/启停/轮换/撤销、隔离任务、重启与四种宽度全部通过");
} finally {
  await keyContext?.close();
  await browser.close();
  await fixture.close();
}
