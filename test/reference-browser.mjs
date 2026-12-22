import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import {
  createDatabaseFixture,
  installSessionCookie,
  seedAuthorizationProxy,
  seedPublicAccess,
  writeMasterKeyFile,
} from "./helpers/database-fixture.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const screenshots = path.join(root, "docs", "screenshots");
const evidencePath = path.join(screenshots, "reference-evidence.json");
const failurePath = path.join(screenshots, "reference-browser-failure.json");
const serverLogPath = path.join(screenshots, "reference-browser-server.log");
await fs.mkdir(screenshots, { recursive: true });

function redact(value) {
  return String(value ?? "")
    .replace(/\beyJ[A-Za-z0-9_-]{20,}\b/g, "[redacted-jwt]")
    .replace(/\b(?:access|refresh|session|id)_?[A-Za-z0-9_-]{16,}\b/g, "[redacted-token]")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]");
}

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

function contentType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  return "application/javascript; charset=utf-8";
}

async function startReferenceServer() {
  const htmlPath = path.join(root, "test", "fixtures", "session-studio", "index.html");
  const assetRoot = path.join(root, "test", "fixtures", "session-studio", "assets");
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url || "/", "http://reference.local").pathname);
      if (pathname === "/privacy-reset" || pathname === "/favicon.ico") {
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (pathname === "/api/v1/studio/capabilities") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({
          refresh: { providers: ["openai", "anthropic"], openaiConfigured: false, anthropicConfigured: false },
          mfa: { local: true, upstreamConfigured: false },
          probe: { configured: false, recoveryConfigured: false },
        }));
        return;
      }
      if (pathname.includes("vce701823e78c4301a35b7e07294d87301792088814092")) {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end("/* local visual fixture: beacon disabled */");
        return;
      }
      let filePath;
      if (pathname === "/" || pathname === "/index.html" || pathname === "/Session%20Studio.html") {
        filePath = htmlPath;
      } else if (pathname.startsWith("/assets/")) {
        filePath = path.join(assetRoot, pathname.slice("/assets/".length));
      } else {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const resolved = path.resolve(filePath);
      const allowedRoot = path.resolve(assetRoot);
      if (resolved !== path.resolve(htmlPath) && !resolved.startsWith(`${allowedRoot}${path.sep}`)) {
        res.writeHead(400);
        res.end("Invalid path");
        return;
      }
      let body = await fs.readFile(resolved);
      if (resolved === path.resolve(htmlPath)) {
        body = Buffer.from(
          body.toString("utf8").replace(
            /<script[^>]+vce701823e78c4301a35b7e07294d87301792088814092[^>]*><\/script>/iu,
            "",
          ),
          "utf8",
        );
      }
      res.writeHead(200, { "Content-Type": contentType(resolved), "Cache-Control": "no-store" });
      res.end(body);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(redact(error.message || "reference server error"));
    }
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function addAssertion(state, count = 1) {
  state.assertions += count;
}

