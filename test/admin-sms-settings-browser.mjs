import assert from "node:assert/strict";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture, FIXTURE_PASSWORD } from "./helpers/admin-fixture.mjs";

test("管理员首次配置短信可直接查询价格，选择路线保留服务代码和新密钥", { timeout: 60_000 }, async () => {
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite",
    fingerprintCatalog: { list: async () => ["chrome146"] },
  });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    const queries = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/sms-providers/smsbower/options", async (route) => {
      queries.push(route.request().postDataJSON());
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ providerId: "smsbower", options: [
          { country: "7", title: "测试国家", price: 0.25, count: 8 },
        ] }),
      });
    });
    await page.goto(`${fixture.baseUrl}/admin`, { waitUntil: "networkidle" });
    await page.getByLabel("账号").fill("admin");
    await page.getByLabel("密码").fill(FIXTURE_PASSWORD);
    await page.getByRole("button", { name: "登录管理端" }).click();
    await page.locator(".admin-nav-item").filter({ hasText: "收码平台" }).click();
    const form = page.locator(".admin-settings-form");
    const legacyConfig = { service: "tg", country: "7", countryLabel: "测试国家", maxPrice: "0.25" };
    await form.locator("textarea").nth(1).fill(JSON.stringify(legacyConfig));
    await form.getByLabel("短信供应商 ID", { exact: true }).fill("smsbower");
    await form.getByLabel(/^SMSBower API Key/).fill("fixture-unsaved-sms-key");
    await form.getByRole("button", { name: "查询价格", exact: true }).click();
    const prices = form.getByRole("checkbox", { name: "选择 测试国家 价格 0.25", exact: true });
    await expect(prices).toBeVisible();
    assert.deepEqual(queries, [{ integrations: { sms: {
      source: "personal",
      config: { providerId: "smsbower", config: { ...legacyConfig, apiKey: "fixture-unsaved-sms-key" } },
    } } }]);
    await expect(prices).toBeChecked();
    const selectedRoutes = form.getByRole("complementary", { name: "已选接码路线" });
    await expect(selectedRoutes).toContainText("首选");
    await expect(selectedRoutes).toContainText("测试国家");
    await selectedRoutes.getByRole("button", { name: "移除 测试国家 价格 0.25", exact: true }).click();
    await expect(selectedRoutes.locator(".sms-price-picker__selected-route")).toHaveCount(0);
    await expect(prices).not.toBeChecked();
    // SMSBower 编辑器会隐藏原始 JSON；切换供应商只用于检查同一份 draft。
    await form.getByLabel("短信供应商 ID", { exact: true }).fill("luban");
    const cleared = JSON.parse(await form.locator("textarea").nth(1).inputValue());
    assert.deepEqual(cleared.routes, [], "移除最后一条旧格式路线后不能被顶层国家/价格恢复");
    assert.equal(cleared.country || "", "");
    assert.equal(cleared.maxPrice || "", "");
    assert.equal(cleared.service, "tg");
    await form.getByLabel("短信供应商 ID", { exact: true }).fill("smsbower");
    await form.getByRole("button", { name: "查询价格", exact: true }).click();
    await prices.check();
    await expect(prices).toBeChecked();
    const responsePromise = page.waitForResponse((response) =>
      response.url().endsWith("/api/admin/settings") && response.request().method() !== "GET");
    await form.getByRole("button", { name: "保存系统设置" }).click();
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    const saved = response.request().postDataJSON().integrations.sms.config;
    assert.equal(saved.service, "tg");
    assert.equal(saved.apiKey, "fixture-unsaved-sms-key");
    assert.equal(saved.routes[0].country, "7");
    assert.equal(saved.routes[0].maxPrice, "0.25");
    await expect(form.getByLabel(/^SMSBower API Key/)).toHaveValue("");
    await form.getByLabel("短信供应商 ID", { exact: true }).fill("luban");
    await form.locator("textarea").nth(1).fill("{invalid-json");
    await form.getByLabel("短信供应商 ID", { exact: true }).fill("smsbower");
    await form.getByRole("button", { name: /^(查询价格|刷新价格)$/ }).click();
    await expect(prices).toBeVisible();
    // 必须产生一次选择变更，才能验证损坏的 JSON 配置仍会明确报错。
    await prices.click();
    await expect(form.getByRole("alert")).toContainText("短信配置必须是有效的 JSON 对象");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});
