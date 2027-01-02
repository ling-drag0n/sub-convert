import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const fixture = await createPersonalIntegrationFixture();
const client = fixture.client();
const externalRequests = [];
const pageErrors = [];
const password = "RESPONSE_FIXTURE_PASSWORD";
const secret = "RESPONSE_FIXTURE_SECRET";
const cases = [
  { name: "html", status: 502, contentType: "text/html; charset=utf-8", format: "网页", body: `<html>${password} ${secret}</html>` },
  { name: "text", status: 502, contentType: "text/plain", format: "普通文本", body: `${password} ${secret}` },
  { name: "json", status: 200, contentType: "application/json", format: "JSON", body: '{"status":' },
];
let active;
let browser;

try {
  assert.equal((await client.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  await installSessionCookie(context, client, fixture.baseUrl);
  const page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== fixture.baseUrl) {
      externalRequests.push(url.href);
      return route.abort();
    }
    if (url.pathname !== "/api/v1/relogin") return route.continue();
    assert.equal(route.request().postDataJSON().action, "start");
    return route.fulfill({ status: active.status, contentType: active.contentType, body: active.body });
  });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  for (const entry of cases) {
    active = entry;
    const email = `response-${entry.name}@example.test`;
    await page.locator("#clear-relogin").click();
    await page.locator("#relogin-input").fill(JSON.stringify({ email, password, mfa_code: "123456" }));
    await page.locator("#start-relogin").click();
    await page.locator("#confirm-relogin").click();
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    await expect(row.locator(".status-badge")).toHaveText("服务响应异常");
    await expect(row.locator(".relogin-error-meta")).toContainText(`本站 HTTP ${entry.status}`);
    await expect(row.locator(".relogin-error-meta")).toContainText(`响应：${entry.format}`);
    await expect(row.locator(".relogin-error-meta")).toContainText(`类型：${entry.contentType}`);
    await expect(row.locator(".relogin-error-detail")).toContainText(`HTTP ${entry.status}`);
    const feedback = await row.locator(".credential-status").innerText();
    assert.doesNotMatch(feedback, /SyntaxError|Unexpected token|TLS|没有返回完整的 OAuth/);
    assert.ok(!feedback.includes(password) && !feedback.includes(secret));
    await expect(page.locator("#stop-relogin")).toBeHidden();
  }
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({ status: "passed", cases: cases.map(entry => entry.name), externalRequests: 0 }));
} finally {
  await browser?.close();
  await fixture.close();
}
