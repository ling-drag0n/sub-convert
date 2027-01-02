import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const ACCOUNT_UNAVAILABLE_EMAIL = "account-unavailable@example.test";
const LEGACY_RELOGIN_FAILED_EMAIL = "legacy-relogin-failed@example.test";
const LEGACY_CANCELLED_EMAIL = "legacy-cancelled@example.test";
const REAL_CANCEL_EMAIL = "real-cancel@example.test";
const UPSTREAM_MESSAGE =
  "You do not have an account because it has been deleted or deactivated. " +
  "If you believe this was an error, please contact us through our help center at help.openai.com.";
const SCREENSHOT = path.resolve(
  import.meta.dirname,
  "../artifacts/screenshots/relogin-account-unavailable.png",
);

const failureCases = new Map([
  [ACCOUNT_UNAVAILABLE_EMAIL, "account_unavailable"],
  [LEGACY_RELOGIN_FAILED_EMAIL, "relogin_failed"],
  [LEGACY_CANCELLED_EMAIL, "cancelled"],
]);

const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const externalRequests = [];
const reloginRequests = [];
const pageErrors = [];
let browser;
let cancelStarted;
let cancelGate;

try {
  assert.equal((await admin.login()).status, 200);
  await fs.mkdir(path.dirname(SCREENSHOT), { recursive: true });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  context.setDefaultTimeout(12_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  const page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.message));

  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== fixture.baseUrl) {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    if (url.pathname !== "/api/v1/relogin") {
      await route.continue();
      return;
    }

    const body = request.postDataJSON() || {};
    reloginRequests.push(body);
    if (body.action === "start" && body.email === REAL_CANCEL_EMAIL) {
      cancelStarted?.resolve();
      await cancelGate.promise;
      try {
        await route.fulfill({ json: { status: "cancelled" } });
      } catch {
        // 浏览器取消请求后，路由可能已经被 Playwright 释放。
      }
      return;
    }
    if (body.action === "start" && failureCases.has(body.email)) {
      assert.equal(body.password, "FIXTURE_PASSWORD");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "failed",
          error: {
            code: failureCases.get(body.email),
            message: UPSTREAM_MESSAGE,
            retryable: false,
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "cancelled" }),
    });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  const dialog = page.locator("#relogin-dialog");

  async function runFailureCase(email) {
    await page.locator("#clear-relogin").click();
    await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();
    await page.locator("#relogin-input").fill(JSON.stringify({
      email,
      password: "FIXTURE_PASSWORD",
      totp_secret: "JBSWY3DPEHPK3PXP",
    }));
    await page.locator("#start-relogin").click();
    await expect(dialog).toBeVisible();
    await page.locator("#confirm-relogin").click();

    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    await expect(row).toHaveCount(1);
    await expect(row.locator(".status-badge")).toContainText("账号已删除或停用");
    const alert = row.getByRole("alert");
    await expect(alert).toHaveCount(1);
    await expect(alert).toHaveAttribute("aria-label", /账号已删除或停用/);
    await expect(alert).toContainText(UPSTREAM_MESSAGE);
    await expect(alert).not.toContainText("服务端没有返回可进一步区分的原因");
    await expect(alert).not.toContainText("单独重试");
    return row;
  }

  const firstRow = await runFailureCase(ACCOUNT_UNAVAILABLE_EMAIL);
  await firstRow.getByRole("alert").scrollIntoViewIfNeeded();
  await page.screenshot({ path: SCREENSHOT, fullPage: true });

  // 任何后续 renderRows（此处切换视图）都必须保留同一份诊断文本。
  await page.locator('[data-view="convert"]').click();
  await page.locator('[data-view="relogin"]').click();
  await expect(firstRow.getByRole("alert")).toContainText(UPSTREAM_MESSAGE);
  await expect(firstRow).toContainText("账号已删除或停用");

  await runFailureCase(LEGACY_RELOGIN_FAILED_EMAIL);
  await runFailureCase(LEGACY_CANCELLED_EMAIL);

  cancelStarted = Promise.withResolvers();
  cancelGate = Promise.withResolvers();
  await page.locator("#clear-relogin").click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: REAL_CANCEL_EMAIL,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(dialog).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await cancelStarted.promise;

  const cancelledRow = page.locator("#relogin-rows tr").filter({ hasText: REAL_CANCEL_EMAIL });
  await expect(cancelledRow).toHaveCount(1);
  const cancelButton = cancelledRow.locator('[data-relogin-action="cancel"]');
  await expect(cancelButton).toBeVisible();
  await cancelButton.click();
  await expect(cancelledRow.locator(".status-badge")).toHaveText("已取消");
  await expect(cancelledRow.getByRole("alert")).toHaveCount(0);
  await expect(cancelledRow).not.toContainText("账号已删除或停用");
  cancelGate.resolve();

  assert.deepEqual(externalRequests, []);
  assert.deepEqual(pageErrors, []);
  assert.equal(
    reloginRequests.filter(request => request.action === "start").length,
    4,
  );
  console.log(JSON.stringify({
    status: "passed",
    cases: [
      "account_unavailable",
      "legacy_relogin_failed",
      "legacy_cancelled",
      "real_cancel",
    ],
    screenshot: "artifacts/screenshots/relogin-account-unavailable.png",
    externalRequests: externalRequests.length,
  }));
} finally {
  cancelGate?.resolve();
  await browser?.close();
  await fixture.close();
}
