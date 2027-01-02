import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const artifactRoot = path.join(projectRoot, "artifacts");
const screenshotPath = path.join(artifactRoot, "workspace-switch-1440.png");
await fs.mkdir(artifactRoot, { recursive: true });

const EMAIL = "workspace-fixture@example.test";
const SINGLE_EMAIL = "single-workspace-fixture@example.test";
const JOB_ID = "workspace-job-fixture-001";
const MALICIOUS_NAME = '<img src=x onerror="window.__workspaceXss=1"> 团队 B';
const WORKSPACES = [
  { id: "workspace-a", name: "团队 A", kind: "organization" },
  { id: "workspace-personal", name: "个人空间", kind: "personal" },
  { id: "workspace-b", name: MALICIOUS_NAME, kind: "organization" },
];

const credential = (accountId, suffix) => ({
  email: EMAIL,
  account_id: accountId,
  access_token: `workspace-access-${suffix}`,
  refresh_token: `workspace-refresh-${suffix}`,
  id_token: `workspace-id-${suffix}`,
  expires_at: "2099-01-01T00:00:00.000Z",
});

const initialPayload = {
  status: "completed",
  job_id: JOB_ID,
  workspace_id: "workspace-a",
  workspaces: WORKSPACES,
  credential: credential("workspace-a", "a"),
};

const singlePayload = {
  status: "completed",
  job_id: "single-workspace-job-fixture-001",
  workspace_id: "workspace-a",
  workspaces: [{ id: "workspace-a", name: "团队 A", kind: "organization" }],
  credential: {
    ...credential("workspace-a", "single"),
    email: SINGLE_EMAIL,
  },
};

function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
}

