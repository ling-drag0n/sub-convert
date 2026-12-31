import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";

const screenshotRoot = path.resolve(import.meta.dirname, "../artifacts/screenshots");
const LONG_COUNTRY = "伽马群岛及拥有很长名称的海外自治地区";
const PRICE_OPTIONS = [
  { country: "7", title: "阿尔法国", price: "0.18", count: 8 },
  { country: "7", title: "阿尔法国", price: "0.29", count: 70 },
  { country: "8", title: "贝塔国", price: "0.21", count: 20 },
  { country: "9", title: LONG_COUNTRY, price: "0.33", count: 0 },
  { country: "10", title: "德尔塔国", price: "0.11", count: 5 },
];

test("个人 SMS 价格选择支持搜索、多档位、路线顺序、保存回显和窄屏", { timeout: 120_000 }, async () => {
  const fixture = await createPersonalIntegrationFixture();
  let browser;
  let touchContext;
  let releaseQuery;
  try {
    const admin = fixture.client();
    assert.equal((await admin.login()).status, 200);
    const created = await admin.request("/api/admin/keys", {
      name: "SMS picker 浏览器夹具", modules: ["authorization", "sms"], maxConcurrency: 2,
    });
    assert.equal(created.status, 201);
    const client = fixture.client();
    assert.equal((await client.key(created.data.secret)).status, 200);
    console.log("SMS 价格选择：隔离账户与权限初始化完成");

    const executablePath = await fs.access("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
      .then(() => "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")
      .catch(() => undefined);
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await installSessionCookie(context, client, fixture.baseUrl);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.setDefaultNavigationTimeout(10_000);
    const browserErrors = [];
    const externalRequests = [];
    const queries = [];
    let nextResponse = { status: 200, json: { providerId: "smsbower", options: [] } };
    let queryGate;
    page.on("pageerror", (error) => browserErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      // 浏览器会为刻意构造的 502 记一条资源错误；只排除这一个夹具响应。
      if (message.location().url.endsWith("/api/sms-providers/smsbower/options")
          && /Failed to load resource:.*502/.test(message.text())) return;
      browserErrors.push(message.text());
    });
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
        externalRequests.push(url.href);
        return route.abort();
      }
      return route.continue();
    });
    await page.route("**/api/sms-providers/smsbower/options", async (route) => {
      queries.push(route.request().postDataJSON());
      const response = nextResponse;
      if (queryGate) await queryGate;
      await route.fulfill(response);
    });

    async function openDialog(targetPage = page) {
      const advanced = targetPage.locator(".studio-advanced-dialog");
      if (!(await advanced.isVisible())) {
        await targetPage.locator('[data-view="relogin"]').click();
        await targetPage.locator(".studio-advanced-launcher").click();
      }
      const configuration = targetPage.locator("details.console-configuration");
      if (!(await configuration.evaluate((node) => node.open))) await configuration.locator("summary").click();
      await targetPage.locator(".sms-provider-toolbar").getByRole("button", { name: "配置" }).click();
      const dialog = targetPage.getByRole("dialog", { name: "接码平台配置" });
      await dialog.getByRole("tab", { name: "SMSBower", exact: true }).click();
      return dialog;
    }

    await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
    let dialog = await openDialog();
    await expect(dialog.getByRole("button", { name: "查询价格", exact: true })).toBeDisabled();
    await expect(dialog.getByText("先填写 API Key，再查询价格与库存。", { exact: true })).toBeVisible();
    await dialog.locator('input[type="password"]').fill("fixture-sms-picker-key");
    console.log("SMS 价格选择：打开个人配置与未填密钥引导通过");

    nextResponse = { status: 502, json: { error: "fixture 价格服务暂不可用" } };
    queryGate = new Promise((resolve) => { releaseQuery = resolve; });
    await dialog.getByRole("button", { name: "查询价格", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "查询中…", exact: true })).toBeDisabled();
    await expect(dialog.getByText("正在查询各国价格与库存…", { exact: true })).toBeVisible();
    releaseQuery();
    queryGate = undefined;
    await expect(dialog.getByRole("alert")).toContainText("fixture 价格服务暂不可用");
    assert.equal(queries.length, 1);
    assert.equal(queries[0].integrations.sms.config.config.apiKey, "fixture-sms-picker-key");
    assert.deepEqual(Object.keys(queries[0].integrations), ["sms"]);

    nextResponse = { status: 200, json: { providerId: "smsbower", options: [] } };
    await dialog.getByRole("button", { name: /^(查询价格|刷新价格)$/ }).click();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByText("暂无可选档位，可稍后重新查询。", { exact: true })).toBeVisible();
    console.log("SMS 价格选择：查询加载、失败重试与空库存通过");

    nextResponse = { status: 200, json: { providerId: "smsbower", options: PRICE_OPTIONS } };
    await dialog.getByRole("button", { name: /^(查询价格|刷新价格)$/ }).click();
    await expect(dialog.getByRole("checkbox")).toHaveCount(5);
    const catalogGroups = dialog.locator(".sms-price-picker__group");
    const readCatalogGroups = (groupsLocator = catalogGroups) => groupsLocator.evaluateAll((groups) => groups.map((group) => ({
      country: group.querySelector(".sms-price-picker__country")?.textContent.trim(),
      prices: [...group.querySelectorAll(".sms-price-picker__option")].map((option) => ({
        price: option.querySelector(".sms-price-picker__price")?.textContent.trim(),
        stock: option.querySelector(".sms-price-picker__stock")?.textContent.trim(),
      })),
    })));
    await expect(catalogGroups).toHaveCount(4);
    assert.deepEqual(
      await readCatalogGroups(),
      [
        { country: "德尔塔国", prices: [{ price: "0.11", stock: "/ 5个" }] },
        { country: "阿尔法国", prices: [{ price: "0.18", stock: "/ 8个" }, { price: "0.29", stock: "/ 70个" }] },
        { country: "贝塔国", prices: [{ price: "0.21", stock: "/ 20个" }] },
        { country: LONG_COUNTRY, prices: [{ price: "0.33", stock: "/ 暂无" }] },
      ],
      "同一国家只渲染一个国家组，多个价格档位保留在组内",
    );
    assert.equal(
      await dialog.locator(".sms-price-picker__country").filter({ hasText: "阿尔法国" }).count(),
      1,
      "阿尔法国名称不得随价格档位重复渲染",
    );
    await expect(dialog.getByRole("checkbox", { name: `选择 ${LONG_COUNTRY} 价格 0.33`, exact: true })).toBeDisabled();
    const selected = dialog.getByRole("complementary", { name: "已选接码路线" });
    const routeItems = selected.locator(".sms-price-picker__selected-route");
    const readRouteSummaries = (itemsLocator) => itemsLocator.evaluateAll((items) => items.map((item) => {
      const copy = item.querySelector(".sms-price-picker__route-copy");
      const name = copy.querySelector("strong").textContent.trim();
      const price = copy.querySelector(":scope > span").textContent.trim().replace(/^≤\s*/, "");
      return `${name} ${price}`;
    }));
    const routeSummaries = () => readRouteSummaries(routeItems);
    const alpha = dialog.getByRole("checkbox", { name: "选择 阿尔法国 价格 0.29", exact: true });
    const beta = dialog.getByRole("checkbox", { name: "选择 贝塔国 价格 0.21", exact: true });
    await alpha.check();
    await beta.check();
    await dialog.getByRole("checkbox", { name: "选择 阿尔法国 价格 0.18", exact: true }).check();
    const initialOrder = ["阿尔法国 0.29", "贝塔国 0.21", "阿尔法国 0.18"];
    assert.deepEqual(await routeSummaries(), initialOrder, "新增路线必须按勾选顺序追加");
    await dialog.getByRole("combobox", { name: "价格档位排序" }).selectOption("stock");
    assert.deepEqual(
      await readCatalogGroups(),
      [
        { country: "阿尔法国", prices: [{ price: "0.29", stock: "/ 70个" }, { price: "0.18", stock: "/ 8个" }] },
        { country: "贝塔国", prices: [{ price: "0.21", stock: "/ 20个" }] },
        { country: "德尔塔国", prices: [{ price: "0.11", stock: "/ 5个" }] },
        { country: LONG_COUNTRY, prices: [{ price: "0.33", stock: "/ 暂无" }] },
      ],
      "库存排序必须改变国家组及组内价格档位顺序",
    );
    assert.deepEqual(await routeSummaries(), initialOrder, "目录排序不得改变已选路线的尝试顺序");

    await dialog.getByRole("searchbox", { name: "搜索国家" }).fill("贝塔");
    await expect(dialog.getByRole("checkbox")).toHaveCount(1);
    assert.deepEqual(await routeSummaries(), initialOrder, "搜索不得隐藏或丢弃已选路线");
    await dialog.getByRole("searchbox", { name: "搜索国家" }).fill("不存在的国家");
    await expect(dialog.getByRole("button", { name: "清除搜索" })).toBeVisible();
    await dialog.getByRole("button", { name: "清除搜索" }).click();
    const delta = dialog.getByRole("checkbox", { name: "选择 德尔塔国 价格 0.11", exact: true });
    await delta.focus();
    await page.keyboard.press("Space");
    await expect(delta).toBeChecked();
    await expect(routeItems).toHaveCount(4);

    await selected.getByRole("button", { name: "上移 贝塔国 价格 0.21", exact: true }).click();
    assert.equal((await routeSummaries())[0], "贝塔国 0.21");
    await selected.getByRole("button", { name: "下移 贝塔国 价格 0.21", exact: true }).click();
    await selected.getByRole("button", { name: "移除 阿尔法国 价格 0.18", exact: true }).click();
    const savedOrder = ["阿尔法国 0.29", "贝塔国 0.21", "德尔塔国 0.11"];
    assert.deepEqual(await routeSummaries(), savedOrder);
    await expect(selected.getByRole("button", { name: "上移 阿尔法国 价格 0.29", exact: true })).toBeDisabled();
    await expect(selected.getByRole("button", { name: "下移 德尔塔国 价格 0.11", exact: true })).toBeDisabled();

    nextResponse = { status: 200, json: {
      providerId: "smsbower", options: [...PRICE_OPTIONS].reverse().map((option) => ({ ...option, count: option.count ? option.count + 1 : 0 })),
    } };
    await dialog.getByRole("button", { name: "刷新价格", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "刷新价格", exact: true })).toBeEnabled();
    assert.deepEqual(await routeSummaries(), savedOrder, "刷新库存不得自动重排已选路线");
    await expect(alpha).toBeChecked();
    await expect(beta).toBeChecked();
    console.log("SMS 价格选择：多档位、搜索、键盘、顺序调整与库存刷新通过");

    await fs.mkdir(screenshotRoot, { recursive: true });
    const densityMetrics = [];
    for (const width of [320, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      const layout = await dialog.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const picker = node.querySelector(".sms-price-picker");
        const groups = [...node.querySelectorAll(".sms-price-picker__group")];
        const optionRows = [...node.querySelectorAll(".sms-price-picker__option")]
          .map((item) => item.getBoundingClientRect().height);
        const selectedRows = [...node.querySelectorAll(".sms-price-picker__selected-route")]
          .map((item) => item.getBoundingClientRect().height);
        const defaultPointer = {
          coarse: window.matchMedia("(pointer: coarse)").matches,
          fine: window.matchMedia("(pointer: fine)").matches,
          maxTouchPoints: navigator.maxTouchPoints,
        };
        const apiKeyLabel = [...node.querySelectorAll(".sms-settings-field-label")]
          .find((item) => item.textContent.includes("API Key"));
        const apiKeyLabelRect = apiKeyLabel?.getBoundingClientRect();
        const apiKeyLinkRect = apiKeyLabel?.querySelector(".provider-external-link")?.getBoundingClientRect();
        return {
          left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
          viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
          documentWidth: document.documentElement.scrollWidth,
          dialogWidth: node.clientWidth, dialogScrollWidth: node.scrollWidth,
          pickerHeight: picker?.getBoundingClientRect().height || 0,
          groupRows: groups.length,
          tierCounts: groups.map((group) => group.querySelectorAll(".sms-price-picker__option").length),
          countryNames: groups.map((group) => group.querySelector(".sms-price-picker__country")?.textContent.trim()),
          optionRows,
          selectedRows,
          defaultPointer,
          apiKeyLabel: apiKeyLabelRect && apiKeyLinkRect ? {
            height: apiKeyLabelRect.height,
            linkHeight: apiKeyLinkRect.height,
            linkTopDelta: Math.abs(apiKeyLinkRect.top - apiKeyLabelRect.top),
          } : null,
          overflowElements: [...document.body.querySelectorAll("*")].map((element) => {
            const bounds = element.getBoundingClientRect();
            return { tag: element.tagName, className: String(element.className), left: bounds.left, right: bounds.right };
          }).filter((element) => element.right > window.innerWidth + 1 || element.left < -1).slice(0, 16),
        };
      });
      await page.screenshot({ path: path.join(screenshotRoot, `sms-price-picker-compact-${width}.png`), fullPage: true });
      assert.ok(layout.left >= -1 && layout.right <= layout.viewportWidth + 1, `${width}px 弹窗水平越界：${JSON.stringify(layout)}`);
      assert.ok(layout.top >= -1 && layout.bottom <= layout.viewportHeight + 1, `${width}px 弹窗垂直越界：${JSON.stringify(layout)}`);
      assert.ok(layout.documentWidth <= width + 1 && layout.dialogScrollWidth <= layout.dialogWidth + 1, `${width}px 出现横向溢出：${JSON.stringify(layout)}`);
      assert.equal(layout.groupRows, 4, `${width}px 国家组数量异常：${JSON.stringify(layout)}`);
      assert.deepEqual(layout.tierCounts, [2, 1, 1, 1], `${width}px 国家组档位数量异常：${JSON.stringify(layout)}`);
      assert.deepEqual(layout.countryNames, ["阿尔法国", "贝塔国", "德尔塔国", LONG_COUNTRY], `${width}px 国家组顺序异常：${JSON.stringify(layout)}`);
      assert.equal(layout.optionRows.length, 5, `${width}px 价格档位行数异常：${JSON.stringify(layout.optionRows)}`);
      assert.ok(layout.optionRows.every((height) => height >= (width < 768 ? 40 : 32)), `${width}px 价格行过矮：${JSON.stringify(layout.optionRows)}`);
      assert.ok(layout.optionRows.every((height) => height <= (width < 768 ? 48 : 40)), `${width}px 价格行过高：${JSON.stringify(layout.optionRows)}`);
      assert.equal(layout.selectedRows.length, 3, `${width}px 已选路线行数异常：${JSON.stringify(layout.selectedRows)}`);
      assert.ok(layout.selectedRows.every((height) => height <= (width < 768 ? 48 : 44)), `${width}px 已选路线过高：${JSON.stringify(layout.selectedRows)}`);
      if (width >= 1024) {
        assert.ok(layout.pickerHeight <= 400, `${width}px 选择器仍过高：${layout.pickerHeight}px`);
        assert.ok(layout.bottom - layout.top <= 680, `${width}px 整个配置表单仍过高：${layout.bottom - layout.top}px`);
      }
      if (width === 320) {
        assert.ok(layout.apiKeyLabel, "320px 缺少 SMSBower API Key 标签布局数据");
        assert.ok(layout.apiKeyLabel.height <= 24, `320px API Key 标签换行：${JSON.stringify(layout.apiKeyLabel)}`);
        assert.ok(layout.apiKeyLabel.linkHeight <= 24 && layout.apiKeyLabel.linkTopDelta <= 2, `320px API Key 链接未与标签同一行：${JSON.stringify(layout.apiKeyLabel)}`);
      }
      densityMetrics.push({
        width,
        pickerHeight: layout.pickerHeight,
        dialogHeight: layout.bottom - layout.top,
        optionRows: layout.optionRows,
        selectedRows: layout.selectedRows,
        apiKeyLabel: layout.apiKeyLabel,
        defaultPointer: layout.defaultPointer,
        coarsePointer: {
          tested: false,
          reason: "本回归页面使用桌面 Playwright context；pointer: coarse 需在真实触控设备或独立 hasTouch context 中验证。",
        },
      });
      if (width === 320) {
        const lastRemove = selected.getByRole("button", { name: /^移除 / }).last();
        await lastRemove.scrollIntoViewIfNeeded();
        await expect(lastRemove).toBeInViewport();
        await page.screenshot({ path: path.join(screenshotRoot, "sms-price-picker-compact-320-routes.png"), fullPage: true });
        await dialog.evaluate((node) => { node.scrollTop = 0; });
      }
      const tabHeight = await dialog.getByRole("tab", { name: "SMSBower", exact: true }).evaluate((node) => node.getBoundingClientRect().height);
      assert.ok(tabHeight >= 32, `${width}px 供应商页签被压扁：${tabHeight}px`);
      await expect(dialog.getByRole("tab", { name: "SMSBower", exact: true })).toBeInViewport();
      await expect(dialog.getByRole("button", { name: "保存到本机", exact: true })).toBeInViewport();
      await expect(dialog.getByRole("button", { name: "取消", exact: true })).toBeInViewport();
    }
    touchContext = await browser.newContext({
      storageState: await context.storageState(),
      viewport: { width: 320, height: 1000 },
      isMobile: true,
      hasTouch: true,
    });
    const touchPage = await touchContext.newPage();
    touchPage.setDefaultTimeout(10_000);
    touchPage.setDefaultNavigationTimeout(10_000);
    const touchExternalRequests = [];
    const touchErrors = [];
    touchPage.on("pageerror", (error) => touchErrors.push(error.message));
    touchPage.on("console", (message) => {
      if (message.type() === "error") touchErrors.push(message.text());
    });
    await touchPage.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (["http:", "https:"].includes(url.protocol) && url.origin !== fixture.baseUrl) {
        touchExternalRequests.push(url.href);
        return route.abort();
      }
      return route.continue();
    });
    await touchPage.route("**/api/sms-providers/smsbower/options", async (route) => {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ providerId: "smsbower", options: PRICE_OPTIONS }),
      });
    });
    await touchPage.goto(fixture.baseUrl, { waitUntil: "networkidle" });
    const touchDialog = await openDialog(touchPage);
    const touchPointer = await touchPage.evaluate(() => ({
      coarse: window.matchMedia("(pointer: coarse)").matches,
      fine: window.matchMedia("(pointer: fine)").matches,
      maxTouchPoints: navigator.maxTouchPoints,
    }));
    assert.equal(touchPointer.coarse, true, `触控 context 未启用 coarse pointer：${JSON.stringify(touchPointer)}`);
    await touchDialog.locator('input[type="password"]').fill("fixture-touch-sms-key");
    await touchDialog.getByRole("button", { name: "查询价格", exact: true }).tap();
    await expect(touchDialog.getByRole("checkbox")).toHaveCount(5);
    await touchDialog.getByRole("checkbox", { name: "选择 阿尔法国 价格 0.29", exact: true }).tap();
    const touchRoutes = touchDialog.getByRole("complementary", { name: "已选接码路线" });
    await expect(touchRoutes.locator(".sms-price-picker__selected-route")).toHaveCount(1);
    const touchMetrics = await touchDialog.evaluate((node) => ({
      dialogWidth: node.clientWidth,
      dialogScrollWidth: node.scrollWidth,
      documentWidth: document.documentElement.scrollWidth,
      groupRows: node.querySelectorAll(".sms-price-picker__group").length,
      tierCounts: [...node.querySelectorAll(".sms-price-picker__group")]
        .map((group) => group.querySelectorAll(".sms-price-picker__option").length),
      optionRows: [...node.querySelectorAll(".sms-price-picker__option")]
        .map((item) => item.getBoundingClientRect().height),
      selectedRows: [...node.querySelectorAll(".sms-price-picker__selected-route")]
        .map((item) => item.getBoundingClientRect().height),
      actionButtons: [...node.querySelectorAll(".sms-price-picker__route-actions button")]
        .map((item) => ({ width: item.getBoundingClientRect().width, height: item.getBoundingClientRect().height })),
      apiKeyLabel: (() => {
        const label = [...node.querySelectorAll(".sms-settings-field-label")]
          .find((item) => item.textContent.includes("API Key"));
        const labelRect = label?.getBoundingClientRect();
        const linkRect = label?.querySelector(".provider-external-link")?.getBoundingClientRect();
        return labelRect && linkRect ? {
          height: labelRect.height,
          linkHeight: linkRect.height,
          linkTopDelta: Math.abs(linkRect.top - labelRect.top),
        } : null;
      })(),
    }));
    assert.ok(touchMetrics.documentWidth <= 321, `触控 320px 横向溢出：${JSON.stringify(touchMetrics)}`);
    assert.ok(touchMetrics.dialogScrollWidth <= touchMetrics.dialogWidth + 1, `触控弹窗横向溢出：${JSON.stringify(touchMetrics)}`);
    assert.equal(touchMetrics.groupRows, 4, `触控国家组数量异常：${JSON.stringify(touchMetrics)}`);
    assert.deepEqual(touchMetrics.tierCounts, [1, 2, 1, 1], `触控国家组档位数量异常：${JSON.stringify(touchMetrics)}`);
    assert.ok(touchMetrics.optionRows.every((height) => height >= 44), `触控价格行未达到44px：${JSON.stringify(touchMetrics.optionRows)}`);
    assert.ok(touchMetrics.selectedRows.every((height) => height >= 44), `触控已选路线未达到44px：${JSON.stringify(touchMetrics.selectedRows)}`);
    assert.ok(touchMetrics.actionButtons.every(({ width, height }) => width >= 36 && height >= 36), `触控操作按钮过小：${JSON.stringify(touchMetrics.actionButtons)}`);
    assert.ok(touchMetrics.apiKeyLabel, "触控 320px 缺少 API Key 标签布局数据");
    assert.ok(touchMetrics.apiKeyLabel.height <= 24, `触控 320px API Key 标签换行：${JSON.stringify(touchMetrics.apiKeyLabel)}`);
    assert.ok(touchMetrics.apiKeyLabel.linkHeight <= 24 && touchMetrics.apiKeyLabel.linkTopDelta <= 2, `触控 320px API Key 链接未与标签同一行：${JSON.stringify(touchMetrics.apiKeyLabel)}`);
    await touchPage.screenshot({ path: path.join(screenshotRoot, "sms-price-picker-touch-320.png"), fullPage: true });
    densityMetrics.push({
      width: 320,
      pointer: "coarse",
      pickerHeight: null,
      dialogHeight: null,
      ...touchMetrics,
      defaultPointer: touchPointer,
      coarsePointer: { tested: true, ...touchPointer },
    });
    assert.deepEqual(touchExternalRequests, [], "触控回归不得访问真实供应商");
    assert.deepEqual(touchErrors, [], "触控回归不得产生浏览器错误");
    await touchContext.close();
    touchContext = null;
    await fs.writeFile(
      path.join(screenshotRoot, "sms-price-picker-density.json"),
      `${JSON.stringify(densityMetrics, null, 2)}\n`,
      "utf8",
    );
    console.log(`SMS 价格选择密度：${JSON.stringify(densityMetrics)}`);
    console.log("SMS 价格选择：320/768/1024/1440 像素布局与截图通过");
    nextResponse = { status: 502, json: { error: "fixture 刷新价格失败" } };
    await dialog.getByRole("button", { name: "刷新价格", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("fixture 刷新价格失败");
    assert.deepEqual(await routeSummaries(), savedOrder, "刷新失败必须保留已选路线并允许保存");
    await dialog.getByRole("button", { name: "保存到本机" }).click();
    await expect(dialog).toBeHidden();
    const storageKey = `sub-convert:personal-settings:v1:${encodeURIComponent(`key:key:${created.data.id}`)}`;
    const saved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
    assert.equal(saved.sms.config.configs.smsbower.apiKey, "fixture-sms-picker-key");
    assert.deepEqual(saved.sms.config.configs.smsbower.routes.map((route) => ({
      country: route.country, maxPrice: route.maxPrice, countryLabel: route.countryLabel,
      priority: route.priority,
    })), [
      { country: "7", maxPrice: "0.29", countryLabel: "阿尔法国", priority: 1 },
      { country: "8", maxPrice: "0.21", countryLabel: "贝塔国", priority: 2 },
      { country: "10", maxPrice: "0.11", countryLabel: "德尔塔国", priority: 3 },
    ]);

    dialog = await openDialog();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    const reopened = dialog.getByRole("complementary", { name: "已选接码路线" });
    await expect(reopened.locator(".sms-price-picker__selected-route")).toHaveCount(3);
    assert.deepEqual(await readRouteSummaries(reopened.locator(".sms-price-picker__selected-route")), savedOrder, "未重新查询价格也必须回显已保存路线");
    await reopened.getByRole("button", { name: "移除 贝塔国 价格 0.21", exact: true }).click();
    await dialog.getByRole("button", { name: "保存到本机" }).click();
    await expect(dialog).toBeHidden();
    const resaved = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
    assert.deepEqual(resaved.sms.config.configs.smsbower.routes.map((route) => route.country), ["7", "10"]);
    assert.equal(queries.length, 5, "重开和管理已保存路线不得自动请求供应商");
    assert.deepEqual(externalRequests, [], "浏览器测试不得访问真实供应商");
    assert.deepEqual(browserErrors, []);
    console.log("SMS 价格选择：刷新失败保留、保存回显与离线移除通过");
  } finally {
    releaseQuery?.();
    await touchContext?.close();
    await browser?.close();
    await fixture.close();
  }
});
