import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import { createReloginController } from "../web/src/studio/controllers/relogin-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

function createFixture() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const controller = createReloginController({
    root,
    elements,
    lifecycle,
    accounts,
    operations: {
      isBusy: () => false,
      assertMutationAllowed: () => true,
      setReloginActive: () => {},
      registerAbortController: () => () => {},
    },
    downloads: { downloadJson: () => {}, copyText: async () => {} },
    notify: () => {},
    renderIcons: () => {},
  });
  return {
    dom,
    root,
    elements,
    controller,
    dispose() {
      controller.dispose();
      accounts.dispose();
      lifecycle.dispose();
      dom.window.close();
    },
  };
}

const cases = [
  {
    name: "密码 + 2FA + 取件地址",
    line: "alice987654@example.test----fixture-password----JBSWY3DPEHPK3PXP----https://icloud-api.top/s/ABC1234567890123/alice987654%40example.test",
    mode: "password_2fa",
  },
  {
    name: "密码 + 取件地址",
    line: "alice987654@example.test----fixture-password----https://icloud-api.top/s/ABC1234567890123/alice987654%40example.test",
    mode: "password",
  },
  {
    name: "邮箱 + 取件地址",
    line: "alice987654@example.test----https://icloud-api.top/s/ABC1234567890123/alice987654%40example.test",
    mode: "email_otp",
  },
];

for (const item of cases) {
  test(`自动模式不把${item.name}误报为模式冲突`, async (t) => {
    const fixture = createFixture();
    t.after(() => fixture.dispose());

    await fixture.controller.importFiles([{
      name: "fixture-relogin.txt",
      text: async () => item.line,
    }]);

    const state = fixture.controller.store.get();
    assert.equal(state.issues.length, 0);
    assert.equal(state.candidates.length, 1);
    assert.equal(state.candidates[0].authMode, item.mode);
    assert.equal(fixture.elements.startRelogin.disabled, false);
    assert.doesNotMatch(fixture.elements.reloginRows.textContent, /模式冲突|登录方式冲突/);
    assert.doesNotMatch(fixture.elements.reloginModeHint.textContent, /冲突/);
  });
}
