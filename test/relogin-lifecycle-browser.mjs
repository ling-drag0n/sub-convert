import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

// 所有登录响应都在本地浏览器 route 中提供；此文件不访问任何外部站点。
const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const externalRequests = [];
const starts = [];
const resumes = [];
const cancellations = [];
const plans = new Map();
let browser;
let page;
let pendingStart;
let evidence = { status: "started", scenarios: [] };

const emailDialog = () => page.locator("#relogin-email-code-dialog");
const phoneDialog = () => page.locator("#relogin-phone-dialog");
const rowFor = email => page.locator("#relogin-rows tr").filter({ hasText: email });

function candidate(email) {
  return {
    email,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  };
}

function challenge(id, type, expiresIn, extra = {}) {
  return {
    status: "challenge_required",
    authorization_mode: "oauth",
    job_id: `fixture-${id}`,
    challenge: {
      id,
      type,
      expires_in: expiresIn,
      attempts_left: 2,
      reason: "oauth_required",
      ...extra,
    },
  };
}

function completed(email, id) {
  return {
    status: "completed",
    authorization_mode: "oauth",
    job_id: `fixture-${id}`,
    credential: {
      email,
      access_token: `fixture-at-${id}`,
      refresh_token: `fixture-rt-${id}`,
      id_token: `fixture-id-${id}`,
    },
  };
}

function plan(email, initial, resume, options = {}) {
  plans.set(email, { initial, resume, ...options });
}

async function writeEvidence() {
  const filename = path.resolve(import.meta.dirname, "../artifacts/relogin-lifecycle-browser.json");
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify({
    ...evidence,
    externalRequests,
    starts: starts.map(({ action, email }) => ({ action, email })),
    resumes: resumes.map(({ action, email, challenge_id, challenge_type, email_code, phone_code }) => ({
      action, email, challenge_id, challenge_type, email_code, phone_code,
    })),
    cancellations,
  }, null, 2));
}

async function loadCandidates(entries, concurrency = 2) {
  await expect(page.locator("#stop-relogin")).toBeHidden();
  await page.locator("#clear-relogin").click();
  await expect(page.locator("#relogin-rows tr")).toHaveCount(0);
  await page.locator("#relogin-concurrency").fill(String(concurrency));
  await page.locator("#relogin-input").fill(JSON.stringify(entries));
  await expect(page.locator("#start-relogin")).toBeEnabled();
}

async function startBatch() {
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
}

async function waitBatchIdle() {
  await expect(page.locator("#stop-relogin")).toBeHidden({ timeout: 15_000 });
  await expect.poll(() => page.locator("#relogin-rows tr").count()).toBeGreaterThan(0);
}

async function assertExpired(email) {
  const row = rowFor(email);
  await expect(row.locator(".status-badge")).toHaveText("验证会话已失效");
  await expect(row.locator(".relogin-error-meta")).toContainText("challenge_expired");
  await expect(row.locator(".status-badge")).not.toHaveText("已取消");
}

