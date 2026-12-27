import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createReloginDialogs } from "../web/src/studio/controllers/relogin-dialogs.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

test("手机号重试优先显示服务端原因并保持弹窗输入状态", async (t) => {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const dialogs = createReloginDialogs({ elements, lifecycle });
  const candidate = { uid: "phone-dialog-user", email: "phone@example.test" };

  t.after(() => {
    dialogs.dispose();
    lifecycle.dispose();
    dom.window.close();
  });

  const first = dialogs.showPhoneDialog(candidate, {
    id: "phone-challenge",
    type: "phone_number",
    expires_in: 60,
    channels: ["sms"],
    channel: "sms",
  });
  elements.reloginPhoneNumberInput.value = "+12025550123";
  elements.reloginPhoneNumberInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  elements.submitReloginPhone.click();
  assert.deepEqual(await first, { phone_number: "+12025550123", channel: "sms" });

  const retry = dialogs.showPhoneDialog(candidate, {
    id: "phone-challenge",
    type: "phone_number",
    reason: "invalid_number",
    message: "该手机号触发了风控，请更换手机号或稍后重试",
    expires_in: 60,
    channels: ["sms"],
    channel: "sms",
  });

  assert.equal(elements.reloginPhoneError.textContent, "该手机号触发了风控，请更换手机号或稍后重试");
  assert.equal(elements.reloginPhoneNumberInput.value, "+12025550123");
  assert.equal(elements.reloginPhoneNumberInput.disabled, false);
  assert.equal(elements.reloginPhoneDialog.getAttribute("aria-busy"), null);
  dialogs.closePhoneDialog(null);
  assert.equal(await retry, null);
});
