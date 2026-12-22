import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const ADVANCED_WEB_1 = "copy-web-1@example.test";
const ADVANCED_WEB_2 = "copy-web-2@example.test";
const ADVANCED_OAUTH = "copy-oauth@example.test";
const ADVANCED_PENDING = "copy-pending@example.test";
const STUDIO_WEB = "copy-studio-web@example.test";

function webSession(email, suffix) {
  const accessToken = `fixture-copy-at-${suffix}`;
  return {
    type: "chatgpt-web-session",
    version: 1,
    authorization_mode: "web",
    session: {
      user: { email },
      accessToken,
      unknown_field: { preserved: true },
    },
    cookies: [{ name: "session-token.1", value: `fixture-copy-cookie-${suffix}` }],
    credentials: { access_token: accessToken },
    workspaces: [],
  };
}

function oauthResult(email, suffix) {
  return {
    type: "sub2api-data",
    accounts: [{
      credentials: {
        email,
        access_token: `fixture-copy-oauth-at-${suffix}`,
        refresh_token: `fixture-copy-oauth-rt-${suffix}`,
        id_token: `fixture-copy-oauth-id-${suffix}`,
      },
    }],
  };
}

function completedJob(id, email, mode) {
  const web = mode === "web";
  return {
    id,
    email,
    status: "completed",
    prompt: "授权已完成",
    createdAt: "2026-12-14T00:00:00.000Z",
    lastOperationAt: "2026-12-14T00:00:00.000Z",
    lastOperationType: "initial_authorization",
    authorizationMode: mode,
    resultAuthorizationMode: mode,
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

function pendingJob(id, email) {
  return {
    ...completedJob(id, email, "web"),
    status: "working",
    prompt: "等待授权",
    resultSaved: false,
    canDownload: false,
    resultAuthorizationMode: undefined,
    canForceRelogin: false,
  };
}

function rowByEmail(root, email) {
  return root.locator("tr.job-row").filter({ hasText: email });
}

async function installClipboardCapture(page) {
  await page.evaluate(() => {
    const state = { value: "", writes: [] };
    Object.defineProperty(window, "__copyFixture", {
      configurable: true,
      value: state,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value) => {
          state.value = String(value);
          state.writes.push(state.value);
        },
        readText: async () => state.value,
      },
    });
  });
}

async function readCapturedClipboard(page) {
  return page.evaluate(() => window.__copyFixture?.value || "");
}

async function waitClipboard(page, expected) {
  await expect.poll(() => readCapturedClipboard(page)).toBe(expected);
  return expected;
}

async function openAdvanced(page) {
  await page.locator('[data-view="relogin"]').click();
  await page.locator(".studio-advanced-launcher").click();
  const advanced = page.locator(".studio-advanced-dialog");
  await expect(advanced).toBeVisible();
  await expect(advanced.getByRole("button", { name: "复制 Session", exact: true })).toBeVisible();
  await expect(advanced.getByRole("button", { name: "复制 AT", exact: true })).toBeVisible();
  return advanced;
}

async function selectRow(root, email, checked = true) {
  const row = rowByEmail(root, email);
  await expect(row).toHaveCount(1);
  const checkbox = row.locator('input[type="checkbox"]').first();
  if (checked) await checkbox.check();
  else await checkbox.uncheck();
  return row;
}

const fixture = await createAdminFixture({ authorizationProxy: true });
const client = fixture.client();
let browser;
let context;
let page;
const externalRequests = [];
let downloadMode = "success";

const web1 = webSession(ADVANCED_WEB_1, "one");
const web2 = webSession(ADVANCED_WEB_2, "two");
const oauth = oauthResult(ADVANCED_OAUTH, "one");
const downloadData = new Map([
  ["copy-web-1", web1],
  ["copy-web-2", web2],
  ["copy-oauth", oauth],
]);

