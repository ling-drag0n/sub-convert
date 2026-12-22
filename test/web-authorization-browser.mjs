import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const STUDIO_WEB_EMAIL = "browser-web@example.test";
const STUDIO_OAUTH_EMAIL = "browser-oauth@example.test";
const ADVANCED_WEB_EMAIL = "advanced-web@example.test";
const ADVANCED_OAUTH_EMAIL = "advanced-oauth@example.test";

function webSession(email, suffix) {
  const accessToken = `fixture-web-at-${suffix}`;
  return {
    type: "chatgpt-web-session",
    version: 1,
    authorization_mode: "web",
    session: {
      user: { email },
      accessToken,
      unknown_field: { keep: true },
    },
    cookies: [{ name: "session-token.1", value: `fixture-cookie-${suffix}` }],
    credentials: { access_token: accessToken },
    workspaces: [{ id: `workspace-${suffix}`, name: "Fixture Web" }],
  };
}

function webPayload(email, suffix) {
  const session = webSession(email, suffix);
  return {
    status: "completed",
    job_id: `web-job-${suffix}`,
    authorization_mode: "web",
    credential: { access_token: session.credentials.access_token },
    web_session: session,
  };
}

function oauthPayload(email, suffix) {
  return {
    status: "completed",
    job_id: `oauth-job-${suffix}`,
    authorization_mode: "oauth",
    credential: {
      email,
      access_token: `fixture-oauth-at-${suffix}`,
      refresh_token: `fixture-oauth-rt-${suffix}`,
      id_token: `fixture-oauth-id-${suffix}`,
    },
  };
}

function job(id, email, mode, resultMode = mode) {
  const web = resultMode === "web";
  return {
    id,
    email,
    status: "completed",
    prompt: "授权已完成",
    createdAt: "2026-12-14T00:00:00.000Z",
    lastOperationAt: "2026-12-14T00:00:00.000Z",
    lastOperationType: "initial_authorization",
    authorizationMode: mode,
    resultAuthorizationMode: resultMode,
    resultSaved: true,
    canDownload: true,
    canRegenerate: !web,
    canRetry: false,
    canReauthorize: !web,
    canForceRelogin: true,
    canSetupTotp: false,
    canAddPassword: false,
    workspaces: [],
  };
}

async function downloadJson(page, button) {
  const wait = page.waitForEvent("download");
  await button.click();
  const download = await wait;
  const path = await download.path();
  assert.ok(path, `下载没有临时文件：${download.suggestedFilename()}`);
  return {
    filename: download.suggestedFilename(),
    data: JSON.parse(await fs.readFile(path, "utf8")),
  };
}

const fixture = await createAdminFixture({ authorizationProxy: true });
const client = fixture.client();
let browser;
let context;
let page;
const externalRequests = [];
const studioRequests = [];
const advancedRequests = [];
const advancedCreateRequests = [];
const advancedBatchRequests = [];
const advancedBulkRequests = [];
const advancedWeb = webSession(ADVANCED_WEB_EMAIL, "advanced");

