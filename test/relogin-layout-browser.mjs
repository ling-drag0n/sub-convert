import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const screenshots = path.resolve("docs/screenshots");
await fs.mkdir(screenshots, { recursive: true });

const fixture = await createAdminFixture();
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  locale: "zh-CN",
  timezoneId: "Asia/Hong_Kong",
});
context.setDefaultTimeout(10_000);
const page = await context.newPage();
const browserErrors = [];
const externalRequests = [];
const evidence = [];
page.on("pageerror", (error) => browserErrors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") browserErrors.push(message.text());
});
await page.route("**/*", (route) => {
  const url = new URL(route.request().url());
  if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
    externalRequests.push(url.href);
    return route.abort();
  }
  return route.continue();
});

try {
  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();

  const sourcePane = page.locator(".relogin-source-pane");
  const sourceBody = page.locator(".relogin-source-body");
  const proxySection = page.locator("#relogin-proxy .authorization-proxy-section");
  const proxyDetails = proxySection.locator("details");
  const proxyTextarea = proxySection.locator("textarea");
  const concurrency = page.locator("#relogin-concurrency");
  const actions = sourcePane.locator(".relogin-source-actions");
  const footer = sourcePane.locator(".pane-footer");

  await expect(sourcePane).toBeVisible();
  await expect(sourceBody).toBeVisible();
  await expect(sourceBody).toHaveAttribute("tabindex", "0");
  await expect(proxySection).toHaveClass(/authorization-proxy-section--inline/);
  await expect(proxyTextarea).toBeEnabled();
  if (await proxyDetails.getAttribute("open") === null) {
    await proxyDetails.locator("summary").click();
  }

  const proxyPool = Array.from({ length: 24 }, (_, index) =>
    `http://proxy-${index + 1}.fixture:8080`,
  ).join("\n");
  await proxyTextarea.fill(proxyPool);
  await expect(proxySection).toContainText("24 条代理");
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1440, height: 720 },
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
    { width: 768, height: 900 },
    { width: 320, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await page.locator("#relogin-source-title").scrollIntoViewIfNeeded();
    const desktop = viewport.width > 980;
    const metrics = await sourceBody.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    assert.equal(metrics.overflowY, desktop ? "auto" : "visible");
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${viewport.width}px 不应出现横向溢出`,
    );
    assert.ok(await sourcePane.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      `${viewport.width}px 来源面板内部不应横向溢出`);
    const fixedFooter = await footer.boundingBox();
    const fixedActions = await actions.boundingBox();
    if (desktop) {
      assert.ok(metrics.scrollHeight > metrics.clientHeight, "代理展开后应产生纵向滚动");
      await sourceBody.focus();
      await sourceBody.press("Home");
      await expect.poll(() => sourceBody.evaluate((element) => element.scrollTop)).toBe(0);
      const box = await sourceBody.boundingBox();
      // 从内容边缘滚动，不让鼠标落在 textarea 自身的滚动区域。
      await page.mouse.move(box.x + 4, box.y + box.height / 2);
      const workspaceScroll = await page.locator(".workspace").evaluate((element) => element.scrollTop);
      await page.mouse.wheel(0, 2400);
      await expect.poll(() => sourceBody.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await expect(concurrency).toBeInViewport({ ratio: 1 });
      assert.equal(await page.locator(".workspace").evaluate((element) => element.scrollTop), workspaceScroll,
        "左栏滚轮不应带动整个工作台");
      await sourceBody.focus();
      await sourceBody.press("Home");
      await expect.poll(() => sourceBody.evaluate((element) => element.scrollTop)).toBe(0);
      await sourceBody.press("End");
      await expect(concurrency).toBeInViewport({ ratio: 1 });
      assert.deepEqual(await footer.boundingBox(), fixedFooter, "滚动不得挤压或移动底部状态栏");
      assert.deepEqual(await actions.boundingBox(), fixedActions, "滚动不得挤压或移动底部操作区");
      const bodyBox = await sourceBody.boundingBox();
      const fieldBox = await concurrency.boundingBox();
      assert.ok(fieldBox.y >= bodyBox.y && fieldBox.y + fieldBox.height <= bodyBox.y + bodyBox.height + 1,
        "并发输入必须完整位于可滚动内容内，不能被底部操作区遮挡");
      await expect(actions).toBeInViewport({ ratio: 1 });
      await expect(footer).toBeInViewport({ ratio: 1 });
    } else {
      await concurrency.scrollIntoViewIfNeeded();
      await expect(concurrency).toBeInViewport({ ratio: 1 });
      assert.equal(await sourceBody.evaluate((element) => element.scrollTop), 0,
        "窄屏只使用页面滚动，不保留第二个滚动区");
    }
    await concurrency.click({ trial: true });
    await concurrency.fill("2");
    await expect(concurrency).toHaveValue("2");
    await concurrency.fill("1");
    await page.locator("#clear-relogin").click({ trial: true });
    await proxyDetails.locator("summary").click();
    await expect(proxyDetails).not.toHaveAttribute("open", "");
    await expect(proxyTextarea).toHaveValue(proxyPool);
    await proxyDetails.locator("summary").click();
    await expect(proxyTextarea).toBeVisible();
    await expect(proxyTextarea).toHaveValue(proxyPool);
    await proxySection.scrollIntoViewIfNeeded();
    for (const theme of ["light", "dark"]) {
      if (await page.locator("html").getAttribute("data-theme") !== theme) {
        await page.locator("#toggle-theme").click();
      }
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await assertReadableText(page, [
        "#relogin-proxy .authorization-proxy-title-row h3",
        "#relogin-proxy .authorization-proxy-state",
        "#relogin-proxy .app-feedback-content",
        "#relogin-proxy .proxy-pool-help",
        "#relogin-proxy .proxy-pool-policy",
        ".relogin-execution-controls p",
      ]);
      if (desktop) {
        await sourceBody.focus();
        await sourceBody.press("End");
        await expect(concurrency).toBeInViewport({ ratio: 1 });
      }
      await sourcePane.locator(".pane-header h2").click();
      const screenshot = `relogin-layout-${viewport.width}x${viewport.height}-${theme}-expanded.png`;
      await sourcePane.screenshot({ path: path.join(screenshots, screenshot) });
      evidence.push({ ...viewport, theme, ...metrics, screenshot });
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".studio-advanced-launcher").click();
  const advancedProxy = page.locator(".studio-advanced-dialog .authorization-proxy-section");
  await expect(advancedProxy).not.toHaveClass(/--inline/);
  assert.equal(await advancedProxy.evaluate((element) => getComputedStyle(element).borderLeftWidth), "1px",
    "高级面板保持标准卡片外观，不受内嵌样式影响");
  await expect(advancedProxy.locator("textarea")).toHaveValue(proxyPool);
  await page.locator(".studio-advanced-close").click();
  assert.deepEqual(browserErrors, []);
  assert.deepEqual(externalRequests, []);
  await fs.writeFile(path.join(screenshots, "relogin-layout-evidence.json"), JSON.stringify(evidence, null, 2));

  console.log(`relogin-layout-browser: ${evidence.length} 组视口/主题，滚轮与键盘、并发可编辑、固定底部、代理折叠与共享配置全部通过`);
} finally {
  await browser.close();
  await fixture.close();
}