try {
  assert.equal((await admin.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1_440, height: 900 },
    locale: "zh-CN",
  });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  page = await context.newPage();
  page.on("pageerror", error => {
    evidence.pageErrors ||= [];
    evidence.pageErrors.push(error.message);
  });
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
    if (body.action === "cancel") {
      cancellations.push(body.challenge_id || "");
      await route.fulfill({ json: { status: "cancelled" } }).catch(() => {});
      return;
    }
    const current = body.action === "start"
      ? plans.get(body.email)
      : [...plans.values()].find(item => item.initial.challenge.id === body.challenge_id);
    if (body.action === "start") {
      starts.push(body);
      if (!current) throw new Error(`未配置本地 fixture：${body.email}`);
      if (current.holdStart) {
        pendingStart = Promise.withResolvers();
        await pendingStart.promise;
      }
      if (current.afterOwner) {
        await expect(emailDialog().locator("#relogin-email-code-account")).toHaveText(current.afterOwner);
      }
      await route.fulfill({ json: current.initial }).catch(() => {});
      return;
    }
    assert.equal(body.action, "resume");
    resumes.push(body);
    if (!current) throw new Error(`未配置本地 fixture：${body.email}`);
    const response = typeof current.resume === "function"
      ? current.resume(body)
      : current.resume;
    await route.fulfill({ json: response }).catch(() => {});
  });
  // 先安装本地可控时钟，再加载生产 dist；所有倒计时都由 page.clock 驱动。
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();

  // 1. 邮箱挑战自然到期必须落到 challenge_expired，而不是 challenge_cancelled。
  {
    const email = "lifecycle-email-expiry@example.test";
    const id = "lifecycle-email-expiry";
    plan(email, challenge(id, "email_otp", 30), completed(email, id));
    await loadCandidates([candidate(email)]);
    await startBatch();
    await expect(emailDialog()).toBeVisible();
    await page.clock.fastForward(31_000);
    await assertExpired(email);
    await expect(emailDialog()).toBeHidden();
    evidence.scenarios.push("email natural timeout -> challenge_expired");
  }

  // 2. 手机挑战自然到期同样必须保留 challenge_expired 语义。
  {
    const email = "lifecycle-phone-expiry@example.test";
    const id = "lifecycle-phone-expiry";
    plan(email, challenge(id, "phone_number", 30, { channels: ["sms"] }), completed(email, id));
    await loadCandidates([candidate(email)]);
    await startBatch();
    await expect(phoneDialog()).toBeVisible();
    await page.clock.fastForward(31_000);
    await assertExpired(email);
    await expect(phoneDialog()).toBeHidden();
    evidence.scenarios.push("phone natural timeout -> challenge_expired");
  }

  // 3. 显式“取消登录”仍保留 cancelled 语义。
  {
    const email = "lifecycle-explicit-cancel@example.test";
    const id = "lifecycle-explicit-cancel";
    plan(email, challenge(id, "email_otp", 600), completed(email, id));
    await loadCandidates([candidate(email)]);
    await startBatch();
    await expect(emailDialog()).toBeVisible();
    await emailDialog().locator("#cancel-relogin-email-code").click();
    const row = rowFor(email);
    await expect(row.locator(".status-badge")).toHaveText("已取消");
    await expect.poll(() => cancellations.includes(id)).toBe(true);
    evidence.scenarios.push("explicit cancel -> cancelled");
  }

  // 4. 30 秒初始挑战返回 600 秒错误码重试后，旧 deadline 不得继续杀死新挑战。
  {
    const email = "lifecycle-email-renew@example.test";
    const id = "lifecycle-email-renew";
    plan(email, challenge(id, "email_otp", 30), body => {
      if (body.email_code === "111111") {
        return challenge(id, "email_otp", 600, {
          reason: "invalid_code",
          message: "验证码不正确，请输入新验证码",
        });
      }
      assert.equal(body.email_code, "222222");
      return completed(email, id);
    });
    await loadCandidates([candidate(email)]);
    await startBatch();
    await expect(emailDialog()).toBeVisible();
    await page.clock.fastForward(20_000);
    await emailDialog().locator("#relogin-email-code-input").fill("111111");
    await emailDialog().locator("#submit-relogin-email-code").click();
    await expect.poll(() => resumes.length).toBeGreaterThanOrEqual(1);
    await expect(emailDialog()).toBeVisible();
    await expect(page.locator("#relogin-email-code-expiry")).toContainText("600");
    await page.clock.fastForward(31_000);
    await expect(emailDialog()).toBeVisible();
    await expect(rowFor(email).locator(".status-badge")).not.toHaveText("验证会话已失效");
    await emailDialog().locator("#relogin-email-code-input").fill("222222");
    await emailDialog().locator("#submit-relogin-email-code").click();
    await expect(rowFor(email).locator(".status-badge")).toHaveText("已生成");
    evidence.scenarios.push("30s -> 600s invalid-code retry renews deadline");
  }

  // 邮箱验证通过后进入手机验证，新的有效期也独立计算。
  {
    const email = "lifecycle-email-to-phone@example.test";
    const id = "lifecycle-email-to-phone";
    plan(email, challenge(id, "email_otp", 30), body => {
      if (body.email_code) return challenge(id, "phone_otp", 600, { channel: "sms" });
      assert.equal(body.phone_code, "333333");
      return completed(email, id);
    });
    await loadCandidates([candidate(email)]);
    await startBatch();
    await expect(emailDialog()).toBeVisible();
    await page.clock.fastForward(20_000);
    await emailDialog().locator("#relogin-email-code-input").fill("222222");
    await emailDialog().locator("#submit-relogin-email-code").click();
    await expect(phoneDialog()).toBeVisible();
    await expect(page.locator("#relogin-phone-expiry")).toHaveText("600 秒");
    await page.clock.fastForward(31_000);
    await expect(phoneDialog()).toBeVisible();
    await phoneDialog().locator("#relogin-phone-code-input").fill("333333");
    await phoneDialog().locator("#submit-relogin-phone").click();
    await expect(rowFor(email).locator(".status-badge")).toHaveText("已生成");
    evidence.scenarios.push("email -> phone renews to 600s and survives the original deadline");
  }

  // 5. 批量停止覆盖：运行中、人工窗口、人工窗口队列、本批排队均立即 cancelled；
  //    弹窗输入和行内 challenge 输入必须被清理。
  {
    const running = "lifecycle-stop-running@example.test";
    const manual = "lifecycle-stop-manual@example.test";
    const waiting = "lifecycle-stop-waiting@example.test";
    const queued = "lifecycle-stop-queued@example.test";
    const runningId = "lifecycle-stop-running";
    const manualId = "lifecycle-stop-manual";
    const queuedId = "lifecycle-stop-queued";
    plan(running, challenge(runningId, "email_otp", 600), completed(running, runningId), { holdStart: true });
    plan(manual, challenge(manualId, "email_otp", 600), completed(manual, manualId));
    plan(waiting, challenge("lifecycle-stop-waiting", "email_otp", 600), completed(waiting, "lifecycle-stop-waiting"), { afterOwner: manual });
    plan(queued, challenge(queuedId, "email_otp", 600), completed(queued, queuedId));
    await loadCandidates([candidate(running), candidate(manual), candidate(waiting), candidate(queued)], 3);
    await startBatch();
    await expect.poll(() => starts.some(item => item.email === running)).toBe(true);
    await expect(emailDialog().locator("#relogin-email-code-account")).toHaveText(manual);
    await expect(rowFor(running).locator(".status-badge")).toHaveText("重登中");
    await expect(rowFor(manual).locator(".status-badge")).toHaveText("等待验证码");
    await expect(rowFor(waiting).locator(".status-badge")).toHaveText("等待验证窗口");
    await expect(rowFor(queued).locator(".status-badge")).toHaveText("等待本批名额");
    await emailDialog().locator("#relogin-email-code-input").fill("123456");
    await emailDialog().locator("#dismiss-relogin-email-code").click();
    await page.locator("#stop-relogin").click();
    for (const email of [running, manual, waiting, queued]) {
      await expect(rowFor(email).locator(".status-badge")).toHaveText("已取消");
    }
    await expect(emailDialog()).toBeHidden();
    await expect(page.locator("#relogin-email-code-input")).toHaveValue("");
    await expect(page.locator("[data-relogin-challenge-field]")).toHaveCount(0);
    pendingStart?.resolve();
    pendingStart = undefined;
    await waitBatchIdle();
    evidence.scenarios.push("batch stop cancels running/manual/queued and clears challenge inputs");
  }

  // 6. 前一个账号自然过期释放人工窗口后，期限更长的下一个账号必须继续。
  {
    const first = "lifecycle-queue-first@example.test";
    const second = "lifecycle-queue-second@example.test";
    const firstId = "lifecycle-queue-first";
    const secondId = "lifecycle-queue-second";
    plan(first, challenge(firstId, "email_otp", 30), completed(first, firstId));
    plan(second, challenge(secondId, "email_otp", 600), completed(second, secondId), { afterOwner: first });
    await loadCandidates([candidate(first), candidate(second)], 2);
    await startBatch();
    await expect(emailDialog().locator("#relogin-email-code-account")).toHaveText(first);
    await expect(rowFor(second).locator(".status-badge")).toHaveText("等待验证窗口");
    await page.clock.fastForward(31_000);
    await assertExpired(first);
    await expect(emailDialog().locator("#relogin-email-code-account")).toHaveText(second);
    await expect(emailDialog()).toBeVisible();
    const remaining = parseInt(await page.locator("#relogin-email-code-expiry").innerText(), 10);
    assert.ok(remaining >= 560 && remaining <= 570, `排队耗时应从原挑战扣除：${remaining}`);
    await emailDialog().locator("#cancel-relogin-email-code").click();
    await expect(rowFor(second).locator(".status-badge")).toHaveText("已取消");
    evidence.scenarios.push("expired first challenge releases queue for next account");
  }

  assert.deepEqual(evidence.pageErrors || [], []);
  assert.deepEqual(externalRequests, []);
  evidence.status = "passed";
  console.log(JSON.stringify({
    status: evidence.status,
    scenarios: evidence.scenarios,
    starts: starts.length,
    resumes: resumes.length,
    cancellations: cancellations.length,
    externalRequests: externalRequests.length,
  }));
} catch (error) {
  evidence.status = "failed";
  evidence.error = { name: error.name, message: error.message, stack: error.stack };
  throw error;
} finally {
  await writeEvidence();
  pendingStart?.resolve();
  await browser?.close();
  await fixture.close();
}
