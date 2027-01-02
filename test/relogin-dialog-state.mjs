import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createReloginDialogs } from "../web/src/studio/controllers/relogin-dialogs.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

function setup() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const calls = [];
  for (const dialog of root.querySelectorAll("dialog")) {
    dialog.show = () => {
      calls.push({ id: dialog.id, method: "show" });
      dialog.setAttribute("open", "");
    };
    dialog.showModal = () => {
      calls.push({ id: dialog.id, method: "showModal" });
      dialog.setAttribute("open", "");
    };
    dialog.close = () => {
      calls.push({ id: dialog.id, method: "close" });
      dialog.removeAttribute("open");
    };
  }
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const dismissals = [];
  const dialogs = createReloginDialogs({
    elements,
    lifecycle,
    onChallengeDismiss: (uid, fields) => dismissals.push({ uid, fields }),
  });
  return {
    dom,
    root,
    elements,
    dialogs,
    calls,
    dismissals,
    cleanup() {
      dialogs.dispose();
      lifecycle.dispose();
      dom.window.close();
    },
  };
}

function settledWithin(promise, timeout = 30) {
  return Promise.race([
    promise.then(value => ({ settled: true, value })),
    new Promise(resolve => setTimeout(() => resolve({ settled: false }), timeout)),
  ]);
}

test("邮箱验证码弹窗使用模态定位，收起不取消 challenge，行内提交仍能完成", async () => {
  const fixture = setup();
  const candidate = { uid: "email-dialog-user", email: "email@example.test" };
  try {
    const pending = fixture.dialogs.showEmailCodeDialog(candidate, {
      id: "email-challenge",
      type: "email_otp",
      expires_in: 60,
    });
    assert.deepEqual(fixture.calls.at(-1), {
      id: "relogin-email-code-dialog",
      method: "showModal",
    });
    const dismiss = fixture.root.querySelector("#dismiss-relogin-email-code");
    assert.ok(dismiss, "邮箱挑战必须提供‘在账号行填写’入口");
    fixture.elements.reloginEmailCodeInput.value = "123456";
    fixture.elements.reloginEmailCodeInput.dispatchEvent(
      new fixture.dom.window.Event("input", { bubbles: true }),
    );
    dismiss.click();
    assert.equal(fixture.elements.reloginEmailCodeDialog.open, false);
    assert.equal(fixture.calls.at(-1).method, "close");
    assert.deepEqual(fixture.dismissals, [{
      uid: candidate.uid,
      fields: { emailCode: "123456" },
    }]);
    assert.deepEqual(await settledWithin(pending), { settled: false });

    assert.deepEqual(fixture.dialogs.submitEmailCode("123456"), { ok: true });
    assert.deepEqual(await pending, "123456");
  } finally {
    fixture.cleanup();
  }
});

test("邮箱表单提交阻止原生 dialog 关闭，取消按钮才结束 challenge", async () => {
  const fixture = setup();
  try {
    const pending = fixture.dialogs.showEmailCodeDialog(
      { uid: "email-form-user", email: "form@example.test" },
      { id: "email-form-challenge", type: "email_otp", expires_in: 60 },
    );
    const form = fixture.root.querySelector("#relogin-email-code-dialog form");
    const input = fixture.elements.reloginEmailCodeInput;
    input.value = "123";
    input.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
    const invalidSubmit = new fixture.dom.window.Event("submit", {
      bubbles: true,
      cancelable: true,
    });
    form.dispatchEvent(invalidSubmit);
    assert.equal(invalidSubmit.defaultPrevented, true);
    assert.equal(fixture.elements.reloginEmailCodeDialog.open, true);
    assert.match(fixture.elements.reloginEmailCodeError.textContent, /6 位邮箱验证码/);

    input.value = "654321";
    input.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
    const submitEvent = new fixture.dom.window.Event("submit", {
      bubbles: true,
      cancelable: true,
    });
    form.dispatchEvent(submitEvent);
    assert.equal(submitEvent.defaultPrevented, true);
    assert.deepEqual(await pending, "654321");
    assert.deepEqual(fixture.dialogs.submitEmailCode("654321"), {
      ok: false,
      message: "当前没有等待中的邮箱验证码",
    });

    const canceled = fixture.dialogs.showEmailCodeDialog(
      { uid: "email-cancel-user", email: "cancel@example.test" },
      { id: "email-cancel-challenge", type: "email_otp", expires_in: 60 },
    );
    fixture.root.querySelector("#cancel-relogin-email-code").click();
    assert.deepEqual(await canceled, null);
    assert.equal(fixture.calls.at(-1).method, "close");
  } finally {
    fixture.cleanup();
  }
});

