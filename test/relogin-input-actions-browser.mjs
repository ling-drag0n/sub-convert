import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

// 这组测试只走本地 fixture API；生产 dist 由主代理在修复后重新 build。
const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const evidence = {
  status: "started",
  externalRequests: [],
  pageErrors: [],
  starts: [],
  scenarios: [],
};
let browser;
let page;

const candidate = (email, { totp = true } = {}) => JSON.stringify({
  email,
  password: "FIXTURE_PASSWORD",
  ...(totp ? { totp_secret: "JBSWY3DPEHPK3PXP" } : {}),
});

async function waitForIdle() {
  await expect(page.locator("#stop-relogin")).toBeHidden();
}

async function clearInput() {
  await page.locator("#clear-relogin").click();
  await expect(page.locator("#relogin-rows tr")).toHaveCount(0);
}

async function parseCandidate(email, options) {
  await page.locator("#relogin-input").fill(candidate(email, options));
  await page.clock.fastForward(220);
  await expect(page.locator("#relogin-rows tr").filter({ hasText: email })).toHaveCount(1);
}

async function scenario(name, fn) {
  try {
    await fn();
    evidence.scenarios.push({ name, status: "passed" });
  } catch (error) {
    evidence.scenarios.push({
      name,
      status: "failed",
      error: { name: error.name, message: error.message },
    });
  }
}