try {
  assert.equal((await client.login()).status, 200);
  const settings = await client.request("/api/admin/settings", {
    integrations: {
      sub2api: {
        baseUrl: "https://sub2api-browser.fixture",
        adminApiKey: "fixture-sub2api-key",
        groupIds: [],
        proxyId: "",
        concurrency: 1,
        loadFactor: "",
        priority: "",
        modelWhitelist: "",
        codexFingerprintMode: "session",
        monitorEnabled: false,
      },
    },
  }, { method: "PATCH" });
  assert.equal(settings.status, 200, `Sub2API Fixture 初始化失败：${JSON.stringify(settings.data)}`);
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    acceptDownloads: true,
  });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, client, fixture.baseUrl);
  page = await context.newPage();
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.route("**/api/v1/relogin", async (route) => {
    const body = route.request().postDataJSON() || {};
    studioRequests.push(body);
    if (body.action !== "start") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "cancelled" }),
      });
      return;
    }
    const payload = body.email === STUDIO_WEB_EMAIL
      ? webPayload(STUDIO_WEB_EMAIL, "studio")
      : oauthPayload(STUDIO_OAUTH_EMAIL, "studio");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();

  const webMode = page.locator('#relogin-authorization-picker [data-authorization-mode="web"]');
  await webMode.click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: STUDIO_WEB_EMAIL,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  const studioWebRequest = studioRequests.find(
    (request) => request.action === "start" && request.email === STUDIO_WEB_EMAIL,
  );
  assert.equal(studioWebRequest.authorization_mode, "web");
  const studioWebDownload = await downloadJson(page, page.locator("#download-relogin-results"));
  assert.match(studioWebDownload.filename, /chatgpt-web-session\.relogin\.json$/);
  assert.deepEqual(studioWebDownload.data, webSession(STUDIO_WEB_EMAIL, "studio"));

  await page.locator("#clear-relogin").click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="oauth"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: STUDIO_OAUTH_EMAIL,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  const studioOauthRequest = studioRequests.find(
    (request) => request.action === "start" && request.email === STUDIO_OAUTH_EMAIL,
  );
  assert.equal(studioOauthRequest.authorization_mode, "oauth");
  const studioOauthDownload = await downloadJson(page, page.locator("#download-relogin-results"));
  assert.match(studioOauthDownload.filename, /codex\.relogin\.json$/);
  assert.equal(studioOauthDownload.data.refresh_token, "fixture-oauth-rt-studio");
  assert.equal(studioOauthDownload.data.id_token, "fixture-oauth-id-studio");

  await page.route("**/api/jobs?page=*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobs: [
          job("advanced-web-job", ADVANCED_WEB_EMAIL, "web"),
          job("advanced-oauth-job", ADVANCED_OAUTH_EMAIL, "oauth"),
        ],
        stats: { active: 0, queued: 0, completed: 2 },
        pagination: { page: 1, pageSize: 20, total: 2, totalPages: 1, totalAll: 2 },
      }),
    });
  });
  await page.route("**/api/jobs/advanced-web-job/download", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(advancedWeb),
    });
  });
  await page.route("**/api/jobs/advanced-oauth-job/relogin", async (route) => {
    advancedRequests.push(route.request().postDataJSON() || {});
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ job: job("advanced-oauth-job", ADVANCED_OAUTH_EMAIL, "web", "web") }),
    });
  });
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const body = route.request().postDataJSON() || {};
    advancedCreateRequests.push(body);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        job: job("advanced-created-web-job", body.email, "web", "web"),
        created: true,
        updated: false,
      }),
    });
  });
  await page.route("**/api/jobs/batch", async (route) => {
    advancedBatchRequests.push(route.request().postDataJSON() || {});
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        jobs: [job("advanced-batch-web-job", "advanced-batch@example.test", "web", "web")],
        created: 1,
        updated: 0,
      }),
    });
  });
  await page.route("**/api/jobs/relogin-batch", async (route) => {
    advancedBulkRequests.push(route.request().postDataJSON() || {});
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ started: 1, skipped: 0 }),
    });
  });

  await page.locator(".studio-advanced-launcher").click();
  const advanced = page.locator(".studio-advanced-dialog");
  await expect(advanced).toBeVisible();
  await expect(advanced.locator(".authorization-mode-picker")).toBeVisible();
  const configuration = advanced.locator("details.console-configuration");
  if (!(await configuration.evaluate((element) => element.open))) {
    await configuration.locator("summary").click();
  }
  const advancedWebMode = advanced.locator(".authorization-mode-option").filter({ hasText: "Web Session" });
  await advancedWebMode.click();
  await expect(advancedWebMode).toHaveAttribute("aria-checked", "true");
  const taskEmail = advanced.getByLabel("邮箱地址", { exact: true });
  await taskEmail.fill("advanced-created@example.test");
  await advanced.getByRole("button", { name: "添加任务", exact: true }).click();
  await expect.poll(() => advancedCreateRequests.length).toBe(1);
  assert.equal(advancedCreateRequests[0].authorizationMode, "web");

  await advanced.getByRole("button", { name: "批量添加", exact: true }).click();
  const batchDialog = advanced.getByRole("dialog", { name: "批量添加账号" });
  await batchDialog.locator("#batch-input").fill("advanced-batch@example.test");
  await batchDialog.getByRole("button", { name: /创建 1 条任务/ }).click();
  await expect.poll(() => advancedBatchRequests.length).toBe(1);
  assert.equal(advancedBatchRequests[0].authorizationMode, "web");

  const advancedWebRow = advanced.locator("tr.job-row").filter({ hasText: ADVANCED_WEB_EMAIL });
  const advancedOauthRow = advanced.locator("tr.job-row").filter({ hasText: ADVANCED_OAUTH_EMAIL });
  await expect(advancedWebRow).toHaveCount(1);
  await expect(advancedOauthRow).toHaveCount(1);
  await expect(advancedWebRow.getByRole("button", { name: "刷新授权", exact: true })).toHaveCount(0);
  await expect(advancedWebRow.getByRole("button", { name: "转格式", exact: true })).toHaveCount(0);
  await expect(advancedWebRow.getByRole("button", { name: "上传", exact: true })).toHaveCount(0);

  const advancedDownload = await downloadJson(page, advancedWebRow.getByRole("button", { name: "下载", exact: true }));
  assert.match(advancedDownload.filename, /chatgpt-web-session/);
  assert.deepEqual(advancedDownload.data, advancedWeb);

  await advancedOauthRow.getByRole("button", { name: "重新登录", exact: true }).click();
  await expect.poll(() => advancedRequests.length).toBe(1);
  assert.equal(advancedRequests[0].authorizationMode, "web");

  await advancedWebRow.locator('input[type="checkbox"]').check();
  await advanced.getByRole("button", { name: "批量重新登录并授权", exact: true }).click();
  await expect.poll(() => advancedBulkRequests.length).toBe(1);
  assert.equal(advancedBulkRequests[0].authorizationMode, "web");

  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({
    status: "passed",
    studioWebRequests: studioRequests.filter((request) => request.authorization_mode === "web").length,
    studioOauthRequests: studioRequests.filter((request) => request.authorization_mode === "oauth").length,
    advancedReloginRequests: advancedRequests.length,
    downloadedWebBundles: 2,
    externalRequests: externalRequests.length,
  }, null, 2));
} finally {
  await page?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await fixture.close();
}
