import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

// 只使用本地 fixture。该回归覆盖邮箱挑战弹窗的视口定位、窄屏滚动和
// “收起弹窗后继续同一 challenge”的行为，不访问任何外部站点。
const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const email = `${"layout"}${"a".repeat(180)}@example.test`;
const normalEmail = "layout-normal@example.test";
const phoneEmail = "layout-phone@example.test";
const longMessage = "本地 fixture 错误提示 ".repeat(80);
const challengeId = "layout-email-challenge";
const normalChallengeId = "layout-normal-email-challenge";
const phoneChallengeId = "layout-phone-challenge";
const externalRequests = [];
const cancellations = [];
const submissions = [];
let browser;

try {
  assert.equal((await admin.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1_440, height: 900 },
    locale: "zh-CN",
  });
  context.setDefaultTimeout(15_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  const page = await context.newPage();
  const pageErrors = [];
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
  await page.route("**/api/v1/relogin", async route => {
    const body = route.request().postDataJSON() || {};
    if (body.action === "cancel") {
      cancellations.push(body.challenge_id || "");
      await route.fulfill({ json: { status: "cancelled" } });
      return;
    }
    if (body.action === "start") {
      const phone = body.email === phoneEmail;
      const normal = body.email === normalEmail;
      await route.fulfill({ json: {
        status: "challenge_required",
        authorization_mode: "oauth",
        job_id: "layout-job",
        challenge: {
          id: phone ? phoneChallengeId : normal ? normalChallengeId : challengeId,
          type: phone ? "phone_number" : "email_otp",
          reason: phone ? "phone_required" : normal ? "oauth_required" : "email_otp_timeout",
          message: phone
            ? "请绑定本次登录使用的国际手机号"
            : normal
              ? "账号已进入 OAuth 授权，请输入本次收到的邮箱验证码。"
              : longMessage,
          channels: phone ? ["sms", "whatsapp"] : undefined,
          expires_in: 600,
          attempts_left: 2,
        },
      } });
      return;
    }
    assert.equal(body.action, "resume");
    submissions.push(body.email_code || body.phone_number || body.phone_code);
    if (body.challenge_id === phoneChallengeId && body.challenge_type === "phone_number") {
      assert.equal(body.phone_channel, "whatsapp");
      await route.fulfill({ json: {
        status: "challenge_required",
        authorization_mode: "oauth",
        job_id: "layout-job",
        challenge: {
          id: phoneChallengeId,
          type: "phone_otp",
          reason: "phone_required",
          message: "请输入收到的手机验证码",
          expires_in: 600,
          attempts_left: 2,
          channel: body.phone_channel,
        },
      } });
      return;
    }
    await route.fulfill({ json: {
      status: "completed",
      authorization_mode: "oauth",
      job_id: "layout-job",
      credential: {
        email,
        access_token: "fixture-layout-at",
        refresh_token: "fixture-layout-rt",
        id_token: "fixture-layout-id",
      },
    } });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();

  const dialog = page.locator("#relogin-email-code-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#relogin-email-code-input")).toBeFocused();
  const row = page.locator("#relogin-rows tr").filter({ hasText: email });
  await expect(row).toHaveCount(1);

  const layoutSnapshots = [];
  const screenshotDir = path.resolve(import.meta.dirname, "../artifacts/screenshots");
  await fs.mkdir(screenshotDir, { recursive: true });
  for (const viewport of [
    [1_440, 900],
    [1_098, 864],
    [740, 360],
    [390, 664],
    [320, 568],
  ]) {
    await page.setViewportSize({ width: viewport[0], height: viewport[1] });
    await page.evaluate(() => window.scrollTo(0, 0));
    const snapshot = await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const panel = element.querySelector(".refresh-dialog-panel");
      const actions = element.querySelector(".refresh-dialog-actions");
      const panelRect = panel?.getBoundingClientRect();
      const actionsRect = actions?.getBoundingClientRect();
      return {
        open: element.open,
        modal: element.matches(":modal"),
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        pageScrollY: window.scrollY,
        pageWidth: document.documentElement.scrollWidth,
        panelScrollHeight: panel?.scrollHeight || 0,
        panelClientHeight: panel?.clientHeight || 0,
        panelTop: panelRect?.top ?? 0,
        panelBottom: panelRect?.bottom ?? 0,
        actionsTop: actionsRect?.top ?? 0,
        actionsBottom: actionsRect?.bottom ?? 0,
      };
    });
    layoutSnapshots.push(snapshot);
    assert.equal(snapshot.open, true, `弹窗在 ${viewport.join("x")} 不可见`);
    assert.equal(snapshot.modal, true, `邮箱验证必须使用 modal dialog：${viewport.join("x")}，布局=${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.top >= -1, `弹窗顶部被裁切：${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.bottom <= snapshot.viewportHeight + 1, `弹窗底部被裁切：${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.left >= -1 && snapshot.right <= snapshot.viewportWidth + 1,
      `弹窗横向溢出：${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.pageWidth <= snapshot.viewportWidth + 1,
      `弹窗或内容造成页面横向滚动：${JSON.stringify(snapshot)}`);
    assert.equal(snapshot.pageScrollY, 0, `打开弹窗改变页面滚动位置：${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.actionsTop >= snapshot.panelTop - 1
      && snapshot.actionsBottom <= snapshot.panelBottom + 1,
    `操作区不在弹窗面板内：${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.actionsTop >= -1 && snapshot.actionsBottom <= snapshot.viewportHeight + 1,
      `操作区未保持在视口内：${JSON.stringify(snapshot)}`);

    if (viewport[0] === 1_440) {
      await page.screenshot({ path: path.join(screenshotDir, "relogin-email-dialog-desktop.png") });
    }
    if (viewport[0] === 390) {
      await page.screenshot({ path: path.join(screenshotDir, "relogin-email-dialog-mobile.png") });
    }

    // 实际滚动容器由 CSS 决定：可能是 dialog，也可能是其 panel。
    // 两者都尝试滚到底部，不假定某一个节点一定承担 overflow。
    await dialog.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      const panel = element.querySelector(".refresh-dialog-panel");
      if (panel) panel.scrollTop = panel.scrollHeight;
      const copy = element.querySelector(".refresh-dialog-copy");
      if (copy) copy.scrollTop = copy.scrollHeight;
    });
    await expect(dialog.locator("#submit-relogin-email-code")).toBeVisible();
    const button = await dialog.locator("#submit-relogin-email-code").evaluate(element => {
      const rect = element.getBoundingClientRect();
      const dialogRect = element.closest("dialog").getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        dialogTop: dialogRect.top,
        dialogBottom: dialogRect.bottom,
      };
    });
    assert.ok(button.top >= button.dialogTop - 1 && button.bottom <= button.dialogBottom + 1,
      `滚动后提交按钮仍被裁切：${JSON.stringify(button)}`);
  }

  // 收起只隐藏窗口，不能取消 challenge；行内控件必须提交同一个 challenge。
  await dialog.locator("#dismiss-relogin-email-code").click();
  await expect(dialog).toBeHidden();
  assert.deepEqual(cancellations, []);
  const inlineInput = row.locator('[data-relogin-challenge-field="emailCode"]');
  const inlineSubmit = row.locator('[data-relogin-action="submit-email-code"]');
  await expect(inlineInput).toBeVisible();
  await expect(inlineSubmit).toBeVisible();
  await inlineInput.fill("123");
  // 不足 6 位时按钮不可用，按 Enter 仍须给出明确的行内校验结果。
  await inlineInput.press("Enter");
  await expect(row).toContainText("请输入 6 位邮箱验证码");
  assert.deepEqual(submissions, []);
  assert.deepEqual(cancellations, []);
  await inlineInput.fill("654321");
  await expect(inlineSubmit).toBeEnabled();
  await inlineSubmit.click();
  await expect.poll(() => submissions).toEqual(["654321"]);
  await expect(dialog).toBeHidden();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  // 普通 OAuth 文案不能被 timeout 文案分支替换。
  await page.setViewportSize({ width: 1_440, height: 900 });
  await page.locator("#clear-relogin").click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: normalEmail,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#relogin-email-code-description")).toContainText("本次新收到的 6 位邮箱验证码");
  await page.screenshot({ path: path.join(screenshotDir, "relogin-email-dialog-desktop.png") });
  await page.setViewportSize({ width: 390, height: 664 });
  await page.screenshot({ path: path.join(screenshotDir, "relogin-email-dialog-mobile.png") });
  await page.setViewportSize({ width: 1_440, height: 900 });
  await dialog.locator("#relogin-email-code-input").fill("123456");
  await dialog.locator("#submit-relogin-email-code").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  // 手机号两步挑战同样使用视口内 modal，并可在收起后通过行内输入继续。
  await page.setViewportSize({ width: 740, height: 360 });
  await page.locator("#clear-relogin").click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: phoneEmail,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  const phoneDialog = page.locator("#relogin-phone-dialog");
  await expect(phoneDialog).toBeVisible();
  await expect(phoneDialog.locator("#relogin-phone-number-input")).toBeFocused();
  const focusedPhone = await phoneDialog.locator("#relogin-phone-number-input").evaluate(element => {
    const rect = element.getBoundingClientRect();
    const visible = element.closest(".refresh-dialog-copy").getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, visibleTop: visible.top, visibleBottom: visible.bottom };
  });
  assert.ok(focusedPhone.top >= focusedPhone.visibleTop - 1
    && focusedPhone.bottom <= focusedPhone.visibleBottom + 1,
  `聚焦的手机号输入框被内容区裁切：${JSON.stringify(focusedPhone)}`);
  const phoneLayout = await phoneDialog.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, width: rect.width,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      modal: element.matches(":modal"), pageWidth: document.documentElement.scrollWidth };
  });
  assert.equal(phoneLayout.modal, true, `手机号弹窗不是 modal：${JSON.stringify(phoneLayout)}`);
  assert.ok(phoneLayout.top >= -1 && phoneLayout.bottom <= phoneLayout.viewportHeight + 1,
    `手机号弹窗被视口裁切：${JSON.stringify(phoneLayout)}`);
  assert.ok(phoneLayout.width <= phoneLayout.viewportWidth + 1 && phoneLayout.pageWidth <= phoneLayout.viewportWidth + 1,
    `手机号弹窗横向溢出：${JSON.stringify(phoneLayout)}`);
  await page.screenshot({ path: path.join(screenshotDir, "relogin-phone-dialog-mobile.png") });
  await phoneDialog.locator("#relogin-phone-number-input").fill("+12025550123");
  await phoneDialog.locator("#dismiss-relogin-phone").click();
  const phoneRow = page.locator("#relogin-rows tr").filter({ hasText: phoneEmail });
  const phoneNumber = phoneRow.locator('[data-relogin-challenge-field="phoneNumber"]');
  await expect(phoneNumber).toHaveValue("+12025550123");
  const channel = phoneRow.locator('[data-relogin-challenge-field="phoneChannel"]');
  await channel.selectOption("whatsapp");
  await expect(channel).toHaveValue("whatsapp");
  await phoneRow.locator('[data-relogin-action="submit-phone-challenge"]').click();
  await expect(phoneDialog).toBeVisible();
  const phoneOtpLayout = await phoneDialog.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, width: rect.width,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      modal: element.matches(":modal"), pageWidth: document.documentElement.scrollWidth };
  });
  assert.equal(phoneOtpLayout.modal, true, `手机验证码弹窗不是 modal：${JSON.stringify(phoneOtpLayout)}`);
  assert.ok(phoneOtpLayout.top >= -1 && phoneOtpLayout.bottom <= phoneOtpLayout.viewportHeight + 1,
    `手机验证码弹窗被视口裁切：${JSON.stringify(phoneOtpLayout)}`);
  await phoneDialog.locator("#relogin-phone-code-input").press("Escape");
  await expect(phoneDialog).toBeHidden();
  await phoneRow.locator('[data-relogin-challenge-field="phoneCode"]').fill("123456");
  await phoneRow.locator('[data-relogin-action="submit-phone-challenge"]').click();
  await expect.poll(() => submissions.at(-1)).toBe("123456");
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(cancellations, []);
  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({
    status: "passed",
    snapshots: layoutSnapshots.map(({ viewportWidth, viewportHeight, top, bottom, modal }) => ({
      viewport: `${viewportWidth}x${viewportHeight}`, top, bottom, modal,
    })),
    inlineContinuation: true,
    cancelRequests: cancellations.length,
    externalRequests: externalRequests.length,
  }));
} finally {
  await browser?.close();
  await fixture.close();
}