try {
  assert.equal((await admin.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
  });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  page = await context.newPage();
  page.on("pageerror", error => evidence.pageErrors.push(error.message));
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== fixture.baseUrl) {
      evidence.externalRequests.push(url.href);
      await route.abort();
      return;
    }
    if (url.pathname !== "/api/v1/relogin") {
      await route.continue();
      return;
    }
    const body = request.postDataJSON() || {};
    evidence.starts.push({ action: body.action, email: body.email, authorization_mode: body.authorization_mode });
    await route.fulfill({ json: {
      status: "completed",
      authorization_mode: body.authorization_mode || "oauth",
      job_id: `fixture-${body.email}`,
      credential: {
        email: body.email,
        access_token: "fixture-at",
        refresh_token: "fixture-rt",
        id_token: "fixture-id",
      },
    } });
  });
  // scheduleParse 使用 220ms debounce；冻结后可以稳定复现“输入后立即点击”的真实时序。
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();

  await scenario("parsed A then immediate real click after switching to B submits B", async () => {
    await clearInput();
    const oldEmail = "relogin-input-old@example.test";
    const newEmail = "relogin-input-new@example.test";
    await parseCandidate(oldEmail);
    const startCount = evidence.starts.length;
    await page.locator("#relogin-input").fill(candidate(newEmail));
    // 不推进 220ms；locator.click() 走真实 mousedown/click 事件，不使用 dispatchEvent。
    await page.locator("#start-relogin").click();
    await expect(page.locator("#relogin-dialog")).toBeVisible();
    await page.locator("#confirm-relogin").click();
    await expect.poll(() => evidence.starts.length).toBe(startCount + 1);
    await waitForIdle();
    assert.equal(evidence.starts.at(-1).email, newEmail);
    assert.equal(await page.locator("#relogin-rows").innerText().then(text => text.includes(newEmail)), true);
  });

  for (const [label, value] of [["invalid", "{"], ["empty", ""]]) {
    await scenario(`immediate ${label} input never executes stale A`, async () => {
      await clearInput();
      const oldEmail = `relogin-stale-${label}@example.test`;
      await parseCandidate(oldEmail);
      const startCount = evidence.starts.length;
      await page.locator("#relogin-input").fill(value);
      // 直接真实点击，验证待解析的无效/空输入不会沿用旧候选。
      if (await page.locator("#start-relogin").isEnabled()) {
        await page.locator("#start-relogin").click();
        if (await page.locator("#relogin-dialog").isVisible()) {
          await page.locator("#confirm-relogin").click();
          await waitForIdle();
        }
      }
      assert.equal(evidence.starts.length, startCount);
      assert.equal(await page.locator("#relogin-rows tr").count(), 0);
    });
  }

  await scenario("pending input survives authorization mode switch", async () => {
    await clearInput();
    const oldEmail = "relogin-mode-old@example.test";
    const newEmail = "relogin-mode-new@example.test";
    await parseCandidate(oldEmail);
    await page.locator("#relogin-input").fill(candidate(newEmail));
    await page.locator('[data-authorization-mode="web"]').click();
    await expect(page.locator('[data-authorization-mode="web"]')).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#relogin-rows tr").filter({ hasText: newEmail })).toHaveCount(1);
    await expect(page.locator("#relogin-rows tr").filter({ hasText: oldEmail })).toHaveCount(0);
    assert.equal(JSON.parse(await page.locator("#relogin-input").inputValue()).email, newEmail);
  });

  await scenario("ordinary MFA input then run first real click opens confirmation", async () => {
    await clearInput();
    const email = "relogin-action-run@example.test";
    await parseCandidate(email);
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    await row.locator('[data-relogin-code-field="mfaCode"]').fill("123456");
    const startCount = evidence.starts.length;
    await row.locator('[data-relogin-action="run"]').click();
    await expect(page.locator("#relogin-dialog")).toBeVisible();
    await page.locator("#confirm-relogin").click();
    await expect.poll(() => evidence.starts.length).toBe(startCount + 1);
    await waitForIdle();
    assert.equal(evidence.starts.at(-1).email, email);
  });

  await scenario("ordinary MFA input then fill-mfa first real click updates code", async () => {
    await clearInput();
    const email = "relogin-action-fill@example.test";
    await parseCandidate(email);
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    const code = row.locator('[data-relogin-code-field="mfaCode"]');
    await code.fill("123456");
    await row.locator('[data-relogin-action="fill-mfa"]').click();
    const value = await row.locator('[data-relogin-code-field="mfaCode"]').inputValue();
    assert.match(value, /^\d{6}$/);
    assert.notEqual(value, "123456");
  });

  await scenario("ordinary MFA input then remove first real click removes row", async () => {
    await clearInput();
    const email = "relogin-action-remove@example.test";
    await parseCandidate(email);
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    await row.locator('[data-relogin-code-field="mfaCode"]').fill("123456");
    await row.locator('[data-relogin-action="remove"]').click();
    await expect(page.locator("#relogin-rows tr").filter({ hasText: email })).toHaveCount(0);
  });

  await scenario("password-only candidate enables start/run for manual 6-digit MFA and preserves caret", async () => {
    await clearInput();
    const email = "relogin-action-password-only@example.test";
    await parseCandidate(email, { totp: false });
    const row = page.locator("#relogin-rows tr").filter({ hasText: email });
    const code = row.locator('[data-relogin-code-field="mfaCode"]');
    await code.focus();
    await code.fill("123456");
    await expect(row.locator('[data-relogin-action="run"]')).toBeEnabled();
    await expect(page.locator("#start-relogin")).toBeEnabled();
    assert.equal(await code.evaluate(element => element.isConnected), true);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.reloginCodeField), "mfaCode");

    // 用真实键盘编辑而不是注入事件：重绘后光标仍应停在删除位置。
    await code.press("End");
    await code.press("ArrowLeft");
    await code.press("Backspace");
    assert.equal(await code.inputValue(), "12346");
    assert.equal(await code.evaluate(element => element.selectionStart), 4);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.reloginCodeField), "mfaCode");
    await expect(row.locator('[data-relogin-action="run"]')).toBeDisabled();
    await expect(page.locator("#start-relogin")).toBeDisabled();
    await code.press("5");
    await expect(code).toHaveValue("123456");
    await expect(row.locator('[data-relogin-action="run"]')).toBeEnabled();
    await expect(page.locator("#start-relogin")).toBeEnabled();

    // 同一个 6 位手工码在“开始重登”和行内“重登”上都应第一次真实点击生效。
    await page.locator("#start-relogin").click();
    await expect(page.locator("#relogin-dialog")).toBeVisible();
    await page.locator("#cancel-relogin").click();
    await expect(page.locator("#relogin-dialog")).toBeHidden();
    await row.locator('[data-relogin-action="run"]').click();
    await expect(page.locator("#relogin-dialog")).toBeVisible();
    await page.locator("#cancel-relogin").click();
  });

  assert.deepEqual(evidence.externalRequests, []);
  assert.deepEqual(evidence.pageErrors, []);
  const failures = evidence.scenarios.filter(item => item.status === "failed");
  evidence.status = failures.length ? "failed" : "passed";
  evidence.failures = failures;
  console.log(JSON.stringify(evidence, null, 2));
  assert.deepEqual(failures, []);
} catch (error) {
  evidence.status = "failed";
  evidence.error = { name: error.name, message: error.message, stack: error.stack };
  throw error;
} finally {
  const filename = path.resolve(import.meta.dirname, "../artifacts/relogin-input-actions-browser.json");
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify(evidence, null, 2));
  await browser?.close();
  await fixture.close();
}
