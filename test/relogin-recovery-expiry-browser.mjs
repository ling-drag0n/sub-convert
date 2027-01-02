import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const email = "recovery-expiry@example.test";
const evidence = { status: "started", externalRequests: [], pageErrors: [], starts: 0, probes: 0, localProbeStatuses: [] };
const probeEndpoint = "https://probe.fixture.invalid/check";
const fixture = await createPersonalIntegrationFixture({
  env: { STUDIO_PROBE_URL: probeEndpoint },
  fetchImpl: async url => {
    assert.equal(url, probeEndpoint, "测试只允许内存模拟的测活上游");
    evidence.probes++;
    return new Response(JSON.stringify({ error: {
      code: "auth_failed", message: "fixture expired credential", requires_relogin: true, provider_status: 401,
    } }), { status: 401, headers: { "content-type": "application/json" } });
  },
});
const client = fixture.client();
let browser;
try {
  assert.equal((await client.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, client, fixture.baseUrl);
  const page = await context.newPage();
  await page.clock.install();
  page.on("pageerror", error => evidence.pageErrors.push(error.message));
  page.on("response", response => {
    if (response.url() === `${fixture.baseUrl}/api/v1/relogin/probe`) evidence.localProbeStatuses.push(response.status());
  });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== fixture.baseUrl) {
      evidence.externalRequests.push(url.href);
      return route.abort();
    }
    if (url.pathname === "/api/v1/relogin") {
      assert.equal(route.request().postDataJSON().action, "start");
      evidence.starts++;
      return route.fulfill({ json: {
        status: "completed", authorization_mode: "oauth", job_id: "fixture-recovery-expiry",
        credential: { email, access_token: "fixture-at", refresh_token: "fixture-rt", id_token: "fixture-id" },
      } });
    }
    // 测活与 recovery 走真实本地服务，只有它请求的上游由 fixture.fetchImpl 提供响应。
    return route.continue();
  });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({ email, password: "FIXTURE_PASSWORD", totp_secret: "JBSWY3DPEHPK3PXP" }));
  await expect(page.locator("#start-relogin")).toBeEnabled();
  await page.locator("#start-relogin").click();
  await page.locator("#confirm-relogin").click();
  const row = page.locator("#relogin-rows tr").filter({ hasText: email });
  const recovery = page.locator("#probe-recovery-dialog");
  const probe = async () => {
    await row.locator('[data-relogin-action="probe"]').click();
    await expect(page.locator("#probe-confirmation-dialog")).toBeVisible();
    await page.locator("#confirm-probe").click();
    await expect(recovery).toBeVisible();
  };

  // 用户未取消：自然到期应显示过期原因，保留已生成凭据，不伪造取消终态。
  await expect(row.locator('[data-relogin-action="probe"]')).toBeEnabled();
  await probe();
  await page.clock.fastForward(181_000);
  await expect(recovery).toBeHidden();
  evidence.afterTimeout = await row.innerText();
  await expect(row.locator(".status-badge")).not.toHaveText("已取消");
  await expect(row.locator(".relogin-probe-diagnostics")).toContainText("challenge_expired");
  await expect(row.locator(".relogin-probe-result")).toContainText("验证会话已过期");
  await expect(row.locator('[data-relogin-action="download"]')).toBeEnabled();

  // 同一账号可重新测活；显式点击取消仍保持取消，不与过期混淆。
  await probe();
  await page.locator("#cancel-probe-recovery").click();
  await expect(recovery).toBeHidden();
  await expect(row.locator(".status-badge")).toHaveText("已取消");
  await expect(row).toContainText("已取消此账号测活");
  await page.clock.fastForward(181_000);
  await expect(row.locator(".status-badge")).toHaveText("已取消");
  assert.equal(evidence.starts, 1);
  assert.equal(evidence.probes, 2);
  assert.deepEqual(evidence.localProbeStatuses, [502, 502]);
  assert.deepEqual(evidence.externalRequests, []);
  assert.deepEqual(evidence.pageErrors, []);
  evidence.status = "passed";
  console.log(JSON.stringify({ status: evidence.status, naturalExpiry: "challenge_expired", explicitCancel: "cancelled", probes: evidence.probes, externalRequests: 0 }));
} catch (error) {
  evidence.status = "failed";
  evidence.error = error.message;
  throw error;
} finally {
  const filename = new URL("../artifacts/relogin-recovery-expiry-browser.json", import.meta.url);
  await fs.mkdir(new URL("../artifacts/", import.meta.url), { recursive: true });
  await fs.writeFile(filename, JSON.stringify(evidence, null, 2));
  await browser?.close();
  await fixture.close();
}