async function waitForServer(base) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/bootstrap`, { cache: "no-store" })).ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error("本地控制台服务未在 12 秒内启动");
}

async function safeScreenshot(page, filePath) {
  try {
    await page.screenshot({ path: filePath, fullPage: true });
  } catch {}
}

async function pageView(page, view) {
  const button = page.locator(`[data-view="${view}"]`);
  await expect(button).toBeVisible();
  await button.click();
  await expect(page.locator(`[data-view-panel="${view}"]`)).toBeVisible();
}

async function readDownload(download) {
  const filePath = await download.path();
  assert.ok(filePath, `下载没有临时文件：${download.suggestedFilename()}`);
  return fs.readFile(filePath);
}

async function waitForOutput(page, selector, predicate = (value) => Boolean(value)) {
  await expect.poll(async () => {
    const value = await page.locator(selector).inputValue().catch(() => "");
    return predicate(value) ? value : "";
  }, { timeout: 5000 }).not.toBe("");
  return page.locator(selector).inputValue();
}

async function captureVisual(page, view, prefix) {
  const scope = `[data-view-panel="${view}"]`;
  const selectors = {
    header: ".app-header",
    sidebar: ".side-nav",
    workspace: ".workspace",
    workGrid: `${scope} :is(.work-grid, .split-grid, .token-export-grid, .relogin-grid, .twofa-grid)`,
    toolPane: `${scope} .tool-pane`,
    resultPane: `${scope} .tool-pane:nth-child(2)`,
    mfaDirectory: `${scope} .mfa-directory-grid`,
  };
  const result = await page.evaluate((selectorMap) => {
    const capture = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        selector,
        boundingBox: {
          x: Number(rect.x.toFixed(2)),
          y: Number(rect.y.toFixed(2)),
          width: Number(rect.width.toFixed(2)),
          height: Number(rect.height.toFixed(2)),
        },
        backgroundColor: style.backgroundColor,
        color: style.color,
        borderColor: style.borderColor,
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
      };
    };
    return Object.fromEntries(Object.entries(selectorMap).map(([key, selector]) => [
      key,
      capture(selector),
    ]));
  }, selectors);
  await safeScreenshot(page, path.join(screenshots, `${prefix}-${view}.png`));
  return { viewport: await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), view, result };
}

function visualGeometry(result) {
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) => [
      key,
      value
        ? {
            selector: value.selector,
            boundingBox: value.boundingBox,
          }
        : null,
    ]),
  );
}

const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-reference-browser-"));
const appPort = await freePort();
const base = `http://127.0.0.1:${appPort}`;
const databaseFixture = await createDatabaseFixture(null, { startDatabase: false });
await seedPublicAccess(databaseFixture.pool);
await seedAuthorizationProxy(databaseFixture.pool, databaseFixture.masterKey);
await databaseFixture.releaseSetup();
const masterKeyFile = await writeMasterKeyFile(dataRoot, databaseFixture.masterKey);
const guestClient = createSessionClient(() => base);
const referenceServer = await startReferenceServer();
const child = spawn(process.execPath, [
  path.join(root, "test", "console-test-entry.mjs"),
  "--port",
  String(appPort),
], {
  cwd: root,
  env: {
    ...process.env,
    ...databaseFixture.env,
    SUB_CONVERT_MASTER_KEY_FILE: masterKeyFile,
    ONBOARDING_OUTPUT_ROOT: dataRoot,
    ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "test", "mock-protocol-login.mjs"),
    TOSUB2_TLS_PROFILE: "chrome142",
  },
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  windowsHide: true,
});
let serverLogs = "";
child.stdout.on("data", (chunk) => { serverLogs += String(chunk); });
child.stderr.on("data", (chunk) => { serverLogs += String(chunk); });
const exited = new Promise((resolve) => child.once("exit", resolve));
let browser;
let context;
let page;
let referencePage;
const state = {
  assertions: 0,
  browserErrors: [],
  externalRequests: [],
  visualEvidence: [],
};
const appRequests = new Set();

const sessionClipboardFixture = JSON.stringify({
  user: { id: "clipboard-user-001", email: "clipboard@example.test" },
  account: { id: "clipboard-account-001", planType: "plus" },
  expires: "2099-01-01T00:00:00.000Z",
  accessToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJjbGlwYm9hcmQifQ.example",
  sessionToken: "clipboard-session-token",
});
const twoAccountFixture = JSON.stringify([
  {
    email: "demo.one@example.test",
    access_token: "access_demo_01",
    refresh_token: "refresh_demo_01",
    id_token: "fixture.one",
    expires_at: "2099-01-01T00:00:00.000Z",
  },
  {
    email: "demo.two@example.test",
    access_token: "access_demo_02",
    refresh_token: "refresh_demo_02",
    id_token: "fixture.two",
    expires_at: "2099-01-01T00:00:00.000Z",
  },
]);

