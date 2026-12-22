import assert from "node:assert/strict";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const root = path.resolve(import.meta.dirname, "..");
const email = "totp-email-browser@example.test";
const protocolScript = path.join(root, "test", "mock-totp-email-protocol.mjs");
const fixture = await createPersonalIntegrationFixture({ protocolScript });
const admin = fixture.client();
const externalRequests = [];
const pageErrors = [];
let browser;

try {
  assert.equal((await admin.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
  });
  context.setDefaultTimeout(15_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  const page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();

  const input = page.locator("#relogin-input");
  const start = page.locator("#start-relogin");
  const confirm = page.locator("#confirm-relogin");
  const emailDialog = page.locator("#relogin-email-code-dialog");
  const code = emailDialog.locator("#relogin-email-code-input");
  const submit = emailDialog.locator("#submit-relogin-email-code");
  const cancel = emailDialog.locator("#cancel-relogin-email-code");

  async function startFixture() {
    await page.locator("#clear-relogin").click();
    await input.fill(JSON.stringify({
      email,
      password: "FIXTURE_PASSWORD",
      totp_secret: "JBSWY3DPEHPK3PXP",
    }));
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.locator("#relogin-dialog")).toBeVisible();
    await confirm.click();
    await expect(emailDialog).toBeVisible();
    await expect(code).toBeFocused();
    await expect(emailDialog.locator("#relogin-email-code-account")).toHaveText(email);
  }

  // 首次验证：自动 TOTP 后必须由真实本地 observer 推进到邮箱验证码窗口。
  await startFixture();
  await code.fill("123456");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(emailDialog).toBeVisible();
  await expect(code).toBeFocused();
  await expect(emailDialog.locator("#relogin-email-code-error")).toContainText("验证码不正确");

  await code.fill("654321");
  await submit.click();
  await expect(emailDialog).toBeHidden();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  // 第二次验证：同一真实 challenge 窗口可以取消，并会结束本地任务。
  await startFixture();
  await cancel.click();
  await expect(emailDialog).toBeHidden();
  await expect(page.locator("#relogin-input-status")).toContainText("已识别 1 个账号");

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({
    status: "passed",
    challenge: "automatic_totp_to_email_otp",
    retries: 1,
    cancellation: true,
    externalRequests: 0,
  }));
} finally {
  await browser?.close();
  await fixture.close();
}