try {
  assert.equal((await client.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  context.setDefaultTimeout(10_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await installSessionCookie(context, client, fixture.baseUrl);
  page = await context.newPage();
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
      externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.route("**/api/jobs?page=*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        jobs: [
          completedJob("copy-web-1", ADVANCED_WEB_1, "web"),
          completedJob("copy-web-2", ADVANCED_WEB_2, "web"),
          completedJob("copy-oauth", ADVANCED_OAUTH, "oauth"),
          pendingJob("copy-pending", ADVANCED_PENDING),
        ],
        stats: { active: 1, queued: 0, completed: 3 },
        pagination: { page: 1, pageSize: 20, total: 4, totalPages: 1, totalAll: 4 },
      }),
    });
  });
  await page.route("**/api/jobs/*/download", async (route) => {
    if (downloadMode === "failure") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "fixture download failed PRIVATE_TOKEN_SHOULD_NOT_APPEAR" }),
      });
      return;
    }
    const id = route.request().url().match(/\/api\/jobs\/([^/]+)\/download$/)?.[1];
    const data = downloadData.get(id);
    if (!data) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "fixture result not found" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await installClipboardCapture(page);
  const advanced = await openAdvanced(page);
  const copySession = advanced.getByRole("button", { name: "复制 Session", exact: true });
  const copyAt = advanced.getByRole("button", { name: "复制 AT", exact: true });

  await expect(copySession).toBeDisabled();
  await expect(copyAt).toBeDisabled();

  await selectRow(advanced, ADVANCED_PENDING);
  await expect(copySession).toBeDisabled();
  await expect(copyAt).toBeDisabled();
  await selectRow(advanced, ADVANCED_PENDING, false);

  // 反向勾选，验证多选输出按勾选顺序排列，而不是按表格顺序重排。
  await selectRow(advanced, ADVANCED_WEB_2);
  await selectRow(advanced, ADVANCED_WEB_1);
  await expect(copySession).toBeEnabled();
  await expect(copyAt).toBeEnabled();

  await copySession.click();
  const sessionText = [
    JSON.stringify(web2.session),
    JSON.stringify(web1.session),
  ].join("\n");
  await waitClipboard(page, sessionText);
  const sessionLines = (await readCapturedClipboard(page)).split(/\r?\n/).filter(Boolean);
  assert.equal(sessionLines.length, 2);
  assert.deepEqual(sessionLines.map((line) => JSON.parse(line)), [
    web2.session,
    web1.session,
  ]);

  await copyAt.click();
  await waitClipboard(page, `${web2.credentials.access_token}\n${web1.credentials.access_token}`);
  assert.equal(
    await readCapturedClipboard(page),
    `${web2.credentials.access_token}\n${web1.credentials.access_token}`,
  );

  await advanced.getByRole("button", { name: "清除选择", exact: true }).click();
  await selectRow(advanced, ADVANCED_WEB_1);
  await selectRow(advanced, ADVANCED_OAUTH);
  await expect(copySession).toBeDisabled();
  await expect(copyAt).toBeEnabled();
  await copyAt.click();
  await waitClipboard(page, `${web1.credentials.access_token}\n${oauth.accounts[0].credentials.access_token}`);
  assert.equal(
    await readCapturedClipboard(page),
    `${web1.credentials.access_token}\n${oauth.accounts[0].credentials.access_token}`,
  );

  // 下载接口失败时不得覆盖剪贴板，也不得把响应正文或令牌写入界面。
  await page.evaluate(() => {
    window.__copyFixture.value = "clipboard-before-failure";
    window.__copyFixture.writes = [];
  });
  downloadMode = "failure";
  await copyAt.click();
  await expect(advanced.getByRole("alert")).toContainText("HTTP 500");
  assert.equal(await readCapturedClipboard(page), "clipboard-before-failure");
  assert.doesNotMatch(await advanced.textContent(), /PRIVATE_TOKEN_SHOULD_NOT_APPEAR|fixture-copy-at/);
  downloadMode = "success";

  // 原生 dialog 打开时，Clipboard API 失败应回退到 execCommand，并清理临时 textarea。
  await advanced.getByRole("button", { name: "清除选择", exact: true }).click();
  await selectRow(advanced, ADVANCED_WEB_1);
  await page.evaluate(() => {
    const state = window.__copyFixture;
    state.value = "";
    state.writes = [];
    state.fallback = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("fixture clipboard permission denied");
        },
      },
    });
    document.execCommand = (command) => {
      if (command !== "copy") return false;
      const textarea = [...document.querySelectorAll("textarea")]
        .find((node) => node.value === "fixture-copy-at-one");
      state.fallback = textarea
        ? {
            value: textarea.value,
            inOpenDialog: Boolean(textarea.closest("dialog[open]")),
            focused: document.activeElement === textarea,
            selected: textarea.selectionStart === 0
              && textarea.selectionEnd === textarea.value.length,
          }
        : null;
      return true;
    };
  });
  await copyAt.click();
  await expect.poll(() => page.evaluate(() => window.__copyFixture.fallback))
    .toMatchObject({
      value: web1.credentials.access_token,
      inOpenDialog: true,
      focused: true,
      selected: true,
    });
  assert.equal(
    await page.evaluate(() => [...document.querySelectorAll("textarea")]
      .some((node) => node.value === "fixture-copy-at-one")),
    false,
  );
  assert.doesNotMatch(await advanced.textContent(), /fixture-copy-at-one/);

  // Studio 重登结果也支持按账号勾选后复制原始 Session / 纯 AT。
  await page.route("**/api/v1/relogin", async (route) => {
    const body = route.request().postDataJSON() || {};
    if (body.action !== "start") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "cancelled" }),
      });
      return;
    }
    const session = webSession(STUDIO_WEB, "studio");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "completed",
        job_id: "copy-studio-job",
        authorization_mode: "web",
        credential: { access_token: session.credentials.access_token },
        web_session: session,
      }),
    });
  });
  await advanced.locator("button[aria-label='关闭高级授权与集成']").click();
  await page.locator('[data-view="relogin"]').click();
  await page.locator('#relogin-authorization-picker [data-authorization-mode="web"]').click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: STUDIO_WEB,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator('[data-relogin-select]')).toHaveCount(1);
  await expect(page.locator("#copy-relogin-session")).toBeDisabled();
  await expect(page.locator("#copy-relogin-at")).toBeDisabled();
  await page.locator('[data-relogin-select]').check();
  await expect(page.locator("#copy-relogin-session")).toBeEnabled();
  await expect(page.locator("#copy-relogin-at")).toBeEnabled();

  await page.evaluate(() => {
    const state = window.__copyFixture;
    state.value = "";
    state.writes = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value) => {
          state.value = String(value);
          state.writes.push(state.value);
        },
      },
    });
  });
  await page.locator("#copy-relogin-session").click();
  await waitClipboard(page, JSON.stringify(webSession(STUDIO_WEB, "studio").session));
  assert.deepEqual(JSON.parse(await readCapturedClipboard(page)), webSession(STUDIO_WEB, "studio").session);
  await page.locator("#copy-relogin-at").click();
  await waitClipboard(page, webSession(STUDIO_WEB, "studio").credentials.access_token);
  assert.equal(
    await readCapturedClipboard(page),
    webSession(STUDIO_WEB, "studio").credentials.access_token,
  );

  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({
    status: "passed",
    advanced: {
      reversedSelection: true,
      sessionLines: 2,
      mixedAt: true,
      clipboardFallback: true,
    },
    studio: { session: true, at: true },
    externalRequests: externalRequests.length,
  }, null, 2));
} finally {
  await page?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await fixture.close();
}