try {
  await waitForServer(base);
  const guest = await guestClient.guest();
  assert.equal(guest.status, 201);
  assert.equal(guest.data?.identity?.kind, "guest");
  assert.ok(guestClient.cookie);
  assert.ok(guestClient.csrf);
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
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await installSessionCookie(context, guestClient, base);
  const blockExternal = async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.protocol === "http:" || requestUrl.protocol === "https:") {
      if (requestUrl.origin !== base && requestUrl.origin !== referenceServer.base) {
        state.externalRequests.push(requestUrl.href);
        await route.abort();
        return;
      }
    }
    await route.continue();
  };
  page = await context.newPage();
  referencePage = await context.newPage();
  await page.route("**/*", blockExternal);
  await referencePage.route("**/*", blockExternal);
  page.on("pageerror", (error) => state.browserErrors.push(`app pageerror: ${error.message}`));
  page.on("request", (request) => appRequests.add(new URL(request.url()).pathname));
  page.on("console", (message) => {
    if (message.type() === "error") state.browserErrors.push(`app console: ${message.text()}`);
  });
  referencePage.on("pageerror", (error) => state.browserErrors.push(`reference pageerror: ${error.message}`));
  referencePage.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
      state.browserErrors.push(`reference console: ${message.text()}`);
    }
  });

  await page.goto(base, { waitUntil: "networkidle" });
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  await expect(page.locator(".privacy-state")).toContainText("转换本地处理");
  addAssertion(state, 2);
  assert.ok(appRequests.has("/api/v1/studio/capabilities"), "页面没有读取服务端能力");
  assert.equal(appRequests.has("/src/advanced-console.jsx"), false, "高级 React 面板进入了首屏");
  assert.equal(appRequests.has("/src/AuthorizationConsole.jsx"), false, "授权控制台进入了首屏");
  addAssertion(state, 3);

  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const userContrastSelectors = [".brand-copy small", ".privacy-state", ".access-admin-link", ".nav-button", ".eyebrow", ".pane-kicker", ".text-button", ".control-label", ".json-input"];
  await assertReadableText(page, userContrastSelectors);
  await page.screenshot({ path: path.join(screenshots, "user-theme-light.png"), fullPage: true });
  await expect(page.locator("#toggle-theme")).toBeVisible();
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    null,
    "新会话不应带入旧主题偏好",
  );
  await page.locator("#toggle-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await assertReadableText(page, userContrastSelectors);
  await page.screenshot({ path: path.join(screenshots, "user-theme-dark.png"), fullPage: true });
  await expect(page.locator("meta[name='theme-color']")).toHaveAttribute("content", "#141413");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    "dark",
  );
  const darkThemeStyles = await page.evaluate(() => {
    const read = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    };
    return {
      body: read("body"),
      header: read(".app-header"),
      pane: read(".tool-pane"),
    };
  });
  assert.ok(darkThemeStyles.body?.background);
  assert.notEqual(darkThemeStyles.pane?.background, "rgb(255, 255, 255)");

  await pageView(page, "relogin");
  await page.locator(".studio-advanced-launcher").click();
  await expect(page.locator(".studio-advanced-dialog")).toBeVisible();
  await expect(page.locator(".studio-advanced-dialog .authorization-console")).toBeVisible();
  const darkAdvancedStyles = await page.evaluate(() => {
    const read = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, color: style.color };
    };
    return {
      dialog: read(".studio-advanced-dialog"),
      console: read(".studio-advanced-dialog .authorization-console"),
      topbar: read(".studio-advanced-dialog .authorization-console .topbar"),
    };
  });
  assert.notEqual(darkAdvancedStyles.dialog?.background, "rgb(255, 255, 255)");
  assert.notEqual(darkAdvancedStyles.console?.background, "rgb(255, 255, 255)");
  assert.notEqual(darkAdvancedStyles.console?.color, "rgb(32, 53, 44)");
  await page.keyboard.press("Escape");
  await expect(page.locator(".studio-advanced-dialog")).toBeHidden();
  await page.locator("#toggle-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("meta[name='theme-color']")).toHaveAttribute("content", "#faf9f5");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("sub-convert-theme")),
    "light",
  );
  await pageView(page, "convert");
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  addAssertion(state, 15);

  const formats = await page.locator("[data-format]").evaluateAll((buttons) => [
    ...new Set(buttons.map((button) => button.dataset.format).filter(Boolean)),
  ]);
  assert.equal(formats.length, 12, "输出格式数量与参考页面不一致");
  assert.deepEqual(formats, [
    "sub2api",
    "claude-code",
    "claude-session",
    "anthropic-api",
    "cpa",
    "cockpit",
    "9router",
    "codex",
    "axonhub",
    "codexmanager",
    "session",
    "portable",
  ]);
  addAssertion(state, 1);

  await page.locator("#source-input").fill(JSON.stringify({
    provider: "anthropic",
    type: "oauth",
    email: "claude@example.test",
    access_token: "sk-ant-oat-fixture",
    refresh_token: "fixture-claude-refresh",
  }));
  await expect(page.locator("#account-rows")).toContainText("claude@example.test");
  await expect(page.locator("#refresh-selected")).toBeDisabled();
  addAssertion(state, 2);

  await page.getByRole("button", { name: "载入示例", exact: true }).click();
  await expect(page.locator("#account-rows tr")).toHaveCount(1);
  await expect(page.locator("#account-rows")).toContainText("demo@example.com");
  await page.locator("#source-input").fill(twoAccountFixture);
  await expect(page.locator("#account-rows tr")).toHaveCount(2);
  await expect(page.locator("#account-rows")).toContainText("demo.one@example.test");
  await expect(page.locator("#account-rows")).toContainText("demo.two@example.test");
  addAssertion(state, 4);

  await page.evaluate(async (text) => navigator.clipboard.writeText(text), sessionClipboardFixture);
  await page.getByRole("button", { name: "读取剪贴板", exact: true }).click();
  await expect(page.locator("#account-rows")).toContainText("clipboard@example.test");
  addAssertion(state, 2);

  await page.locator("#source-input").fill("{invalid json");
  await expect(page.locator("#input-status")).toContainText("解析失败", { timeout: 5000 });
  addAssertion(state, 1);
  await page.locator("#source-input").fill(twoAccountFixture);
  await expect(page.locator("#account-rows tr")).toHaveCount(2);

  await page.locator("#account-search").fill("demo.one");
  await expect(page.locator("#account-rows")).toContainText("demo.one@example.test");
  await expect(page.locator("#account-rows")).not.toContainText("demo.two@example.test");
  await page.locator("#status-filter").selectOption("unknown");
  await expect(page.locator("#status-filter")).toHaveValue("unknown");
  await page.locator("#status-filter").selectOption("all");
  await page.locator("#account-search").fill("");
  addAssertion(state, 3);

  await page.locator("#select-visible").uncheck();
  await page.locator("#account-search").fill("demo.one");
  await page.locator("#select-visible").check();
  await expect(page.locator("#selection-summary")).toHaveText("已选 1 个");
  await page.locator("#account-search").fill("");
  await page.locator("#select-visible").check();
  await expect(page.locator("#selection-summary")).toHaveText("已选 2 个");
  addAssertion(state, 2);

  await page.locator('[data-result-tab="json"]').click();
  const maskedJson = await page.locator("#json-preview").textContent();
  assert.ok(maskedJson && !maskedJson.includes("access_demo_01"), "JSON 预览未脱敏");
  await page.getByRole("button", { name: "显示完整值", exact: true }).click();
  await expect(page.locator("#json-preview")).toContainText("access_demo_01");
  await page.getByRole("button", { name: "隐藏敏感值", exact: true }).click();
  addAssertion(state, 3);

  const combinedWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "合并下载", exact: true }).click();
  const combined = JSON.parse((await readDownload(await combinedWait)).toString("utf8"));
  assert.equal(combined.accounts.length, 2);
  const zipWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "选中 ZIP", exact: true }).click();
  const zipBytes = await readDownload(await zipWait);
  assert.equal(zipBytes.readUInt32LE(0), 0x04034b50);
  addAssertion(state, 3);

  await page.locator('[data-result-tab="accounts"]').click();
  await page.locator("#source-input").fill(JSON.stringify([
    { email: "openai.mixed@example.test", access_token: "fixture-mixed-openai" },
    {
      email: "claude.mixed@example.test",
      claudeAiOauth: {
        accessToken: "fixture-mixed-anthropic",
        refreshToken: "fixture-mixed-anthropic-refresh",
        expiresAt: 4_070_908_800_000,
        scopes: ["user:inference"],
      },
    },
  ]));
  await expect(page.locator("#account-rows")).toContainText("claude.mixed@example.test");
  const mixedOpenAiSelection = page.locator("#account-rows tr")
    .filter({ hasText: "openai.mixed@example.test" }).locator('input[type="checkbox"]');
  await mixedOpenAiSelection.uncheck();
  await page.locator('.format-bar [data-format="claude-code"]').click();
  await expect(page.locator('.format-bar [data-format="claude-code"]')).toHaveAttribute("aria-pressed", "true");
  await mixedOpenAiSelection.check();
  await expect(page.locator('.format-bar [data-format="sub2api"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.format-bar [data-format="claude-code"]')).toBeDisabled();
  const mixedDownloadWait = page.waitForEvent("download");
  await page.locator("#download-combined").click();
  const mixedResult = JSON.parse((await readDownload(await mixedDownloadWait)).toString("utf8"));
  assert.equal(mixedResult.accounts.length, 2);
  assert.deepEqual(new Set(mixedResult.accounts.map(account => account.platform)), new Set(["openai", "anthropic"]));
  await page.locator("#source-input").fill(twoAccountFixture);
  await expect(page.locator("#account-rows")).toContainText("demo.one@example.test");
  await expect(page.locator("#account-rows tr")).toHaveCount(2);
  addAssertion(state, 7);

  await pageView(page, "split");
  await expect(page.locator("#split-amount-label")).toHaveText("每份账号数");
  await page.locator("#split-amount").fill("1");
  await expect(page.locator("#package-rows tr")).toHaveCount(2);
  const splitZipWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载全部 ZIP", exact: true }).click();
  assert.match((await splitZipWait).suggestedFilename(), /\.zip$/);
  await page.locator('[data-split-mode="parts"]').click();
  await expect(page.locator("#split-amount-label")).toHaveText("输出文件份数");
  await page.locator("#split-amount").fill("2");
  await expect(page.locator("#package-rows tr")).toHaveCount(2);
  addAssertion(state, 5);

  await page.locator('[data-operation="merge"]').click();
  await expect(page.getByRole("button", { name: "下载合并 JSON", exact: true })).toBeVisible();
  const mergeWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载合并 JSON", exact: true }).click();
  assert.match((await mergeWait).suggestedFilename(), /\.json$/);
  addAssertion(state, 2);

  await pageView(page, "email-token");
  await expect(page.locator("#email-token-use-current")).toBeVisible();
  await page.locator("#email-token-use-current").click();
  await waitForOutput(page, "#email-token-output", (value) => value.includes("@example.test"));
  await expect(page.locator("#email-token-account-count")).toHaveText("2");
  await expect(page.locator("#email-token-row-count")).toHaveText("4");
  const maskedTokens = await page.locator("#email-token-output").inputValue();
  assert.ok(!maskedTokens.includes("access_demo_01"), "邮箱 Token 预览未脱敏");
  await page.locator("#email-token-mask-preview").uncheck();
  await expect.poll(() => page.locator("#email-token-output").inputValue()).toContain("access_demo_01");
  const tokenDownloadWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载 TXT", exact: true }).click();
  const tokenText = (await readDownload(await tokenDownloadWait)).toString("utf8").trim();
  assert.match(tokenText, /demo\.one@example\.test---rt---refresh_demo_01/);
  assert.match(tokenText, /demo\.one@example\.test---at---access_demo_01/);
  await page.locator("#email-token-include-at").uncheck();
  await expect(page.locator("#email-token-output")).not.toContainText("access_demo_01");
  addAssertion(state, 5);

  await pageView(page, "twofa");
  await page.locator("#twofa-input").fill("demo@example.test----JBSWY3DPEHPK3PXP");
  await page.getByRole("button", { name: "生成验证码", exact: true }).click();
  await expect(page.locator("#twofa-rows tr")).toHaveCount(1);
  const totpCode = (await page.locator(".totp-code").textContent()).replace(/\s+/g, "");
  assert.match(totpCode, /^\d{6}$/);
  await expect(page.locator("#twofa-rows")).not.toContainText("JBSWY3DPEHPK3PXP");
  addAssertion(state, 3);

  const twoFaChooserWait = page.waitForEvent("filechooser");
  await page.locator("#pick-twofa-file").click();
  await (await twoFaChooserWait).setFiles({
    name: "twofa-fixture.txt",
    mimeType: "text/plain",
    buffer: Buffer.from([
      "first@example.test----JBSWY3DPEHPK3PXP",
      "second@example.test----GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
    ].join("\n")),
  });
  await expect(page.locator("#twofa-rows tr")).toHaveCount(2);
  await expect(page.locator("#side-twofa-count")).toHaveText("2");
  await expect(page.locator("#twofa-file-input")).toHaveValue("");
  await page.locator("#copy-all-twofa").click();
  const allTwoFaCodes = await page.evaluate(() => navigator.clipboard.readText());
  const copiedTwoFaRows = allTwoFaCodes.trim().split(/\r?\n/);
  assert.equal(copiedTwoFaRows.length, 2);
  assert.match(copiedTwoFaRows[0], /^first@example\.test\t\d{6}$/);
  assert.match(copiedTwoFaRows[1], /^second@example\.test\t\d{6}$/);
  assert.equal(allTwoFaCodes.includes("JBSWY3DPEHPK3PXP"), false);
  addAssertion(state, 7);

  await page.locator("#mfa-online-input").fill("missing@example.test");
  await expect(page.locator("#save-mfa-favorites")).toBeEnabled();
  await page.locator("#save-mfa-favorites").click();
  await expect(page.locator("#mfa-online-favorites")).toContainText("missing@example.test");
  await page.locator('[data-online-favorite-action="remove"]').click();
  await expect(page.locator("#mfa-online-favorites")).not.toContainText("missing@example.test");
  addAssertion(state, 3);
  await page.getByRole("button", { name: "查询验证码", exact: true }).click();
  await expect(page.locator("#mfa-online-results")).toContainText("未查询到可用验证码", { timeout: 5000 });
  addAssertion(state, 1);

  await page.locator("#local-mfa-platform").fill("OpenAI");
  await page.locator("#local-mfa-email").fill("local@example.test");
  await page.locator("#local-mfa-note").fill("browser fixture");
  await page.locator("#local-mfa-secret").fill("JBSWY3DPEHPK3PXP");
  await page.getByRole("button", { name: "加入本页", exact: true }).click();
  await expect(page.locator("#mfa-local-results")).toContainText("local@example.test");
  await expect(page.locator("#side-twofa-count")).toHaveText("3");
  const localExportWait = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出 JSON", exact: true }).click();
  const localJson = await readDownload(await localExportWait);
  const localJsonText = localJson.toString("utf8");
  const localJsonData = JSON.parse(localJsonText);
  assert.equal(localJsonData.accounts.length, 1);
  await page.locator('[data-local-mfa-action="edit"]').click();
  await expect(page.getByRole("button", { name: "更新本页账户", exact: true })).toBeVisible();
  await page.locator("#local-mfa-note").fill("edited fixture");
  await page.getByRole("button", { name: "更新本页账户", exact: true }).click();
  await expect(page.locator("#mfa-local-results")).toContainText("edited fixture");
  await page.locator('[data-local-mfa-action="remove"]').click();
  await expect(page.locator("#mfa-local-results")).not.toContainText("local@example.test");
  await page.locator("#local-mfa-file-input").setInputFiles({
    name: "mfa-fixture.json",
    mimeType: "application/json",
    buffer: localJson,
  });
  await expect(page.locator("#mfa-local-results")).toContainText("local@example.test");
  addAssertion(state, 7);

  await pageView(page, "relogin");
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: "ui-studio-password@example.test",
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await expect(page.locator("#start-relogin")).toBeEnabled();
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled({ timeout: 15000 });
  const nativeDownloadEvent = page.waitForEvent("download");
  await page.locator("#download-relogin-results").click();
  const nativeResult = JSON.parse((await readDownload(await nativeDownloadEvent)).toString("utf8"));
  assert.equal(nativeResult.email, "ui-studio-password@example.test");
  assert.equal(nativeResult.access_token, "test-access-ui-studio-password@example.test");
  assert.ok(nativeResult.refresh_token && nativeResult.id_token);
  addAssertion(state, 5);

  await page.locator('[data-relogin-mode="email_otp"]').click();
  await page.locator("#relogin-input").fill("wrong-email-otp-console@example.com");
  await expect(page.locator("#start-relogin")).toBeEnabled();
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();
  await expect(page.locator("#relogin-email-code-dialog")).toBeVisible({ timeout: 15000 });
  await page.locator("#relogin-email-code-input").fill("123456");
  const firstEmailResume = page.waitForResponse((response) => (
    response.url().endsWith("/api/v1/relogin") && response.request().postDataJSON()?.action === "resume"
  ));
  await page.locator("#submit-relogin-email-code").click();
  await firstEmailResume;
  await expect(page.locator("#relogin-email-code-dialog")).toBeVisible({ timeout: 15000 });
  await page.locator("#relogin-email-code-input").fill("654321");
  await page.locator("#submit-relogin-email-code").click();
  await expect(page.locator("#download-relogin-results")).toBeEnabled({ timeout: 15000 });
  addAssertion(state, 4);

  await expect(page.locator(".studio-advanced-launcher")).toBeVisible();
  await page.locator(".studio-advanced-launcher").click();
  await expect(page.locator(".studio-advanced-dialog")).toBeVisible();
  await expect(page.locator(".studio-advanced-dialog .authorization-console")).toBeVisible();
  assert.ok(appRequests.has("/src/advanced-console.jsx"));
  assert.ok(appRequests.has("/src/AuthorizationConsole.jsx"));
  addAssertion(state, 2);
  const advancedJob = page.locator(".studio-advanced-dialog .job-row").filter({ hasText: "ui-studio-password@example.test" });
  await expect(advancedJob).toContainText("已完成");
  await advancedJob.getByRole("button", { name: "转格式", exact: true }).click();
  await expect(page.locator("#convert-view")).toBeVisible();
  await expect(page.locator("#account-rows")).toContainText("ui-studio-password@example.test");
  addAssertion(state, 3);
  await page.keyboard.press("Escape");
  await expect(page.locator(".studio-advanced-dialog")).toBeHidden();
  addAssertion(state, 4);

  const readBackendJobs = async () => {
    const response = await guestClient.request("/api/jobs");
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data.pagination.total;
  };
  const savedJobsBeforeClear = await readBackendJobs();
  assert.ok(savedJobsBeforeClear >= 2);
  await expect(page.locator("#side-account-count")).not.toHaveText("0");
  await expect(page.locator("#email-token-account-count")).toHaveText("2");
  await expect(page.locator("#side-twofa-count")).toHaveText("3");
  await expect(page.locator("#relogin-rows")).toContainText("wrong-email-otp-console@example.com");
  await page.locator("#clear-all").click();
  await expect(page.locator("#side-account-count")).toHaveText("0");
  await expect(page.locator("#side-selected-count")).toHaveText("0");
  await expect(page.locator("#side-twofa-count")).toHaveText("0");
  await expect(page.locator("#email-token-account-count")).toHaveText("0");
  await expect(page.locator("#twofa-rows tr")).toHaveCount(0);
  await expect(page.locator("#mfa-local-results")).toBeEmpty();
  await expect(page.locator("#mfa-online-results")).toBeEmpty();
  await expect(page.locator("#relogin-rows")).not.toContainText("wrong-email-otp-console@example.com");
  assert.equal(await readBackendJobs(), savedJobsBeforeClear);
  addAssertion(state, 14);

  await page.goto(base, { waitUntil: "networkidle" });
  await referencePage.goto(referenceServer.base, { waitUntil: "networkidle" });
  await expect(referencePage.locator("#convert-view h1")).toHaveText("格式转换");
  for (const view of ["convert", "split", "email-token", "relogin", "twofa"]) {
    if (view !== "convert") {
      await pageView(page, view);
      await pageView(referencePage, view);
    }
    const currentEvidence = await captureVisual(page, view, "reference-current");
    const sourceEvidence = await captureVisual(referencePage, view, "reference-source");
    // 用户端现在使用与管理端统一的 B 主题，颜色、边框和排版不再复制
    // 原始 Session Studio；这里只校验结构尺寸，避免把主题差异误报为布局回归。
    assert.deepEqual(
      visualGeometry(currentEvidence.result),
      visualGeometry(sourceEvidence.result),
      `${view} 页面几何尺寸与参考不一致`,
    );
    for (const [name, element] of Object.entries(currentEvidence.result)) {
      if (!element) continue;
      assert.equal(element.fontSize, "14px", `${view}/${name} 未遵循共享正文尺寸`);
      assert.equal(element.lineHeight, "22.4px", `${view}/${name} 未遵循共享正文行高`);
      addAssertion(state, 2);
    }
    const controls = `[data-view-panel="${view}"] :is(textarea, input:not([type="checkbox"]):not([type="file"]), select, button:not(:disabled), label, p, small)`;
    await assertReadableText(page, [controls]);
    await page.locator("#toggle-theme").click();
    await assertReadableText(page, [controls]);
    await page.locator("#toggle-theme").click();
    addAssertion(state, 2);
    state.visualEvidence.push({
      view,
      current: currentEvidence,
      source: sourceEvidence,
      allowedDifferences: ["brand text", "shared B theme and typography", "relogin advanced launcher"],
    });
  }
  addAssertion(state, 15);

  for (const width of [1440, 1024, 768, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.locator("#toggle-theme")).toBeVisible();
    for (const view of ["convert", "split", "email-token", "relogin", "twofa"]) {
      await page.goto(base, { waitUntil: "domcontentloaded" });
      await pageView(page, view);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `${width}px 的 ${view} 页面出现横向溢出`);
      addAssertion(state);
      if (view === "twofa") {
        for (const [formSelector, emptySelector] of [
          [".mfa-online-source", "#mfa-online-empty"],
          [".mfa-account-form", "#mfa-local-empty"],
        ]) {
          const formBox = await page.locator(formSelector).boundingBox();
          const emptyBox = await page.locator(emptySelector).boundingBox();
          assert.ok(formBox && emptyBox);
          assert.ok(
            emptyBox.y >= formBox.y + formBox.height - 1,
            `${width}px 的 MFA 空态覆盖输入表单`,
          );
          assert.ok(emptyBox.height >= 120, `${width}px 的 MFA 结果区被压缩`);
          addAssertion(state, 2);
        }
      }
    }
    if (width === 320) await safeScreenshot(page, path.join(screenshots, "reference-mobile.png"));
  }

  assert.deepEqual(state.externalRequests, [], "浏览器尝试访问了非本地地址");
  assert.deepEqual(state.browserErrors, [], "浏览器存在 JavaScript 错误");
  await fs.writeFile(evidencePath, JSON.stringify({
    status: "passed",
    assertions: state.assertions,
    browserErrors: state.browserErrors,
    externalRequests: state.externalRequests,
    viewports: [1440, 1024, 768, 320],
    visualEvidence: state.visualEvidence,
    screenshots,
  }, null, 2));
  // 成功证据与失败证据互斥，避免旧失败文件被误读成本次结果。
  await fs.rm(failurePath, { force: true });
  await fs.rm(serverLogPath, { force: true });
  console.log(JSON.stringify({
    status: "passed",
    assertions: state.assertions,
    browserErrors: state.browserErrors.length,
    viewports: [1440, 1024, 768, 320],
    visualEvidence: evidencePath,
    screenshots,
  }, null, 2));
} catch (error) {
  await fs.rm(evidencePath, { force: true });
  await safeScreenshot(page, path.join(screenshots, "reference-failure.png"));
  await fs.writeFile(failurePath, JSON.stringify({
    status: "failed",
    assertions: state.assertions,
    error: redact(error?.stack || error?.message || error),
    browserErrors: state.browserErrors.map(redact),
    externalRequests: state.externalRequests.map(redact),
    visualEvidence: state.visualEvidence,
  }, null, 2));
  await fs.writeFile(serverLogPath, redact(serverLogs));
  console.error(JSON.stringify({
    status: "failed",
    assertions: state.assertions,
    error: redact(error?.message || error),
    failureEvidence: failurePath,
    serverLog: serverLogPath,
  }, null, 2));
  process.exitCode = 1;
} finally {
  await referenceServer.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (child.connected) child.send({ type: "test-shutdown" });
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 8000);
  await exited;
  clearTimeout(killTimer);
  const resolvedTemp = path.resolve(dataRoot);
  assert.ok(resolvedTemp.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
  await fs.rm(resolvedTemp, { recursive: true, force: true });
  await databaseFixture.close();
}
