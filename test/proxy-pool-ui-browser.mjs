import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const screenshots = path.resolve("docs/screenshots");
await fs.mkdir(screenshots, { recursive: true });
const fixture = await createAdminFixture();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  locale: "zh-CN",
  timezoneId: "Asia/Hong_Kong",
});
context.setDefaultTimeout(10_000);
const page = await context.newPage();
const externalRequests = [];
const browserErrors = [];
let probeMode = "success";
let cancelSeen = false;
let cancelGate = null;
let cancelDone = null;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function openAdminSettings() {
  await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { name: "管理员登录" })).toBeVisible();
  await page.getByLabel("账号").fill("admin");
  await page.getByLabel("密码").fill("fixture-admin-password");
  await page.getByRole("button", { name: "登录管理端" }).click();
  await expect(page.getByRole("heading", { name: "控制台概览" })).toBeVisible();
  const item = page.locator(".admin-nav-item").filter({ hasText: "授权代理" });
  await item.click();
  await expect(page).toHaveURL(/view=settings.*section=proxy/);
  return page.locator(".admin-settings-form");
}

try {
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (
      ["http:", "https:"].includes(requestUrl.protocol)
      && requestUrl.origin !== fixture.baseUrl
    ) {
      externalRequests.push(requestUrl.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.route("**/api/admin/proxy-pool/check", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const body = route.request().postDataJSON();
    if (probeMode === "cancel") {
      cancelSeen = true;
      try {
        await cancelGate.promise;
        await route.fulfill({
          json: {
            results: [{
              index: 0,
              label: "http://cancel.fixture:8080",
              ok: true,
              latencyMs: 12,
              status: 200,
              ip: "192.0.2.30",
              error: null,
            }],
          },
        });
      } catch {
        // 请求被 AbortSignal 取消后，route 可能已经关闭。
      } finally {
        cancelDone.resolve();
      }
      return;
    }
    assert.equal(typeof body.text, "string");
    const failed = probeMode === "failure";
    await route.fulfill({
      json: {
        results: failed
          ? [{
            index: 0,
            label: "http://proxy-a.fixture:8080",
            ok: false,
            latencyMs: null,
            status: 502,
            ip: null,
            error: "连接失败 fixture",
          }, {
            index: 1,
            label: "socks5h://proxy-b.fixture:1080",
            ok: true,
            latencyMs: 80,
            status: 200,
            ip: "192.0.2.11",
            error: null,
          }]
          : [{
            index: 0,
            label: "http://proxy-a.fixture:8080",
            ok: true,
            latencyMs: 123,
            status: 200,
            ip: "192.0.2.10",
            error: null,
          }, {
            index: 1,
            label: "socks5h://proxy-b.fixture:1080",
            ok: true,
            latencyMs: 180,
            status: 200,
            ip: "192.0.2.11",
            error: null,
          }],
      },
    });
  });
  page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });

  const settingsForm = await openAdminSettings();
  const proxyInput = settingsForm.locator(".proxy-pool-input").first();
  const proxyDetails = proxyInput.locator("details");
  const proxySummary = proxyDetails.locator("summary");
  const proxyText = proxyDetails.locator("textarea");

  await expect(proxyInput).toContainText("未配置代理");
  await proxySummary.focus();
  await proxySummary.press("Enter");
  await expect(proxyDetails).toHaveAttribute("open", "");
  await proxyText.fill("http://user:fixture-secret@proxy.fixture:invalid");
  await expect(proxyInput).toContainText("第 1 行代理格式错误");
  await expect(proxyInput.getByRole("button", { name: "测活" })).toBeDisabled();
  assert.doesNotMatch(await proxyInput.locator(".app-feedback").innerText(), /fixture-secret/);
  const rawPool = [
    "http://user-a:pass-a@proxy-a.fixture:8080",
    "socks5h://region-{sid}:pass-b@proxy-b.fixture:1080",
    "socks5h://region-{sid}:pass-b@proxy-b.fixture:1080",
  ].join("\n");
  await proxyText.fill(rawPool);
  await expect(proxyInput).toContainText("2 条代理 · 1 条带 {sid}");
  await proxyInput.getByRole("button", { name: "整理格式" }).click();
  const normalizedPool = [
    "http://user-a:pass-a@proxy-a.fixture:8080/",
    "socks5h://region-{sid}:pass-b@proxy-b.fixture:1080",
  ].join("\n");
  await expect(proxyText).toHaveValue(normalizedPool);
  await proxySummary.click();
  await expect(proxyText).toHaveValue(normalizedPool);
  await proxySummary.click();

  probeMode = "success";
  await proxyInput.getByRole("button", { name: "测活" }).click();
  await expect(proxyInput.locator(".proxy-pool-results")).toContainText("2/2 条代理可用");
  await expect(proxyInput.locator(".proxy-pool-results")).toContainText("HTTP 200");
  assert.doesNotMatch(await proxyInput.locator(".proxy-pool-results").innerText(), /pass-a|pass-b/);
  const contrastSelectors = [
    ".proxy-pool-summary-main strong", ".proxy-pool-summary-main span",
    ".proxy-pool-help", ".proxy-pool-policy", ".proxy-pool-button",
    ".proxy-pool-result > span", ".proxy-pool-body textarea",
  ];
  await assertReadableText(page, contrastSelectors);
  await proxyInput.screenshot({ path: path.join(screenshots, "admin-proxy-pool-light.png") });
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await assertReadableText(page, contrastSelectors);
  await proxyInput.screenshot({ path: path.join(screenshots, "admin-proxy-pool-dark.png") });
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${width}px 代理池布局不得产生横向溢出`);
    if (width === 320) {
      await proxyInput.screenshot({ path: path.join(screenshots, "admin-proxy-pool-320.png") });
    }
  }

  probeMode = "failure";
  await proxyInput.getByRole("button", { name: "测活" }).click();
  await expect(proxyInput.locator(".proxy-pool-results")).toContainText("1/2 条代理可用");
  await expect(proxyInput.locator(".proxy-pool-results")).toContainText("连接失败 fixture");

  await proxyText.fill("http://changed-user:changed-pass@changed.fixture:8080");
  await expect(proxyInput.locator(".proxy-pool-results")).toHaveCount(0);
  await expect(proxyInput.getByText("连接失败 fixture", { exact: true })).toHaveCount(0);

  cancelGate = deferred();
  cancelDone = deferred();
  cancelSeen = false;
  probeMode = "cancel";
  await proxyInput.getByRole("button", { name: "测活" }).click();
  await expect.poll(() => cancelSeen).toBe(true);
  await expect(proxyInput.getByRole("button", { name: "取消测活" })).toBeVisible();
  await proxyInput.getByRole("button", { name: "取消测活" }).click();
  cancelGate.resolve();
  await cancelDone.promise;
  await expect(proxyInput.getByRole("button", { name: "测活" })).toBeVisible();
  await expect(proxyInput.locator(".proxy-pool-results")).toHaveCount(0);

  const secretProxy = "http://fixture-user:fixture-secret@proxy-secret.fixture:8080";
  await settingsForm.getByLabel("启用后台默认代理池").check();
  await proxyText.fill(secretProxy);
  const saveResponse = page.waitForResponse((response) =>
    response.url() === `${fixture.baseUrl}/api/admin/settings`
      && response.request().method() === "PATCH");
  await settingsForm.getByRole("button", { name: "保存系统设置" }).click();
  const response = await saveResponse;
  assert.equal(response.status(), 200);
  await expect(proxyText).toHaveValue("");
  await expect(proxyInput).toContainText("已配置默认代理");
  assert.doesNotMatch(await page.locator("body").innerText(), /fixture-secret/);
  const savedSettings = await page.evaluate(async () => (await fetch("/api/admin/settings")).json());
  assert.equal(savedSettings.integrations.proxyUrl.configured, true);
  assert.equal(savedSettings.integrations.proxyEnabled, true);
  assert.doesNotMatch(JSON.stringify(savedSettings), /fixture-secret/);
  await page.locator(".admin-settings-section").screenshot({
    path: path.join(screenshots, "admin-authorization-proxy-light.png"),
  });
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await page.locator(".admin-settings-section").screenshot({
    path: path.join(screenshots, "admin-authorization-proxy-dark.png"),
  });
  await page.getByRole("button", { name: "亮色", exact: true }).click();

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await expect(page.locator("#relogin-view")).toBeVisible();
  const userProxy = page.locator("#relogin-proxy .authorization-proxy-section");
  await expect(userProxy).toContainText("使用后台默认");
  await expect(userProxy).toContainText("留空时使用后台默认代理池");
  await userProxy.screenshot({ path: path.join(screenshots, "user-authorization-proxy-default.png") });
  await page.locator(".studio-advanced-launcher").click();
  const advancedDialog = page.locator(".studio-advanced-dialog");
  await expect(advancedDialog).toBeVisible();
  await expect(page.getByRole("heading", { name: "高级授权与集成" })).toBeVisible();
  const advancedProxy = advancedDialog.locator(".authorization-proxy-section .proxy-pool-input");
  await expect(advancedProxy).toHaveCount(1);
  await expect(advancedProxy).toContainText("本次任务代理");
  const advancedText = advancedProxy.locator("textarea");
  if (await advancedProxy.locator("details").getAttribute("open") === null) {
    await advancedProxy.locator("details > summary").click();
  }
  await advancedText.fill("http://advanced-user:advanced-pass@advanced.fixture:8080");
  await expect(advancedProxy).toContainText("1 条代理");
  await advancedProxy.locator("details > summary").click();
  await expect(advancedText).toHaveValue("http://advanced-user:advanced-pass@advanced.fixture:8080");
  await page.locator(".studio-advanced-close").click();
  await expect(advancedDialog).toBeHidden();
  await expect(userProxy.locator("textarea")).toHaveValue("http://advanced-user:advanced-pass@advanced.fixture:8080");

  const visitorContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
  });
  const visitorPage = await visitorContext.newPage();
  await visitorPage.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await visitorPage.locator('[data-view="relogin"]').click();
  const firstVisitorProxy = visitorPage.locator("#relogin-proxy .authorization-proxy-section");
  await expect(firstVisitorProxy.locator("textarea")).toBeEnabled();
  if (await firstVisitorProxy.locator("details").getAttribute("open") === null) {
    await firstVisitorProxy.locator("summary").click();
  }
  const visitorIdentity = await visitorPage.evaluate(async () => (await (await fetch("/api/bootstrap")).json()).identity);
  assert.equal(visitorIdentity.kind, "guest", "填写代理前应先建立稳定访客工作区");
  await firstVisitorProxy.locator("textarea").fill("http://visitor:pass@visitor.fixture:8080");
  assert.equal(await visitorPage.evaluate(() => localStorage.getItem("sub-convert:personal-settings:v1:visitor%3A")), null,
    "个人代理不应写入临时 visitor 工作区");
  await visitorPage.locator(".studio-advanced-launcher").click();
  await expect(visitorPage.locator(".studio-advanced-dialog")).toBeVisible();
  const visitorProxy = visitorPage.locator(".studio-advanced-dialog .authorization-proxy-section");
  await expect(visitorProxy.locator(".proxy-pool-input")).toHaveCount(1);
  await expect(visitorProxy).toContainText("将使用自填代理");
  if (await visitorProxy.locator("details").getAttribute("open") === null) {
    await visitorProxy.locator("summary").click();
  }
  await expect(visitorProxy.locator("textarea")).toHaveValue("http://visitor:pass@visitor.fixture:8080");
  await expect(visitorProxy).toContainText("将使用自填代理");
  await visitorPage.locator(".studio-advanced-close").click();

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const disabled = await admin.request("/api/admin/settings", {
    integrations: { proxyEnabled: false }, policies: { authorization: "public" },
  }, { method: "PATCH" });
  assert.equal(disabled.status, 200);
  await visitorPage.reload({ waitUntil: "networkidle" });
  await visitorPage.locator('[data-view="relogin"]').click();
  const requiredProxy = visitorPage.locator("#relogin-proxy .authorization-proxy-section");
  await expect(requiredProxy.locator("textarea")).toHaveValue("http://visitor:pass@visitor.fixture:8080");
  await requiredProxy.locator("textarea").fill("");
  await expect(requiredProxy).toContainText("后台默认代理池未启用");
  await expect(requiredProxy.locator("textarea")).toBeVisible();
  await visitorPage.locator("#relogin-input").fill("required@example.test----fixture-password----JBSWY3DPEHPK3PXP");
  let reloginRequests = 0;
  visitorPage.on("request", (request) => {
    if (request.url().endsWith("/api/v1/relogin")) reloginRequests += 1;
  });
  await visitorPage.locator("#start-relogin").click();
  await expect(visitorPage.locator(".app-notifications")).toContainText("请填写授权代理");
  await expect(visitorPage.locator("#relogin-dialog")).toBeHidden();
  assert.equal(reloginRequests, 0);
  await requiredProxy.locator("textarea").fill("http://visitor:pass@visitor.fixture:8080");
  await expect(requiredProxy).toContainText("将使用自填代理");
  await visitorPage.locator("#start-relogin").click();
  await expect(visitorPage.locator("#relogin-dialog")).toBeVisible();
  await visitorPage.locator("#cancel-relogin").click();
  await assertReadableText(visitorPage, [
    "#relogin-proxy .authorization-proxy-title-row h3",
    "#relogin-proxy .authorization-proxy-rule",
    "#relogin-proxy .authorization-proxy-state",
    "#relogin-proxy textarea",
  ]);
  await requiredProxy.screenshot({ path: path.join(screenshots, "user-authorization-proxy-custom.png") });
  const empty = await admin.request("/api/admin/settings", {
    integrations: { proxyEnabled: true, proxyUrl: null },
  }, { method: "PATCH" });
  assert.equal(empty.status, 200);
  await visitorPage.reload({ waitUntil: "networkidle" });
  await visitorPage.locator('[data-view="relogin"]').click();
  await expect(requiredProxy.locator("textarea")).toHaveValue("http://visitor:pass@visitor.fixture:8080");
  await requiredProxy.locator("textarea").fill("");
  await expect(requiredProxy).toContainText("后台默认代理池尚未配置");
  await expect(requiredProxy.locator("textarea")).toHaveValue("");
  await requiredProxy.screenshot({ path: path.join(screenshots, "user-authorization-proxy-required.png") });
  await visitorPage.locator("#toggle-theme").click();
  await assertReadableText(visitorPage, [
    "#relogin-proxy .authorization-proxy-title-row h3",
    "#relogin-proxy .authorization-proxy-state",
    "#relogin-proxy .app-feedback-content",
    "#relogin-proxy textarea",
  ]);
  await requiredProxy.screenshot({ path: path.join(screenshots, "user-authorization-proxy-dark.png") });
  await visitorPage.setViewportSize({ width: 320, height: 900 });
  assert.ok(await visitorPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await requiredProxy.screenshot({ path: path.join(screenshots, "user-authorization-proxy-320.png") });
  await visitorContext.close();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(browserErrors, []);
  console.log("proxy-pool-ui-browser: 独立代理设置/开关/整理/测活与用户端默认/自填/必填状态、访客输入复用全部通过");
} finally {
  await browser.close();
  await fixture.close();
}
