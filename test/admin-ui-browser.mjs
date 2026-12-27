import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { MODULE_IDS, MODULES } from "../shared/access-contract.mjs";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const screenshotRoot = path.join(projectRoot, "docs", "screenshots");
await fs.mkdir(screenshotRoot, { recursive: true });

const fixture = await createAdminFixture();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1100 },
  locale: "zh-CN",
  timezoneId: "Asia/Hong_Kong",
  acceptDownloads: true,
});
context.setDefaultTimeout(10_000);
const page = await context.newPage();
const browserErrors = [];
const consoleErrors = [];
let rotateRequests = 0;
let revokeRequests = 0;
let deleteRequests = 0;

page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("request", (request) => {
  if (request.method() === "DELETE" && /\/api\/admin\/keys\/[^/]+$/.test(request.url())) {
    deleteRequests += 1;
  }
  if (request.method() !== "POST") return;
  if (request.url().includes("/api/admin/keys/") && request.url().endsWith("/rotate")) {
    rotateRequests += 1;
  }
  if (request.url().includes("/api/admin/keys/") && request.url().endsWith("/revoke")) {
    revokeRequests += 1;
  }
});

let keyContext;

const navItem = (label) => page.locator(".admin-nav-item").filter({ hasText: label });
const openView = async (label, expectedPath) => {
  const item = navItem(label);
  await item.click();
  await expect(item).toHaveAttribute("aria-current", "page");
  if (expectedPath) await expect(page).toHaveURL(new RegExp(expectedPath));
};

