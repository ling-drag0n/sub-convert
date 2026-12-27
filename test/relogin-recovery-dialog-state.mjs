import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createReloginDialogs } from "../web/src/studio/controllers/relogin-dialogs.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

test("测活修复的密码 + 2FA 方式保留收件箱地址", async (t) => {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const submitted = [];
  const dialogs = createReloginDialogs({
    elements,
    lifecycle,
    parseRecoveryCandidate: (value) => {
      submitted.push(value);
      return { email: value.state.email, inboxUrl: value.inboxUrl };
    },
  });
  t.after(() => {
    dialogs.dispose();
    lifecycle.dispose();
    dom.window.close();
  });

  const result = dialogs.showRecoveryDialog({
    candidate: { uid: "recovery-user", email: "recovery@example.test" },
  });
  assert.equal(elements.probeRecoveryInboxField.hidden, false);
  elements.probeRecoveryPassword.value = "fixture-password";
  elements.probeRecoveryMfa.value = "JBSWY3DPEHPK3PXP";
  elements.probeRecoveryInbox.value = "https://mail.fixture.test/inbox";
  elements.probeRecoveryForm.dispatchEvent(new dom.window.Event("submit", {
    bubbles: true,
    cancelable: true,
  }));

  assert.deepEqual((await result).inboxUrl, "https://mail.fixture.test/inbox");
  assert.equal(submitted[0].mode, "password_2fa");
  assert.equal(submitted[0].inboxUrl, "https://mail.fixture.test/inbox");
});