async function readDownloadJson(page) {
  const wait = page.waitForEvent("download");
  await page.locator("#download-relogin-results").click();
  const download = await wait;
  const filePath = await download.path();
  assert.ok(filePath, `下载没有临时文件：${download.suggestedFilename()}`);
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function setTheme(page, theme) {
  const html = page.locator("html");
  if (await html.getAttribute("data-theme") !== theme) {
    await page.locator("#toggle-theme").click();
  }
  await expect(html).toHaveAttribute("data-theme", theme);
}

function rowFor(page, email) {
  return page.locator("#relogin-rows tr").filter({ hasText: email });
}

const fixture = await createAdminFixture({ authorizationProxy: true });
const adminClient = fixture.client();
let browser;
let context;
let page;
let workspaceMode = "success";
let pendingWorkspace;
const requestBodies = [];
const browserErrors = [];
const externalRequests = [];

try {
  const login = await adminClient.login();
  assert.equal(login.status, 200, `管理员 Session 初始化失败：${JSON.stringify(login.data)}`);

  const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const launchOptions = { headless: true };
  if (process.platform === "win32") {
    try {
      await fs.access(edgePath);
      launchOptions.executablePath = edgePath;
    } catch {}
  }
  browser = await chromium.launch(launchOptions);
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
    acceptDownloads: true,
  });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, adminClient, fixture.baseUrl);
  page = await context.newPage();
  page.on("pageerror", error => browserErrors.push(`pageerror: ${error.message}`));
  page.on("console", message => {
    if (message.type() === "error") browserErrors.push(`console: ${message.text()}`);
  });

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
    requestBodies.push(body);
    if (body.action === "start") {
      const payload = body.email === SINGLE_EMAIL ? singlePayload : initialPayload;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(payload),
      });
      return;
    }
    if (body.action === "workspace") {
      if (workspaceMode === "cancel") {
        pendingWorkspace = { route, body, gate: deferred() };
        await pendingWorkspace.gate.promise;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ...initialPayload,
            workspace_id: body.workspace_id,
            credential: credential(body.workspace_id, "late"),
          }),
        }).catch(() => {});
        return;
      }
      if (workspaceMode === "failure") {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            status: "failed",
            code: "workspace_fixture_failed",
            error: "workspace fixture failed",
            message: "workspace fixture failed",
            retryable: true,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...initialPayload,
          workspace_id: body.workspace_id,
          credential: credential(body.workspace_id, "b"),
        }),
      });
      return;
    }
    if (body.action === "cancel") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "cancelled" }),
      });
      return;
    }
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ error: `unexpected action: ${body.action}` }),
    });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();

  const proxySection = page.locator("#relogin-proxy .authorization-proxy-section");
  const proxyDetails = proxySection.locator("details");
  if (await proxyDetails.count() && await proxyDetails.getAttribute("open") === null) {
    await proxyDetails.locator("summary").click();
  }
  await proxySection.locator("textarea").fill("http://proxy.workspace.fixture:8080");

  await page.locator("#relogin-input").fill(JSON.stringify({
    email: EMAIL,
    password: "FIXTURE_PASSWORD_SHOULD_NOT_BE_REUSED",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await expect(page.locator("#start-relogin")).toBeEnabled();
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();

  const firstStart = requestBodies.find(body => body.action === "start" && body.email === EMAIL);
  assert.ok(firstStart);
  assert.equal(firstStart.password, "FIXTURE_PASSWORD_SHOULD_NOT_BE_REUSED");
  const row = rowFor(page, EMAIL);
  await expect(row).toHaveCount(1);
  const workspaceSelect = row.locator("select[data-relogin-workspace]");
  await expect(workspaceSelect).toHaveCount(1);
  const candidateUid = await workspaceSelect.getAttribute("data-relogin-workspace");
  assert.ok(candidateUid, "workspace select 必须绑定候选账号 uid");
  const workspaceButton = row.locator(
    `button[data-relogin-action="workspace"][data-uid="${candidateUid}"]`,
  );
  await expect(workspaceButton).toHaveCount(1);
  await expect(workspaceButton).toHaveText("获取授权");

  const options = await workspaceSelect.locator("option").evaluateAll(nodes =>
    nodes.map(node => ({
      value: node.value,
      text: node.textContent.trim(),
      childElementCount: node.childElementCount,
    })),
  );
  assert.deepEqual(
    new Set(options.map(option => option.value)),
    new Set(["workspace-a", "workspace-personal", "workspace-b"]),
  );
  assert.equal(await workspaceSelect.inputValue(), "workspace-a", "首次 OAuth 应显示上游返回的实际选中空间");
  assert.equal(
    options.find(option => option.value === "workspace-b")?.text,
    MALICIOUS_NAME,
    "工作区名称必须按纯文本渲染",
  );
  assert.equal(
    options.find(option => option.value === "workspace-b")?.childElementCount,
    0,
    "恶意工作区名称不得创建 HTML 子节点",
  );
  assert.equal(await page.evaluate(() => window.__workspaceXss || false), false);

  const workspaceCallsBeforeCurrent = requestBodies.filter(body => body.action === "workspace").length;
  await workspaceSelect.selectOption("workspace-a");
  await page.waitForTimeout(120);
  assert.equal(
    requestBodies.filter(body => body.action === "workspace").length,
    workspaceCallsBeforeCurrent,
    "选择当前空间不得重复请求",
  );
  await workspaceSelect.selectOption("workspace-b");
  await expect(workspaceSelect).toBeFocused();
  await page.waitForTimeout(120);
  assert.equal(
    requestBodies.filter(body => body.action === "workspace").length,
    workspaceCallsBeforeCurrent,
    "只选择空间不得发起授权请求",
  );

  await workspaceButton.click();
  await expect.poll(
    () => requestBodies.filter(body => body.action === "workspace").length,
  ).toBe(1);
  const switchBody = requestBodies.find(body => body.action === "workspace");
  assert.equal(switchBody.job_id, JOB_ID);
  assert.equal(switchBody.workspace_id, "workspace-b");
  assert.equal("password" in switchBody, false, "切换空间不得再次传密码");
  assert.equal("mfa_secret" in switchBody, false, "切换空间不得再次传 MFA 密钥");
  assert.equal("mfa_code" in switchBody, false, "切换空间不得再次传 MFA 验证码");
  assert.equal(switchBody.proxy_url, "http://proxy.workspace.fixture:8080/");
  await expect.poll(() => workspaceSelect.inputValue()).toBe("workspace-b");
  await expect(page.locator("#relogin-rows tr")).toHaveCount(1);
  const switchedDownload = await readDownloadJson(page);
  assert.equal(switchedDownload.access_token, "workspace-access-b");
  assert.equal(switchedDownload.account_id, "workspace-b");
  await setTheme(page, "dark");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: screenshotPath, fullPage: true });

  workspaceMode = "failure";
  await workspaceSelect.selectOption("workspace-personal");
  await workspaceButton.click();
  await expect(row.locator(".status-badge")).toContainText(/切换失败|重登失败/);
  await expect(workspaceButton).toBeEnabled();
  const failedDownload = await readDownloadJson(page);
  assert.equal(failedDownload.access_token, "workspace-access-b", "失败不得覆盖旧凭据");
  assert.equal(await page.locator("#relogin-rows tr").count(), 1);

  workspaceMode = "cancel";
  await workspaceSelect.selectOption("workspace-personal");
  await workspaceButton.click();
  await expect.poll(
    () => requestBodies.filter(body => body.action === "workspace").length,
  ).toBe(3);
  await expect(workspaceSelect).toBeDisabled();
  await expect(workspaceButton).toBeDisabled();
  const cancelButton = row.locator('button[data-relogin-action="cancel"]');
  if (await cancelButton.count()) {
    await cancelButton.click();
  } else {
    await page.locator("#stop-relogin").click();
  }
  await expect(workspaceSelect).toBeEnabled();
  await expect(workspaceButton).toBeEnabled();
  pendingWorkspace?.gate.resolve();
  pendingWorkspace = undefined;
  await page.waitForTimeout(200);
  const cancelledDownload = await readDownloadJson(page);
  assert.equal(cancelledDownload.access_token, "workspace-access-b", "取消及晚响应不得覆盖旧凭据");
  assert.equal(await page.locator("#relogin-rows tr").count(), 1);

  await page.locator("#clear-relogin").click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: SINGLE_EMAIL,
    password: "SINGLE_FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await expect.poll(() => page.locator("#relogin-rows tr").count()).toBe(1);
  await expect(page.locator("#start-relogin")).toBeEnabled();
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled();
  const singleRow = rowFor(page, SINGLE_EMAIL);
  await expect(singleRow).toHaveCount(1);
  await expect(singleRow.locator("select[data-relogin-workspace]")).toHaveCount(0);
  await expect(singleRow.locator('button[data-relogin-action="workspace"]')).toHaveCount(0);

  for (const theme of ["light", "dark"]) {
    await setTheme(page, theme);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true,
      `${theme} 主题出现横向溢出`,
    );
  }
  for (const width of [1440, 768, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true,
      `${width}px 出现横向溢出`,
    );
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  const unexpectedBrowserErrors = browserErrors.filter(
    error => !error.includes("status of 503 (Service Unavailable)"),
  );
  assert.deepEqual(unexpectedBrowserErrors, [], `浏览器存在 JavaScript 错误：${unexpectedBrowserErrors.join("\n")}`);
  assert.deepEqual(externalRequests, [], `浏览器访问了非本地地址：${externalRequests.join("\n")}`);
  console.log(JSON.stringify({
    status: "passed",
    reloginRequests: requestBodies.length,
    workspaceRequests: requestBodies.filter(body => body.action === "workspace").length,
    screenshot: screenshotPath,
    viewports: [1440, 768, 320],
  }, null, 2));
} finally {
  if (pendingWorkspace) pendingWorkspace.gate.resolve();
  await page?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await fixture.close();
}
