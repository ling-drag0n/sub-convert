import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createReloginDialogs } from "../web/src/studio/controllers/relogin-dialogs.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

function createFixture(options = {}) {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const dialogs = createReloginDialogs({ elements, lifecycle, ...options });
  return {
    dom,
    root,
    elements,
    lifecycle,
    dialogs,
    cleanup() {
      dialogs.dispose();
      lifecycle.dispose();
      dom.window.close();
    },
  };
}

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

test("测活修复的密码 + 2FA 方式保留收件箱地址", async (t) => {
  const submitted = [];
  const fixture = createFixture({
    parseRecoveryCandidate: (value) => {
      submitted.push(value);
      return { email: value.state.email, inboxUrl: value.inboxUrl };
    },
  });
  const { dom, elements, dialogs } = fixture;
  t.after(() => fixture.cleanup());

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

test("测活修复窗口自然到期拒绝 challenge_expired 并清理 owner", async (t) => {
  const fixture = createFixture();
  const { dialogs } = fixture;
  t.after(() => fixture.cleanup());

  const pending = dialogs.showRecoveryDialog({
    candidate: { uid: "expiry-user", email: "expiry@example.test" },
    deadline: Date.now() + 10,
  });

  await assert.rejects(pending, error => {
    assert.equal(error?.code, "challenge_expired");
    assert.notEqual(error?.name, "AbortError");
    return true;
  });
  assert.equal(dialogs.getRecoveryState(), undefined);
  assert.equal(dialogs.ownerUid, "");
});

test("测活修复显式取消仍 resolve null 并清理 owner", async (t) => {
  const fixture = createFixture();
  const { dialogs, elements } = fixture;
  t.after(() => fixture.cleanup());

  const pending = dialogs.showRecoveryDialog({
    candidate: { uid: "cancel-user", email: "cancel@example.test" },
    deadline: Date.now() + 1_000,
  });
  elements.cancelProbeRecovery.click();

  assert.equal(await pending, null);
  assert.equal(dialogs.getRecoveryState(), undefined);
  assert.equal(dialogs.ownerUid, "");
});

test("测活修复 Abort 仍 resolve null 并移除 abort listener", async (t) => {
  const fixture = createFixture();
  const { dialogs } = fixture;
  t.after(() => fixture.cleanup());

  const controller = new AbortController();
  const pending = dialogs.showRecoveryDialog({
    candidate: { uid: "abort-user", email: "abort@example.test" },
    signal: controller.signal,
    deadline: Date.now() + 1_000,
  });
  controller.abort();

  assert.equal(await pending, null);
  assert.equal(dialogs.getRecoveryState(), undefined);
  assert.equal(dialogs.ownerUid, "");
});

test("测活修复 dispose 仍 resolve null 并清理 owner", async (t) => {
  const fixture = createFixture();
  const { dialogs } = fixture;
  t.after(() => fixture.cleanup());

  const pending = dialogs.showRecoveryDialog({
    candidate: { uid: "dispose-user", email: "dispose@example.test" },
    deadline: Date.now() + 1_000,
  });
  dialogs.dispose();

  assert.equal(await pending, null);
  assert.equal(dialogs.getRecoveryState(), undefined);
  assert.equal(dialogs.ownerUid, "");
});

test("成功提交取消过期 timer、promise 只 settle 一次且旧 timer 不影响下一窗口", async (t) => {
  const fixture = createFixture({
    parseRecoveryCandidate: value => ({ email: value.state.email }),
  });
  const { dialogs, elements, dom } = fixture;
  t.after(() => fixture.cleanup());

  const pending = dialogs.showRecoveryDialog({
    candidate: { uid: "first-user", email: "first@example.test" },
    deadline: Date.now() + 20,
  });
  let settled = 0;
  pending.then(() => { settled += 1; }, () => { settled += 1; });
  elements.probeRecoveryForm.dispatchEvent(new dom.window.Event("submit", {
    bubbles: true,
    cancelable: true,
  }));

  assert.deepEqual(await pending, { email: "first@example.test" });
  await Promise.resolve();
  assert.equal(settled, 1);
  assert.equal(dialogs.getRecoveryState(), undefined);
  assert.equal(dialogs.ownerUid, "");
  const next = dialogs.showRecoveryDialog({
    candidate: { uid: "next-user", email: "next@example.test" },
    deadline: Date.now() + 150,
  });
  await wait(40);
  assert.equal(settled, 1);
  assert.equal(dialogs.ownerUid, "next-user");
  assert.deepEqual(dialogs.getRecoveryState(), {
    uid: "next-user",
    email: "next@example.test",
    accountId: "",
  });
  elements.cancelProbeRecovery.click();
  assert.equal(await next, null);
});
