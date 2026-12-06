import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = process.env.SUB_CONVERT_PREVIEW_URL || "http://127.0.0.1:4400";
const screenshots = path.join(root, "docs", "screenshots");
await fs.mkdir(screenshots, { recursive: true });
const html = await (await fetch(base)).text();
assert.match(html, /\/assets\/[^"]+\.js/);
assert.doesNotMatch(html, /@vite\/client|\/src\/main\.jsx/);
const launch = { headless: true };
if (process.platform === "win32") {
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  try {
    await fs.access(edge);
    launch.executablePath = edge;
  } catch {}
}
const browser = await chromium.launch(launch);
const errors = [];
const external = [];
const requests = new Set();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("request", (request) => requests.add(new URL(request.url()).pathname));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (["http:", "https:"].includes(url.protocol) && url.origin !== new URL(base).origin) {
      external.push(url.origin);
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await page.goto(base, { waitUntil: "networkidle" });
  await expect(page.locator("#convert-view h1")).toHaveText("格式转换");
  await page.getByRole("button", { name: "载入示例", exact: true }).click();
  await expect(page.locator("#account-rows")).toContainText("demo@example.com");
  await page.screenshot({ path: path.join(screenshots, "production-convert.png"), fullPage: true });
  await page.locator('[data-view="relogin"]').click();
  await expect(page.locator("#relogin-view")).toBeVisible();
  await page.screenshot({ path: path.join(screenshots, "production-relogin.png"), fullPage: true });
  await page.locator(".studio-advanced-launcher").click();
  await expect(page.locator(".studio-advanced-dialog .authorization-console")).toBeVisible();
  await expect(page.locator(".studio-advanced-dialog .studio-advanced-status")).toHaveCount(0);
  await page.getByRole("button", { name: "关闭高级授权与集成", exact: true }).click();
  await expect(page.locator(".studio-advanced-dialog")).toBeHidden();
  assert.ok([...requests].some((request) => request.startsWith("/assets/advanced-console-")));
  assert.ok(requests.has("/api/bootstrap"));
  assert.ok(requests.has("/api/v1/studio/capabilities"));
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  const evidence = {
    status: "passed", verifiedAt: new Date().toISOString(), base,
    productionAssets: true, exampleImport: true, advancedConsole: true,
    browserErrors: errors, externalRequests: external,
    screenshots: ["production-convert.png", "production-relogin.png"],
  };
  await fs.writeFile(path.join(screenshots, "production-browser-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await browser.close();
}
