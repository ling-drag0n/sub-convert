import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createReloginDialogs } from "../web/src/studio/controllers/relogin-dialogs.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

function createControlledLifecycle() {
  const intervals = new Map();
  const listeners = new Set();
  const cleanups = new Set();
  let nextId = 0;
  let disposed = false;
  let tickCount = 0;

  const scope = {
    get disposed() {
      return disposed;
    },
    interval(callback, delay) {
      if (disposed) throw new Error("生命周期已销毁");
      const id = ++nextId;
      intervals.set(id, { callback, delay });
      return () => intervals.delete(id);
    },
    listen(target, type, listener, options = {}) {
      if (disposed) throw new Error("生命周期已销毁");
      target.addEventListener(type, listener, options);
      const remove = () => {
        if (!listeners.delete(remove)) return;
        target.removeEventListener(type, listener, options);
      };
      listeners.add(remove);
      return remove;
    },
    addCleanup(cleanup) {
      if (disposed) throw new Error("生命周期已销毁");
      cleanups.add(cleanup);
      return () => cleanups.delete(cleanup);
    },
    createScope() {
      if (disposed) throw new Error("生命周期已销毁");
      return scope;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const remove of [...listeners]) remove();
      for (const cleanup of [...cleanups].reverse()) cleanup();
      cleanups.clear();
      intervals.clear();
    },
    tick() {
      for (const { callback } of [...intervals.values()]) {
        tickCount += 1;
        callback();
      }
    },
    activeIntervals() {
      return intervals.size;
    },
    get tickCount() {
      return tickCount;
    }
  };
  return scope;
}

function setup() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  for (const dialog of root.querySelectorAll("dialog")) {
    dialog.show = () => dialog.setAttribute("open", "");
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => dialog.removeAttribute("open");
  }

  const elements = collectWorkspaceElements(root);
  const lifecycle = createControlledLifecycle();
  const dialogs = createReloginDialogs({ elements, lifecycle });
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;

  return {
    dom,
    root,
    elements,
    lifecycle,
    dialogs,
    advance(milliseconds) {
      now += milliseconds;
      lifecycle.tick();
    },
    cleanup() {
      dialogs.dispose();
      lifecycle.dispose();
      Date.now = originalNow;
      dom.window.close();
    }
  };
}

function emailChallenge(fixture, expiresIn = 1) {
  return fixture.dialogs.showEmailCodeDialog(
    { uid: "email-expiry-user", email: "email@example.test" },
    { id: "email-expiry-challenge", type: "email_otp", expires_in: expiresIn }
  );
}

function phoneChallenge(fixture, type, expiresIn = 1) {
  return fixture.dialogs.showPhoneDialog(
    { uid: `phone-${type}-user`, email: "phone@example.test" },
    {
      id: `phone-${type}-challenge`,
      type,
      expires_in: expiresIn,
      channels: ["sms"],
      channel: "sms"
    }
  );
}

async function assertChallengeExpired(pending) {
  await assert.rejects(pending, error => {
    assert.equal(error?.code, "challenge_expired");
    assert.notEqual(error?.name, "AbortError");
    return true;
  });
}

for (const [type, start] of [
  ["email_otp", fixture => emailChallenge(fixture)],
  ["phone_number", fixture => phoneChallenge(fixture, "phone_number")],
  ["phone_otp", fixture => phoneChallenge(fixture, "phone_otp")]
]) {
  test(`${type} 自然到期拒绝 challenge_expired 而不是 AbortError`, async t => {
    const fixture = setup();
    t.after(() => fixture.cleanup());

    const pending = start(fixture);
    fixture.advance(1000);

    await assertChallengeExpired(pending);
    assert.equal(fixture.lifecycle.activeIntervals(), 0);
  });
}

test("显式取消邮箱或手机号挑战 resolve null", async t => {
  const fixture = setup();
  t.after(() => fixture.cleanup());

  const emailPending = emailChallenge(fixture, 30);
  fixture.root.querySelector("#cancel-relogin-email-code").click();
  assert.equal(await emailPending, null);

  const phonePending = phoneChallenge(fixture, "phone_otp", 30);
  fixture.root.querySelector("#cancel-relogin-phone").click();
  assert.equal(await phonePending, null);
});

test("收起邮箱弹窗保留同一 pending，deadline 继续倒计时", async t => {
  const fixture = setup();
  t.after(() => fixture.cleanup());

  const pending = emailChallenge(fixture, 3);
  fixture.root.querySelector("#dismiss-relogin-email-code").click();
  assert.equal(fixture.elements.reloginEmailCodeDialog.open, false);
  assert.equal(fixture.lifecycle.activeIntervals(), 1);

  fixture.advance(1000);
  assert.equal(fixture.elements.reloginEmailCodeExpiry.textContent, "2 秒");
  fixture.advance(1000);
  assert.equal(fixture.elements.reloginEmailCodeExpiry.textContent, "1 秒");
  await assertChallengeExpiredAfterAdvance(fixture, pending);
});

test("Escape 收起手机号弹窗不重置 deadline，pending 仍可在行内提交", async t => {
  const fixture = setup();
  t.after(() => fixture.cleanup());

  const pending = phoneChallenge(fixture, "phone_otp", 3);
  const event = new fixture.dom.window.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true
  });
  fixture.elements.reloginPhoneDialog.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(fixture.elements.reloginPhoneDialog.open, false);
  assert.equal(fixture.lifecycle.activeIntervals(), 1);

  fixture.advance(1000);
  assert.equal(fixture.elements.reloginPhoneExpiry.textContent, "2 秒");
  assert.deepEqual(fixture.dialogs.submitPhoneFromRow({ phone_code: "123456" }), { ok: true });
  assert.deepEqual(await pending, { phone_code: "123456" });
  assert.equal(fixture.lifecycle.activeIntervals(), 0);
});

async function assertChallengeExpiredAfterAdvance(fixture, pending) {
  fixture.advance(1000);
  await assertChallengeExpired(pending);
  assert.equal(fixture.lifecycle.activeIntervals(), 0);
}

test("提交停止验证码时钟且 promise 只 settle 一次", async t => {
  const fixture = setup();
  t.after(() => fixture.cleanup());

  const pending = emailChallenge(fixture, 30);
  let settleCount = 0;
  pending.then(
    () => { settleCount += 1; },
    () => { settleCount += 1; }
  );
  assert.deepEqual(fixture.dialogs.submitEmailCode("654321"), { ok: true });
  assert.equal(fixture.lifecycle.activeIntervals(), 0);
  assert.equal(await pending, "654321");
  fixture.dialogs.closeEmailCodeDialog(null);
  await Promise.resolve();
  assert.equal(settleCount, 1);
});

test("dispose 清理挑战时钟且后续 clock tick 不再泄漏", async t => {
  const fixture = setup();
  t.after(() => fixture.cleanup());

  const pending = emailChallenge(fixture, 30);
  pending.catch(() => {});
  const ticksBeforeDispose = fixture.lifecycle.tickCount;
  fixture.dialogs.dispose();
  assert.equal(fixture.lifecycle.activeIntervals(), 0);
  fixture.advance(60_000);
  assert.equal(fixture.lifecycle.tickCount, ticksBeforeDispose);
});