try {
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(screenshotRoot, "admin-login.png"), fullPage: true });
  await expect(page.getByRole("heading", { name: "管理员登录" })).toBeVisible();
  await page.getByLabel("账号").fill("admin");
  await page.getByLabel("密码").fill("fixture-admin-password");
  await page.getByRole("button", { name: "登录管理端" }).click();

  await expect(page.getByRole("heading", { name: "控制台概览" })).toBeVisible();
  await expect(page.locator(".admin-sidebar")).toBeVisible();
  await expect(page.locator(".admin-workspace")).toBeVisible();
  await expect(navItem("概览")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/admin(?:\?view=overview)?$/);
  const adminContrastSelectors = [".admin-brand small", ".admin-nav-group h2", ".admin-nav-item small", ".admin-muted", ".admin-kicker"];
  await assertReadableText(page, adminContrastSelectors);
  await page.screenshot({ path: path.join(screenshotRoot, "admin-theme-light.png"), fullPage: true });

  const adminRenewal = page.waitForResponse("**/api/auth/session/renew");
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  assert.equal((await adminRenewal).status(), 200);
  await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", "dark");
  await assertReadableText(page, adminContrastSelectors);
  await page.screenshot({ path: path.join(screenshotRoot, "admin-theme-dark.png"), fullPage: true });
  await expect(page.locator("meta[name='theme-color']")).toHaveAttribute("content", "#141413");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    "dark",
    "管理端必须使用用户端共享的主题存储 Key",
  );
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", "dark");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    "dark",
  );
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", "light");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    "light",
  );
  const themePage = await context.newPage();
  await themePage.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await themePage.locator("#toggle-theme").click();
  await expect(page.locator(".admin-shell")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await expect(themePage.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(themePage.locator(".access-launcher")).toHaveText("管理员");
  await themePage.locator(".access-launcher").click();
  const adminAccessDialog = themePage.getByRole("dialog", { name: "工作区权限" });
  await expect(adminAccessDialog.locator(".access-identity-meta")).toContainText("3 天无操作");
  await adminAccessDialog.locator(".access-workspace-close").click();
  await themePage.locator('[data-view="relogin"]').click();
  const concurrencyInput = themePage.getByRole("spinbutton", { name: "重登并发数", exact: true });
  await expect(concurrencyInput).toHaveValue("5");
  await expect(concurrencyInput).not.toHaveAttribute("max");
  await expect(themePage.locator("#relogin-concurrency-limit")).toContainText("工作区上限 20 个");
  // 用户期望值可以高于额度，但实际执行数仍由工作区上限约束。
  await concurrencyInput.fill("25");
  await concurrencyInput.press("Tab");
  await expect(concurrencyInput).toHaveValue("25");
  await expect(themePage.locator("#relogin-concurrency-limit")).toContainText("本次最多 20 个");
  await concurrencyInput.fill("0");
  await concurrencyInput.press("Tab");
  assert.match(await concurrencyInput.evaluate((input) => input.validationMessage), /大于等于 1/);
  await themePage.getByRole("alert").getByRole("button", { name: "关闭提示" }).click();
  await concurrencyInput.fill("8");
  await concurrencyInput.press("Tab");
  assert.equal(await concurrencyInput.evaluate((input) => input.validationMessage), "");
  await themePage.getByRole("textbox", { name: "重登账号输入" }).fill(
    "batch-one@example.test----fixture-password----JBSWY3DPEHPK3PXP\nbatch-two@example.test----fixture-password----JBSWY3DPEHPK3PXP",
  );
  await themePage.locator("#relogin-proxy textarea").fill("http://user:pass@proxy.fixture:8080");
  await assertReadableText(themePage, ["#relogin-input", "#relogin-concurrency"]);
  await themePage.locator("#start-relogin").click();
  await expect(themePage.locator("#relogin-dialog")).toBeVisible();
  await expect(themePage.locator("#relogin-dialog-concurrency")).toContainText("8");
  await themePage.locator("#cancel-relogin").click();
  await themePage.screenshot({ path: path.join(screenshotRoot, "user-concurrency-8.png"), fullPage: true });
  await themePage.close();

  await openView("访问控制", "view=access");
  await expect(page.getByRole("heading", { name: "访问控制" })).toBeVisible();
  await openView("Key 管理", "view=keys");
  await expect(page.getByRole("heading", { name: "Key 管理" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/view=access/);
  await expect(navItem("访问控制")).toHaveAttribute("aria-current", "page");
  await page.goForward();
  await expect(page).toHaveURL(/view=keys/);
  await expect(navItem("Key 管理")).toHaveAttribute("aria-current", "page");

  const saveSettings = async () => {
    const settingsForm = page.locator(".admin-settings-form");
    const request = page.waitForRequest((item) =>
      item.url() === `${fixture.baseUrl}/api/admin/settings`
      && item.method() === "PATCH");
    const response = page.waitForResponse((item) =>
      item.url() === `${fixture.baseUrl}/api/admin/settings`
      && item.request().method() === "PATCH");
    const button = settingsForm.getByRole("button", { name: "保存系统设置" });
    await expect(button).toBeEnabled();
    await button.click();
    const patch = await request;
    const patchResponse = await response;
    const responseBody = await patchResponse.text();
    assert.equal(
      patchResponse.status(),
      200,
      `保存系统设置失败：${responseBody}`,
    );
    await expect(button).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("系统设置已保存");
    return patch.postDataJSON();
  };

  await openView("访问控制", "view=access");
  const settingsForm = page.locator(".admin-settings-form");
  const policyRows = page.locator(".admin-policy-card .admin-policy-row");
  assert.equal(await policyRows.count(), MODULE_IDS.length);
  const savePolicySet = async (value) => {
    for (let index = 0; index < MODULE_IDS.length; index += 1) {
      await policyRows.nth(index).locator("select").selectOption(value);
    }
    await saveSettings();
    const saved = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
    assert.deepEqual(saved.policies, Object.fromEntries(MODULE_IDS.map((id) => [id, value])));
  };
  await savePolicySet("off");

  let releasePolicySave;
  let policySaveReached;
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

  await openView("资源与队列", "view=settings.*section=resources");
  await settingsForm.getByLabel("协议并发", { exact: true }).fill("3");
  await openView("收码平台", "view=settings.*section=channels");
  let channelForm = page.locator(".admin-settings-form");
  await channelForm.locator("textarea").first().fill('{"Authorization":"Bearer fixture-mail-token"}');
  await openView("资源与队列", "view=settings.*section=resources");
  await expect(page.locator(".admin-settings-form").getByLabel("协议并发", { exact: true }))
    .toHaveValue("3");
  await openView("收码平台", "view=settings.*section=channels");
  await expect(page.locator(".admin-settings-form").locator("textarea").first())
    .toHaveValue('{"Authorization":"Bearer fixture-mail-token"}');

  const fingerprintProfiles = await page.evaluate(async () =>
    (await fetch("/api/admin/fingerprint-profiles")).json());
  assert.ok(Array.isArray(fingerprintProfiles.profiles));
  assert.ok(fingerprintProfiles.profiles.length >= 2);

  await openView("浏览器指纹", "view=settings.*section=fingerprint");
  const fingerprintForm = page.locator(".admin-settings-form");
  const fingerprintMode = fingerprintForm.getByLabel("浏览器指纹模式", { exact: true });
  const fixedFingerprint = fingerprintForm.getByLabel("固定浏览器指纹", { exact: true });
  const fingerprintRows = page.locator(".admin-fingerprint-row")
    .filter({ has: page.locator("input[type=checkbox]") });
  assert.equal(await fingerprintRows.count(), fingerprintProfiles.profiles.length);
  const supportedProfiles = fingerprintProfiles.profiles.filter((profile) => profile.supported);
  assert.ok(supportedProfiles.length >= 2);
  const disabledProfile = supportedProfiles.find((profile) =>
    profile.enabled && profile.profile !== fingerprintProfiles.fixedProfile);
  assert.ok(disabledProfile);
  await fingerprintMode.selectOption("random");
  await expect(fixedFingerprint).toHaveCount(1);
  await fingerprintForm.getByLabel(`启用 ${disabledProfile.profile}`, { exact: true }).uncheck();
  await expect(fingerprintForm.getByLabel(`启用 ${disabledProfile.profile}`, { exact: true }))
    .not.toBeChecked();
  const randomPayload = await saveSettings();
  assert.equal(randomPayload.fingerprint.mode, "random");
  assert.ok(randomPayload.fingerprint.disabledProfiles.includes(disabledProfile.profile));
  const refreshedFingerprintProfiles = await page.evaluate(async () =>
    (await fetch("/api/admin/fingerprint-profiles")).json());
  assert.equal(
    refreshedFingerprintProfiles.profiles.find((profile) => profile.profile === disabledProfile.profile).enabled,
    false,
  );
  await fingerprintMode.selectOption("fixed");
  const fixedProfile = supportedProfiles.find((profile) =>
    profile.profile !== disabledProfile.profile && profile.enabled);
  assert.ok(fixedProfile);
  await fixedFingerprint.selectOption(fixedProfile.profile);
  const fixedPayload = await saveSettings();
  assert.equal(fixedPayload.fingerprint.mode, "fixed");
  assert.equal(fixedPayload.fingerprint.fixedProfile, await fixedFingerprint.inputValue());
  await page.screenshot({ path: path.join(screenshotRoot, "admin-dashboard.png"), fullPage: true });

  await openView("收码平台", "view=settings.*section=channels");
  channelForm = page.locator(".admin-settings-form");
  await channelForm.getByLabel("短信供应商 ID", { exact: true }).fill("custom");
  await channelForm.locator("textarea").nth(1)
    .fill('{"entries":"+10000000000----https://sms.fixture/messages"}');
  await openView("Sub2API", "view=settings.*section=integrations");
  const integrationsForm = page.locator(".admin-settings-form");
  await integrationsForm.locator('input[placeholder="https://sub2api.example"]').fill("https://sub2api.fixture");
  await integrationsForm.locator('input[placeholder="输入管理密钥"]').fill("fixture-sub2api-key");
  await expect(integrationsForm.locator(".proxy-pool-input")).toHaveCount(0);
  await openView("授权代理", "view=settings.*section=proxy");
  await integrationsForm.getByLabel("启用后台默认代理池").check();
  await integrationsForm.locator(".proxy-pool-input summary").click();
  await integrationsForm.locator(".proxy-pool-input textarea")
    .fill("http://proxy-user:proxy-pass@proxy.fixture:8080");
  await saveSettings();
  await expect(integrationsForm).toContainText("已配置，留空保持");
  await page.screenshot({ path: path.join(screenshotRoot, "admin-settings.png"), fullPage: true });

  const adminSettings = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
  const serializedSettings = JSON.stringify(adminSettings);
  assert.equal(serializedSettings.includes("fixture-mail-token"), false);
  assert.equal(serializedSettings.includes("fixture-sub2api-key"), false);
  assert.equal(serializedSettings.includes("proxy-pass"), false);
  assert.equal(adminSettings.integrations.mail.headers.configured, true);
  assert.equal(adminSettings.integrations.sms.config.entries.configured, true);
  assert.equal(adminSettings.integrations.sub2api.adminApiKey.configured, true);
  assert.equal(adminSettings.integrations.proxyUrl.configured, true);

  await openView("Sub2API", "view=settings.*section=integrations");
  const sub2apiTarget = integrationsForm.getByPlaceholder("https://sub2api.example");
  const sub2apiSecret = integrationsForm.locator('input[type="password"]');
  const sub2apiGroups = integrationsForm.getByLabel("号池 ID（逗号分隔）");
  const sub2apiProxy = integrationsForm.getByLabel("Sub2API 账号代理 ID");
  const monitorToggle = integrationsForm.getByLabel("启用 Sub2API 巡检");
  await sub2apiGroups.fill("42");
  await sub2apiProxy.fill("7");
  await sub2apiSecret.fill("unsaved-sub2api-key");
  await monitorToggle.check();
  await sub2apiTarget.fill("https://sub2api.fixture/");
  await expect(sub2apiSecret).toHaveValue("unsaved-sub2api-key");
  await sub2apiTarget.fill("https://sub2api.fixture/another");
  await expect(sub2apiSecret).toHaveValue("");
  await expect(sub2apiGroups).toHaveValue("");
  await expect(sub2apiProxy).toHaveValue("");
  await expect(monitorToggle).not.toBeChecked();
  await expect(integrationsForm).toContainText("重新填写管理密钥或勾选清除原密钥");
  await expect(integrationsForm).not.toContainText("已配置，留空保持");
  await integrationsForm.getByRole("button", { name: "保存系统设置" }).click();
  await expect(page.getByRole("alert")).toContainText("请重新填写管理密钥或明确清除原密钥");
  await integrationsForm.getByLabel("清除已保存的 Sub2API 密钥").check();
  await expect(sub2apiSecret).toBeDisabled();
  await expect(monitorToggle).toBeDisabled();
  await integrationsForm.getByRole("button", { name: "取消修改" }).click();
  await expect(sub2apiTarget).toHaveValue("https://sub2api.fixture");
  await expect(sub2apiSecret).toHaveAttribute("placeholder", "已配置，不回显");

  await openView("访问控制", "view=access");
  await savePolicySet("key");
  await savePolicySet("public");
  await openView("Sub2API", "view=settings.*section=integrations");

  await integrationsForm.locator('input[placeholder="已配置，不回显"]').first().focus();
  await expect(integrationsForm.locator('input[type="password"]').first()).toHaveValue("");

  await openView("Key 管理", "view=keys");
  await page.locator('input[placeholder="例如：运营组"]').fill("fixture-ops");
  await page.getByRole("button", { name: "生成一次性 Key" }).click();
  await expect(page.getByRole("status")).toContainText("新 Key：");
  await expect(page.getByRole("status")).toHaveAttribute("aria-atomic", "true");
  await expect(page.getByText("fixture-ops", { exact: true })).toBeVisible();
  const originalKey = await page.locator(".admin-issued-secret").innerText();
  const keyRows = page.locator(".admin-key-row");
  const row = keyRows.filter({ hasText: "fixture-ops" });
  assert.ok(originalKey.length > 30);
  await page.screenshot({ path: path.join(screenshotRoot, "admin-keys.png"), fullPage: true });

  await row.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑访问 Key" });
  await expect(editor).toBeVisible();
  await editor.getByLabel("名称", { exact: true }).fill("   ");
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  await expect(editor.getByRole("alert")).toContainText("Key 名称无效");
  await editor.getByLabel("名称", { exact: true }).fill("fixture-edited");
  await editor.getByLabel("最大并发", { exact: true }).fill("1");
  for (const module of MODULES.filter(({ id }) => id !== "authorization")) {
    await editor.getByLabel(module.label, { exact: true }).uncheck();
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
    if (request.url().endsWith("/api/auth/guest-session") && request.method() === "POST") {
      guestSessions += 1;
    }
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
  assert.equal(await keyPage.evaluate((secret) => Object.values(localStorage).some(
    (value) => String(value).includes(secret),
  ), originalKey), false, "个人配置持久化不得保存访问 Key 原文");
  const keyRenewal = keyPage.waitForResponse("**/api/auth/session/renew");
  await keyPage.locator(".access-launcher").click();
  assert.equal((await keyRenewal).status(), 200);
  const accessDialog = keyPage.getByRole("dialog", { name: "工作区权限" });
  await expect(accessDialog).toBeVisible();
  await expect(accessDialog.locator(".access-identity-meta")).toContainText("Key 有效至");
  await expect(accessDialog.locator(".access-identity-meta")).toContainText("7 天无操作");
  await expect(accessDialog.locator(".access-identity-name")).toContainText("fixture-edited");
  await expect(accessDialog.locator(".access-permission-count")).toContainText(`${MODULE_IDS.length} / ${MODULE_IDS.length} 可用`);
  assert.equal(await accessDialog.locator(".access-module-item").count(), MODULE_IDS.length);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="authorization"]'),
  ).toHaveClass(/is-enabled/);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="authorization"]'),
  ).toContainText("可用");
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="token_refresh"]'),
  ).toHaveClass(/is-enabled/);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="token_refresh"]'),
  ).toContainText("可用");
  await keyPage.screenshot({
    path: path.join(screenshotRoot, "access-permissions-light.png"),
    fullPage: true,
  });
  await accessDialog.locator(".access-workspace-close").click();
  await expect(accessDialog).not.toBeVisible();
  await keyPage.locator("#toggle-theme").click();
  await expect(keyPage.locator("html")).toHaveAttribute("data-theme", "dark");
  await keyPage.locator(".access-launcher").click();
  await expect(accessDialog).toBeVisible();
  await keyPage.screenshot({
    path: path.join(screenshotRoot, "access-permissions-dark.png"),
    fullPage: true,
  });
  await accessDialog.locator(".access-workspace-close").click();
  await keyPage.locator("#toggle-theme").click();
  await expect(keyPage.locator("html")).toHaveAttribute("data-theme", "light");
  await keyPage.setViewportSize({ width: 320, height: 720 });
  await keyPage.evaluate(() => window.scrollTo(0, 0));
  await keyPage.locator(".access-launcher").click();
  await expect(keyPage.getByRole("dialog", { name: "工作区权限" })).toBeVisible();
  assert.equal(
    await keyPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    true,
    "320px 权限详情不得产生横向溢出",
  );
  const mobileActions = await accessDialog
    .locator(".access-dialog-workspace .access-dialog-actions")
    .boundingBox();
  const mobileDialog = await accessDialog.boundingBox();
  const mobileModuleList = await accessDialog.locator(".access-module-list").boundingBox();
  assert.ok(
    mobileActions && mobileActions.y + mobileActions.height <= 720,
    `320px 权限详情必须在首屏显示关闭和退出操作：${JSON.stringify({
      mobileDialog,
      mobileModuleList,
      mobileActions,
    })}`,
  );
  await keyPage.screenshot({
    path: path.join(screenshotRoot, "access-permissions-320.png"),
    fullPage: false,
  });
  await keyPage.locator(".access-workspace-close").click();
  await keyPage.setViewportSize({ width: 1440, height: 1000 });

  const policyAdmin = fixture.client();
  assert.equal((await policyAdmin.login()).status, 200);
  const setAllPolicies = async (value) => {
    const response = await policyAdmin.request(
      "/api/admin/settings",
      { policies: Object.fromEntries(MODULE_IDS.map((moduleId) => [moduleId, value])) },
      { method: "PATCH" },
    );
    assert.equal(response.status, 200, JSON.stringify(response.data));
  };
  const refreshKeyCapabilities = async (expectedCount) => {
    await keyPage.bringToFront();
    await keyPage.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(keyPage.locator(".access-launcher")).toContainText(expectedCount);
  };

  await setAllPolicies("key");
  await refreshKeyCapabilities(`1/${MODULE_IDS.length}`);
  await keyPage.locator(".access-launcher").click();
  await expect(accessDialog.locator(".access-permission-count")).toContainText(`1 / ${MODULE_IDS.length} 可用`);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="authorization"]'),
  ).toHaveClass(/is-enabled/);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="authorization"]'),
  ).toContainText("可用");
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="token_refresh"]'),
  ).toHaveClass(/is-disabled/);
  await expect(
    accessDialog.locator('.access-module-item[data-module-id="token_refresh"]'),
  ).toContainText("未开放");
  await accessDialog.locator(".access-workspace-close").click();

  await setAllPolicies("public");
  await refreshKeyCapabilities(`${MODULE_IDS.length}/${MODULE_IDS.length}`);
  await keyPage.locator('[data-view="relogin"]').click();
  await keyPage.getByRole("button", { name: "高级授权与集成" }).click();
  await keyPage.getByRole("textbox", { name: "邮箱地址", exact: true }).fill("key-browser@example.test");
  await keyPage.getByRole("button", { name: "添加任务", exact: true }).click();
  const task = keyPage.locator(".job-row").filter({ hasText: "key-browser@example.test" });
  await expect(task).toHaveClass(/status-completed/);
  await expect(task.getByRole("button", { name: "上传", exact: true })).toHaveCount(0);
  const keyConfiguration = keyPage.locator("details.console-configuration");
  if (!(await keyConfiguration.evaluate((node) => node.open))) await keyConfiguration.locator("summary").click();
  await keyPage.locator(".sub2api-toolbar").getByRole("button", { name: "配置", exact: true }).click();
  const keySub2apiDialog = keyPage.getByRole("dialog", { name: "Sub2API 配置" });
  await expect(keySub2apiDialog.getByRole("tab", { name: /后台默认/ })).toHaveCount(0);
  await keySub2apiDialog.locator('input[type="url"]').fill("https://key-sub2api.fixture");
  await keySub2apiDialog.locator('input[type="password"]').fill("key-private-sub2api");
  await keySub2apiDialog.getByRole("button", { name: "保存到本机" }).click();
  await expect(task.getByRole("button", { name: "上传", exact: true })).toBeEnabled();
  await task.getByRole("checkbox").check();
  await expect(keyPage.locator(".selection-toolbar")).toContainText("1");
  const anotherAdmin = fixture.client();
  await anotherAdmin.login();
  const keyB = (await anotherAdmin.request("/api/admin/keys", {
    name: "browser-workspace-b",
    modules: ["authorization"],
    maxConcurrency: 1,
  })).data;
  const switchKey = async (secret) => {
    await keyPage.locator(".access-launcher").evaluate((button) => button.click());
    await expect(keyPage.getByRole("dialog", { name: "工作区权限" })).toBeVisible();
    await keyPage.getByRole("button", { name: "退出 Key", exact: true }).click();
    await expect(keyPage.locator(".access-launcher")).toHaveText("访客");
    await keyPage.locator(".access-launcher").evaluate((button) => button.click());
    await expect(keyPage.getByRole("dialog", { name: "访问 Key" })).toBeVisible();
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

  await openView("全局任务", "view=operations.*panel=jobs");
  const refreshJobs = page.getByRole("button", { name: "刷新", exact: true });
  await refreshJobs.click();
  await expect(page.locator(".admin-job-list")).toContainText("key-browser@example.test");
  await keyPage.getByRole("textbox", { name: "邮箱地址", exact: true }).fill("resume@example.com");
  await keyPage.getByRole("button", { name: "添加任务", exact: true }).click();
  const activeTask = keyPage.locator(".job-row").filter({ hasText: "resume@example.com" });
  await expect(activeTask).toBeVisible();
  await refreshJobs.click();
  const adminActiveTask = page.locator(".admin-job-row").filter({ hasText: "resume@example.com" });
  await expect(adminActiveTask).toContainText("resume@example.com");
  await adminActiveTask.getByRole("button", { name: "取消", exact: true }).click();
  await refreshJobs.click();
  await expect(
    page.locator(".admin-job-row").filter({ hasText: "resume@example.com" })
      .locator(".status-badge.canceled"),
  ).toContainText("已取消");
  await page.once("dialog", (dialog) => dialog.accept());
  await page.locator(".admin-job-row").filter({ hasText: "resume@example.com" })
    .getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.locator(".admin-job-row").filter({ hasText: "resume@example.com" })).toHaveCount(0);
  await openView("管理记录", "view=operations.*panel=audit");
  await expect(page.getByRole("heading", { name: "管理记录", level: 1 })).toBeVisible();
  await expect(page.locator(".admin-audit-list")).toContainText("settings.update");

  await openView("Key 管理", "view=keys");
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

  const workspaceBRow = keyRows.filter({ hasText: "browser-workspace-b" });
  const deletesBeforeCancel = deleteRequests;
  page.once("dialog", (dialog) => dialog.dismiss());
  await workspaceBRow.getByRole("button", { name: "删除", exact: true }).click();
  assert.equal(deleteRequests, deletesBeforeCancel);
  await expect(workspaceBRow).toHaveCount(1);
  page.once("dialog", (dialog) => dialog.accept());
  await workspaceBRow.getByRole("button", { name: "删除", exact: true }).click();
  await expect(workspaceBRow).toHaveCount(0);
  assert.equal(deleteRequests, deletesBeforeCancel + 1);
  const deletedLogin = fixture.client();
  assert.equal((await deletedLogin.key(keyB.secret)).status, 401);

  await openView("收码平台", "view=settings.*section=channels");
  await page.locator(".admin-settings-form textarea").first().fill('{"Uncommitted":"discard"}');
  await page.getByRole("button", { name: "取消修改" }).click();
  await expect(page.locator(".admin-settings-form textarea").first()).toHaveValue("");
  await openView("访问控制", "view=access");
  await expect(page.locator(".admin-policy-row").first().locator("select")).toHaveValue("public");
  await openView("收码平台", "view=settings.*section=channels");
  await page.getByLabel("清除已保存的邮件请求头", { exact: true }).check();
  await page.getByLabel("清除已保存的短信配置", { exact: true }).check();
  await openView("Sub2API", "view=settings.*section=integrations");
  await page.getByLabel("清除已保存的 Sub2API 密钥", { exact: true }).check();
  await openView("授权代理", "view=settings.*section=proxy");
  await page.getByLabel("清除已保存的后台默认代理池", { exact: true }).check();
  await saveSettings();
  const cleared = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
  assert.equal(Object.hasOwn(cleared.integrations.sub2api, "adminApiKey"), false);
  assert.equal(Object.hasOwn(cleared.integrations, "proxyUrl"), false);
  assert.equal(Object.hasOwn(cleared.integrations.sms, "config"), false);
  assert.equal(cleared.integrations.mail.headers.configured, false);
  const sealedSettings = await fixture.pool.query("SELECT secret FROM app_settings WHERE id=1");
  const { createSecretBox } = await import("../src/console/infrastructure/secret-box.mjs");
  const secrets = createSecretBox(fixture.key).open(
    JSON.parse(sealedSettings.rows[0].secret),
    "app-settings",
  );
  assert.deepEqual(secrets.integrations.mail.headers, {});
  assert.equal(Object.hasOwn(secrets.integrations.sub2api, "adminApiKey"), false);

  await openView("资源与队列", "view=settings.*section=resources");
  let releaseSave;
  let savingReached;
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
  await page.getByLabel("协议并发", { exact: true }).fill("7");
  await page.getByRole("button", { name: "保存系统设置" }).click();
  await savingSeen;
  await page.getByRole("button", { name: "取消等待" }).click();
  releaseSave();
  await expect(page.getByLabel("协议并发", { exact: true })).toHaveValue("3");
  await page.unroute("**/api/admin/settings");

  await fixture.restart();
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { name: "控制台概览" })).toBeVisible();
  await openView("访问控制", "view=access");
  await expect(page.locator(".admin-policy-row").first().locator("select")).toHaveValue("public");
  await openView("Key 管理", "view=keys");
  await expect(page.getByText("fixture-edited", { exact: true })).toBeVisible();
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      `${width}px 管理端横向溢出`,
    );
    if ([320, 1440].includes(width)) {
      await page.screenshot({ path: path.join(screenshotRoot, `admin-${width}.png`), fullPage: true });
    }
  }

  assert.deepEqual(browserErrors, []);
  assert.deepEqual(
    consoleErrors.filter((message) => !message.includes("status of 400 (Bad Request)")),
    [],
  );
  console.log("admin-ui-browser: B 方向导航、主题、设置分区、真实配置保存/清除、Key 生命周期、隔离任务、重启与四种宽度全部通过");
} finally {
  await keyContext?.close();
  await browser.close();
  await fixture.close();
}
