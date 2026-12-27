import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

// 只测试构建后的表单。所有验证请求在浏览器内拦截，使用虚构的号码和验证码。
const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const external = [];
const errors = [];
const submissions = [];
const cancellations = [];
const id = "local-phone-challenge";
const email = "manual-phone-dialog@example.test";
let browser;
let initial;
let pending;

function challenge(type, extra = {}) {
  return {
    status: "challenge_required", authorization_mode: "oauth",
    challenge: { id, type, expires_in: 60, attempts_left: 2, reason: "oauth_required", ...extra },
  };
}

try {
  assert.equal((await admin.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
  await installSessionCookie(context, admin, fixture.baseUrl);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== fixture.baseUrl) {
      external.push(url.origin);
      return route.abort();
    }
    if (url.pathname !== "/api/v1/relogin") return route.continue();
    const body = request.postDataJSON();
    if (body.action === "cancel") {
      cancellations.push(body.challenge_id);
      return route.fulfill({ json: { status: "cancelled" } });
    }
    assert.equal(body.authorization_mode, "oauth");
    if (body.action === "start") return route.fulfill({ json: initial });
    assert.equal(body.action, "resume");
    assert.equal(body.challenge_id, id);
    submissions.push(body.challenge_type);
    if (pending) await pending.promise;
    if (body.challenge_type === "phone_number") {
      assert.equal(body.phone_number, "+12025550123");
      return route.fulfill({ json: challenge("phone_otp", { channel: body.phone_channel }) });
    }
    if (body.phone_code === "1234") {
      return route.fulfill({ json: challenge("phone_otp", { channel: "whatsapp", reason: "invalid_code" }) });
    }
    if (body.phone_code === "5678") {
      return route.fulfill({ json: challenge("phone_otp") });
    }
    assert.equal(body.phone_code, "001234");
    return route.fulfill({ json: {
      status: "completed", authorization_mode: "oauth", job_id: "local-phone",
      credential: { email, access_token: "fixture-at", id_token: "fixture-id", refresh_token: "fixture-rt" },
    } });
  });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  const dialog = page.locator("#relogin-phone-dialog");
  const number = dialog.getByLabel("国际手机号", { exact: true });
  const code = dialog.getByLabel("手机号验证码", { exact: true });
  const submit = dialog.locator("#submit-relogin-phone");
  const cancel = dialog.locator("#cancel-relogin-phone");
  const error = dialog.getByRole("alert");
  const label = dialog.locator("#relogin-phone-channel-label");
  const sms = dialog.getByRole("radio", { name: "短信" });
  const whatsapp = dialog.getByRole("radio", { name: "WhatsApp" });

  async function openPhone(response) {
    initial = response;
    await page.locator("#clear-relogin").click();
    await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();
    await page.locator("#relogin-input").fill(JSON.stringify({ email, password: "FIXTURE_PASSWORD", mfa_code: "123456" }));
    await page.locator("#start-relogin").click();
    await page.locator("#confirm-relogin").click();
    await expect(dialog).toBeVisible();
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    await expect(row.locator("[data-relogin-challenge-field]")).toHaveCount(
      response.challenge.type === "phone_number" ? 2 : 1
    );
    await expect(row.locator("[data-relogin-action=submit-phone-challenge]")).toHaveCount(1);
    await expect(response.challenge.type === "phone_number" ? number : code).toBeFocused();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "验证弹窗横向溢出");
  }

  await openPhone(challenge("phone_number", { channel: "sms", channels: ["sms", "whatsapp"] }));
  await expect(code).toBeHidden();
  await submit.click();
  await expect(error).toContainText("国际手机号");
  await expect(number).toBeFocused();
  await number.fill("123");
  await number.press("Enter");
  await expect(number).toHaveAttribute("aria-invalid", "true");
  assert.deepEqual(submissions, []);
  await whatsapp.click();
  await expect(whatsapp).toHaveAttribute("aria-checked", "true");
  await expect(label).toHaveText("WhatsApp");
  await number.evaluate(input => {
    input.value = "+1 (202) 555-0123";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(error).toBeEmpty();
  pending = Promise.withResolvers();
  await submit.click();
  await expect.poll(() => submissions.length).toBe(1);
  await expect(dialog).toHaveAttribute("aria-busy", "true");
  await expect(submit).toBeDisabled();
  await expect(cancel).toBeEnabled();
  await submit.evaluate(button => button.form.requestSubmit());
  pending.resolve();
  pending = undefined;
  await expect(code).toBeFocused();
  await expect(number).toBeHidden();
  await expect(label).toHaveText("WhatsApp");
  await code.fill("01");
  await submit.click();
  await expect(error).toContainText("4–8 位");
  assert.deepEqual(submissions, ["phone_number"]);
  await code.fill("1234");
  await code.press("Enter");
  await expect(error).toContainText("验证码不正确");
  await expect(code).toBeFocused();
  await code.fill("5678");
  await submit.click();
  await expect(error).toContainText("请核对手机验证码后重新提交");
  await expect(label).toHaveText("WhatsApp");
  await code.evaluate(input => { input.value = "001234"; });
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();
  await expect(page.locator('#session-logout-dialog, #open-session-page, [data-relogin-action="open-security-settings"]')).toHaveCount(0);
  assert.deepEqual(submissions, ["phone_number", "phone_otp", "phone_otp", "phone_otp"]);
  assert.deepEqual(cancellations, []);

  await page.setViewportSize({ width: 320, height: 568 });
  await openPhone(challenge("phone_number", { channels: ["sms"] }));
  await expect(whatsapp).toBeDisabled();
  await expect(sms).toHaveAttribute("aria-checked", "true");
  await expect(label).toHaveText("短信");
  await number.fill("+12025550123");
  pending = Promise.withResolvers();
  await number.press("Enter");
  await expect.poll(() => submissions.length).toBe(5);
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => cancellations.length).toBe(1);
  pending.resolve();
  pending = undefined;
  await page.setViewportSize({ width: 1440, height: 900 });

  // Escape 只隐藏弹窗，不取消 challenge；随后通过表格行内控件继续同一会话。
  await openPhone(challenge("phone_number", { channels: ["sms"] }));
  const inlineRow = page.locator("#relogin-rows tr").filter({ hasText: email });
  const inlineNumber = inlineRow.locator('[data-relogin-challenge-field="phoneNumber"]');
  await expect(inlineNumber).toBeVisible();
  await expect(inlineRow.locator('[data-relogin-action="submit-phone-challenge"]')).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect.poll(() => cancellations.length).toBe(1);
  await page.waitForTimeout(100);
  await inlineNumber.fill("+12025550123");
  await inlineRow.locator('[data-relogin-action="submit-phone-challenge"]').evaluate(button => button.click());
  await expect.poll(() => submissions.length).toBe(6);
  const inlineCode = inlineRow.locator('[data-relogin-challenge-field="phoneCode"]');
  await expect(inlineCode).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(100);
  await inlineCode.fill("001234");
  await inlineRow.locator('[data-relogin-action="submit-phone-challenge"]').evaluate(button => button.click());
  await expect.poll(() => submissions.length).toBe(7);
  await expect(page.locator("#download-relogin-results")).toBeEnabled();
  assert.deepEqual(submissions.slice(5), ["phone_number", "phone_otp"]);

  // 显式“取消登录”仍会真正取消 challenge。
  await openPhone(challenge("phone_number", { channels: [] }));
  await expect(submit).toBeDisabled();
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => cancellations.length).toBe(2);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(JSON.stringify({ status: "passed", viewports: [1440, 320], submissions, cancellations: cancellations.length, externalRequests: 0 }));
} finally {
  pending?.resolve();
  await browser?.close();
  await fixture.close();
}