test("邮箱和手机号按 Escape 只收起模态窗口并保留同一 challenge", async () => {
  const fixture = setup();
  const emailCandidate = { uid: "email-escape-user", email: "escape@example.test" };
  const phoneCandidate = { uid: "phone-escape-user", email: "phone-escape@example.test" };
  try {
    const emailPending = fixture.dialogs.showEmailCodeDialog(emailCandidate, {
      id: "email-escape-challenge",
      type: "email_otp",
      expires_in: 60,
    });
    const emailEvent = new fixture.dom.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fixture.elements.reloginEmailCodeDialog.dispatchEvent(emailEvent);
    assert.equal(emailEvent.defaultPrevented, true);
    assert.equal(fixture.elements.reloginEmailCodeDialog.open, false);
    assert.equal(fixture.calls.at(-1).method, "close");
    assert.deepEqual(await settledWithin(emailPending), { settled: false });
    assert.deepEqual(fixture.dialogs.submitEmailCode("112233"), { ok: true });
    assert.deepEqual(await emailPending, "112233");

    const phonePending = fixture.dialogs.showPhoneDialog(phoneCandidate, {
      id: "phone-escape-challenge",
      type: "phone_otp",
      expires_in: 60,
      channel: "sms",
    });
    const phoneEvent = new fixture.dom.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fixture.elements.reloginPhoneDialog.dispatchEvent(phoneEvent);
    assert.equal(phoneEvent.defaultPrevented, true);
    assert.equal(fixture.elements.reloginPhoneDialog.open, false);
    assert.equal(fixture.calls.at(-1).method, "close");
    assert.deepEqual(await settledWithin(phonePending), { settled: false });
    assert.deepEqual(fixture.dialogs.submitPhoneFromRow({ phone_code: "445566" }), { ok: true });
    assert.deepEqual(await phonePending, { phone_code: "445566" });
  } finally {
    fixture.cleanup();
  }
});

test("手机号弹窗收起保留手机号挑战，行内提交同一 promise；取消才结束", async () => {
  const fixture = setup();
  const candidate = { uid: "phone-dialog-user", email: "phone@example.test" };
  try {
    const pending = fixture.dialogs.showPhoneDialog(candidate, {
      id: "phone-challenge",
      type: "phone_number",
      expires_in: 60,
      channels: ["sms", "whatsapp"],
      channel: "sms",
    });
    assert.deepEqual(fixture.calls.at(-1), {
      id: "relogin-phone-dialog",
      method: "showModal",
    });
    const number = fixture.elements.reloginPhoneNumberInput;
    number.value = "+12025550123";
    number.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
    fixture.root.querySelector("#dismiss-relogin-phone").click();
    assert.deepEqual(fixture.dismissals, [{
      uid: candidate.uid,
      fields: { phoneNumber: "+12025550123", phoneChannel: "sms", phoneCode: "" },
    }]);
    assert.deepEqual(await settledWithin(pending), { settled: false });
    assert.deepEqual(
      fixture.dialogs.submitPhoneFromRow({
        phone_number: "+12025550123",
        channel: "sms",
      }),
      { ok: true },
    );
    assert.deepEqual(await pending, {
      phone_number: "+12025550123",
      channel: "sms",
    });

    const canceled = fixture.dialogs.showPhoneDialog(candidate, {
      id: "phone-cancel-challenge",
      type: "phone_otp",
      expires_in: 60,
      channel: "sms",
    });
    fixture.elements.reloginPhoneCodeInput.value = "123456";
    fixture.root.querySelector("#cancel-relogin-phone").click();
    assert.deepEqual(await canceled, null);
  } finally {
    fixture.cleanup();
  }
});
