import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const fixture = await createPersonalIntegrationFixture();
const admin = fixture.client();
const evidence = {
  status: "started",
  externalRequests: [],
  pageErrors: [],
  imports: [],
  folder: { supported: false },
};
let browser;
let tempRoot;

try {
  assert.equal((await admin.login()).status, 200);
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-file-reselect-"));
  const accountFile = path.join(tempRoot, "account.json");
  await fs.writeFile(accountFile, JSON.stringify({
    user: { email: "file-reselect-formal@example.test" },
    account: { id: "fixture-reselect-formal", planType: "plus" },
    accessToken: "fixture-access-token",
    expires: "2099-01-01T00:00:00.000Z",
  }));

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, admin, fixture.baseUrl);
  const page = await context.newPage();
  page.on("pageerror", error => evidence.pageErrors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== fixture.baseUrl) {
      evidence.externalRequests.push(url.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="convert"]').click();
  await page.evaluate(() => {
    window.__formalFileEvents = [];
    for (const name of ["change", "cancel"]) {
      document.querySelector("#file-input").addEventListener(name, () => window.__formalFileEvents.push(name));
      document.querySelector("#folder-input").addEventListener(name, () => window.__formalFileEvents.push(`folder:${name}`));
    }
  });

  const failures = [];
  async function scenario(name, fn) {
    try {
      await fn();
      evidence.scenarios ||= [];
      evidence.scenarios.push({ name, status: "passed" });
    } catch (error) {
      const failure = {
        name,
        status: "failed",
        error: { name: error.name, message: error.message },
      };
      failures.push(failure);
      evidence.scenarios ||= [];
      evidence.scenarios.push(failure);
    }
  }

  async function choose(buttonSelector, fileOrDirectory) {
    const fileChooser = page.waitForEvent("filechooser");
    await page.locator(buttonSelector).click();
    const chooser = await fileChooser;
    await chooser.setFiles(fileOrDirectory);
  }

  await scenario("same file path re-imports after clear", async () => {
    await choose("#pick-files", accountFile);
    await expect(page.locator("#account-rows")).toContainText("file-reselect-formal@example.test");
    evidence.imports.push({
      step: "first",
      rows: await page.locator("#account-rows tr").count(),
      events: await page.evaluate(() => [...window.__formalFileEvents]),
      inputValue: await page.locator("#file-input").inputValue(),
    });

    await page.locator("#clear-all").click();
    await expect(page.locator("#account-rows")).not.toContainText("file-reselect-formal@example.test");
    await expect(page.locator("#input-status")).toHaveText("等待输入");

    // 同一个绝对路径再次通过真实 filechooser 选择，不能依赖 dispatchEvent。
    await choose("#pick-files", accountFile);
    await expect(page.locator("#account-rows")).toContainText("file-reselect-formal@example.test");
    evidence.imports.push({
      step: "same-path-after-clear",
      rows: await page.locator("#account-rows tr").count(),
      events: await page.evaluate(() => [...window.__formalFileEvents]),
      inputValue: await page.locator("#file-input").inputValue(),
    });
  });

  await scenario("same folder path re-imports after clear", async () => {
    await page.locator("#clear-all").click();
    await expect(page.locator("#input-status")).toHaveText("等待输入");
    await choose("#pick-folder", tempRoot);
    evidence.folder.supported = true;
    await expect(page.locator("#account-rows")).toContainText("file-reselect-formal@example.test");
    await expect(page.locator("#folder-input")).toHaveValue("");
    await page.locator("#clear-all").click();
    await expect(page.locator("#input-status")).toHaveText("等待输入");
    await choose("#pick-folder", tempRoot);
    await expect(page.locator("#account-rows")).toContainText("file-reselect-formal@example.test");
    await expect(page.locator("#folder-input")).toHaveValue("");
    evidence.folder.rows = await page.locator("#account-rows tr").count();
    evidence.folder.events = await page.evaluate(() => [...window.__formalFileEvents]);
    assert.equal(evidence.folder.events.filter(event => event === "folder:change").length, 2);
  });

  assert.deepEqual(evidence.externalRequests, []);
  assert.deepEqual(evidence.pageErrors, []);
  if (evidence.imports[0]?.rows !== 1) {
    failures.push({ name: "first import produced one row", status: "failed", error: { message: "first import row count is not 1" } });
  }
  if (evidence.imports[1]?.rows !== 1) {
    failures.push({ name: "same-path import produced one row", status: "failed", error: { message: "same-path import did not produce one row" } });
  }
  if ((evidence.imports[1]?.events.filter(event => event === "change").length || 0) < 2) {
    failures.push({ name: "same-path chooser emitted change twice", status: "failed", error: { message: "same-path chooser did not emit a second change" } });
  }
  evidence.status = failures.length ? "failed" : "passed";
  evidence.failures = failures;
  console.log(JSON.stringify(evidence, null, 2));
  assert.deepEqual(failures, []);
} catch (error) {
  evidence.status = "failed";
  evidence.error = { name: error.name, message: error.message, stack: error.stack };
  throw error;
} finally {
  const filename = path.resolve(import.meta.dirname, "../artifacts/convert-file-input-browser.json");
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify(evidence, null, 2));
  await browser?.close();
  await fixture.close();
  if (tempRoot) {
    const relative = path.relative(os.tmpdir(), path.resolve(tempRoot));
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}
