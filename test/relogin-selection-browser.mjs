import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { installSessionCookie } from "./helpers/database-fixture.mjs";
import { assertReadableText } from "./helpers/ui-contrast.mjs";

const EMAIL = "selection-oauth@example.test";
const ACCESS_TOKEN = "fixture-selection-oauth-at";
const WEB_EMAIL = "selection-web@example.test";
const FAILED_EMAIL = "selection-failed@example.test";

const fixture = await createAdminFixture({ authorizationProxy: true });
const client = fixture.client();
let browser;
let context;
let page;
const externalRequests = [];

try {
  assert.equal((await client.login()).status, 200);
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
    timezoneId: "Asia/Hong_Kong",
  });
  context.setDefaultTimeout(10_000);
  await installSessionCookie(context, client, fixture.baseUrl);
  page = await context.newPage();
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
    if (body.action !== "start") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "cancelled" }),
      });
      return;
    }
    if (body.email === FAILED_EMAIL) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "fixture relogin failed" }),
      });
      return;
    }
    if (body.email === WEB_EMAIL) {
      const accessToken = "fixture-selection-web-at";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "completed",
          job_id: "selection-web-job",
          authorization_mode: "web",
          credential: { email: WEB_EMAIL, access_token: accessToken },
          web_session: {
            type: "chatgpt-web-session",
            version: 1,
            authorization_mode: "web",
            session: {
              user: { email: WEB_EMAIL },
              accessToken,
            },
            cookies: [{ name: "session-token.1", value: "fixture-selection-web-cookie" }],
            credentials: { access_token: accessToken },
            workspaces: [],
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "completed",
        job_id: "selection-oauth-job",
        authorization_mode: "oauth",
        credential: {
          email: EMAIL,
          access_token: ACCESS_TOKEN,
          refresh_token: "fixture-selection-oauth-rt",
          id_token: "fixture-selection-oauth-id",
        },
      }),
    });
  });

  await page.goto(fixture.baseUrl, { waitUntil: "networkidle" });
  await page.locator('[data-view="relogin"]').click();
  await page.locator("#relogin-authorization-picker [data-authorization-mode='oauth']").click();
  await page.locator("#relogin-input").fill(JSON.stringify({
    email: EMAIL,
    password: "FIXTURE_PASSWORD",
    totp_secret: "JBSWY3DPEHPK3PXP",
  }));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();

  const row = page.locator("#relogin-rows tr").filter({ hasText: EMAIL });
  await expect(row).toHaveCount(1);
  await expect(row.locator(".relogin-row-selection")).toHaveCount(1);
  await expect(row.locator(".relogin-row-selection")).toContainText("选择");
  await expect(row.locator("[data-relogin-select]")).toHaveCount(1);
  await expect(row.locator("[data-relogin-select]")).toHaveAttribute(
    "aria-label",
    `选择 ${EMAIL}`,
  );
  await expect(row.locator("[data-probe-select]")).toHaveCount(0);
  await expect(row.locator("[data-relogin-result-select]")).toHaveCount(0);
  await expect(page.locator("#relogin-copy-select-all")).toHaveCount(0);
  await expect(page.locator("#relogin-probe-select-all")).toHaveCount(0);

  const select = row.locator("[data-relogin-select]");
  await expect(page.locator("#copy-relogin-session")).toBeDisabled();
  await expect(page.locator("#copy-relogin-at")).toBeDisabled();
  await expect(page.locator("#probe-relogin-selected")).toBeDisabled();
  await select.check();
  await expect(select).toBeChecked();
  assert.equal(
    await row.locator("[data-relogin-select]").evaluate(element => element === document.activeElement),
    true,
    "切换统一选择后键盘焦点不应丢失",
  );
  await expect(page.locator("#copy-relogin-session")).toBeDisabled();
  await expect(page.locator("#copy-relogin-at")).toBeEnabled();
  await expect(page.locator("#probe-relogin-selected")).toBeEnabled();

  const selectAll = page.locator("#relogin-select-all");
  await expect(selectAll).toHaveAttribute("aria-label", "全选账号");
  await expect(page.locator(".relogin-selection")).toContainText("全选账号");
  await select.uncheck();
  await expect(selectAll).not.toBeChecked();
  await selectAll.check();
  await expect(select).toBeChecked();
  await expect(selectAll).toBeChecked();

  for (const theme of ["light", "dark"]) {
    if (await page.locator("html").getAttribute("data-theme") !== theme) {
      await page.locator("#toggle-theme").click();
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const metrics = await row.evaluate(element => {
      const label = element.querySelector(".relogin-row-selection");
      const input = element.querySelector("[data-relogin-select]");
      const labelStyle = getComputedStyle(label);
      const inputStyle = getComputedStyle(input);
      return {
        labelColor: labelStyle.color,
        labelDisplay: labelStyle.display,
        labelAlignItems: labelStyle.alignItems,
        inputWidth: inputStyle.width,
        inputHeight: inputStyle.height,
        accentColor: inputStyle.accentColor,
      };
    });
    // inline-flex 作为 account-cell 的 flex 子项时，计算值会被 blockify 为 flex。
    assert.equal(metrics.labelDisplay, "flex");
    assert.equal(metrics.labelAlignItems, "center");
    assert.notEqual(metrics.labelColor, "rgba(0, 0, 0, 0)");
    assert.equal(metrics.inputWidth, "16px");
    assert.equal(metrics.inputHeight, "16px");
    assert.notEqual(metrics.accentColor, "auto");
    await assertReadableText(page, [".relogin-row-selection", ".relogin-selection"]);
  }

  await page.setViewportSize({ width: 360, height: 740 });
  await row.scrollIntoViewIfNeeded();
  await expect(row.locator(".relogin-row-selection")).toBeVisible();
  await expect(row.locator("[data-relogin-select]")).toBeVisible();
  const mobileLayout = await row.evaluate(element => {
    const labels = [...element.querySelectorAll(".relogin-row-selection")]
      .map(label => label.getBoundingClientRect());
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      selectionCount: labels.length,
    };
  });
  assert.ok(mobileLayout.pageWidth <= mobileLayout.viewportWidth + 1, "选择项导致移动端页面横向溢出");
  assert.equal(mobileLayout.selectionCount, 1, "每个账号只能有一个统一选择框");
  await page.setViewportSize({ width: 1440, height: 1000 });

  // 清空会将授权目标恢复为 OAuth，必须在清空之后选择 Web。
  await page.locator("#clear-relogin").click();
  await page.locator("#relogin-authorization-picker [data-authorization-mode='web']").click();
  await page.locator("#relogin-input").fill([
    JSON.stringify({ email: WEB_EMAIL, password: "FIXTURE_PASSWORD", totp_secret: "JBSWY3DPEHPK3PXP" }),
    JSON.stringify({ email: FAILED_EMAIL, password: "FIXTURE_PASSWORD", totp_secret: "JBSWY3DPEHPK3PXP" }),
  ].join("\n"));
  await page.locator("#start-relogin").click();
  await expect(page.locator("#relogin-dialog")).toBeVisible();
  await page.locator("#confirm-relogin").click();

  const webRow = page.locator("#relogin-rows tr").filter({ hasText: WEB_EMAIL });
  const failedRow = page.locator("#relogin-rows tr").filter({ hasText: FAILED_EMAIL });
  await expect(webRow).toHaveCount(1);
  await expect(failedRow).toHaveCount(1);
  await expect(webRow).toContainText("Web Session、Cookie 与会话信息已保存", { timeout: 15_000 });
  await expect(failedRow).toContainText("失败", { timeout: 15_000 });
  await expect(webRow.locator(".relogin-row-selection")).toHaveCount(1);
  await expect(webRow.locator(".relogin-row-selection")).toContainText("选择");
  await expect(webRow.locator("[data-relogin-select]")).toHaveAttribute(
    "aria-label",
    `选择 ${WEB_EMAIL}`,
  );
  await expect(webRow.locator("[data-probe-select]")).toHaveCount(0);
  await expect(webRow.locator("[data-relogin-result-select]")).toHaveCount(0);
  await expect(failedRow.locator(".relogin-row-selection")).toHaveCount(0);
  await expect(failedRow.locator("[data-relogin-select]")).toHaveCount(0);
  const finalSelectAll = page.locator("#relogin-select-all");
  await expect(finalSelectAll).toBeEnabled();
  await finalSelectAll.check();
  await expect(webRow.locator("[data-relogin-select]")).toBeChecked();
  await expect(finalSelectAll).toBeChecked();

  assert.deepEqual(externalRequests, []);
  console.log(JSON.stringify({
    status: "passed",
    rowCheckboxes: 1,
    labels: ["选择"],
    toolbarLabels: ["全选账号"],
    unifiedSelection: true,
    webRowCheckboxes: 1,
    failedRowCheckboxes: 0,
    themes: ["light", "dark"],
    mobileWidth: 360,
    externalRequests: externalRequests.length,
  }, null, 2));
} finally {
  await browser?.close();
  await fixture.close();
}
