import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createEmailTokenController } from "../web/src/studio/controllers/email-token-controller.mjs";
import { createMfaController } from "../web/src/studio/controllers/mfa-controller.mjs";
import { createSplitController } from "../web/src/studio/controllers/split-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { createWorkspaceOperations } from "../web/src/studio/core/operations.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

test("邮箱 Token 延迟导入在 clear 后不会回写", async () => {
  const fixture = createFixture();
  const pending = deferred();
  const importPromise = fixture.email.importFiles([{
    name: "delayed.json",
    text: () => pending.promise
  }]);

  await nextTurn();
  fixture.email.clear();
  pending.resolve(credential("stale@example.test"));
  await importPromise;

  assert.equal(fixture.elements.emailTokenOutput.value, "");
  assert.equal(fixture.elements.emailTokenHeadingStatus.textContent, "等待账号");
  assert.equal(fixture.notifications.some(([message]) => String(message).includes("已读取")), false);
  fixture.dispose();
});

test("MFA 延迟本地导入在 dispose 后不会回写或通知", async () => {
  const fixture = createFixture();
  const pending = deferred();
  Object.defineProperty(fixture.elements.localMfaFileInput, "files", {
    configurable: true,
    value: [{ name: "delayed-mfa.json", text: () => pending.promise }]
  });
  fixture.elements.localMfaFileInput.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );

  await nextTurn();
  fixture.mfa.dispose();
  pending.resolve(JSON.stringify({
    accounts: [{ email: "stale@example.test", secret: "JBSWY3DPEHPK3PXP" }]
  }));
  await nextTurn();
  await nextTurn();

  assert.equal(fixture.elements.localMfaResults.innerHTML, "");
  assert.equal(fixture.notifications.length, 0);
  fixture.dispose();
});

test("MFA 旧在线请求的失败不会覆盖新请求结果", async () => {
  const fixture = createFixture();
  const originalFetch = globalThis.fetch;
  const oldRequest = deferred();
  let lookupCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    if (url === "/api/bootstrap") return jsonResponse({
      identity: { kind: "guest", id: "guest-fixture", scope: "guest:guest-fixture" },
      csrf: "fixture-csrf",
      modules: { authorization: true, account_setup: true },
      limits: {},
      features: {},
    });
    if (url === "/api/v1/mfa/lookup") {
      lookupCalls += 1;
      if (lookupCalls === 1) return oldRequest.promise;
      return jsonResponse({
        email: "new@example.test",
        code: "123456",
        remainingSeconds: 20,
        platform: "fixture"
      });
    }
    throw new Error(`unexpected fixture URL: ${url}`);
  };

  try {
    const oldQuery = fixture.mfa.queryOnline({ emails: ["old@example.test"] });
    await waitFor(() => lookupCalls === 1);
    const newQuery = fixture.mfa.queryOnline({ emails: ["new@example.test"] });
    await waitFor(() => lookupCalls === 2);
    oldRequest.reject(new Error("旧请求网络失败"));
    await Promise.all([oldQuery, newQuery]);

    assert.match(fixture.elements.mfaOnlineStatus.textContent, /已查询 1 个邮箱/);
    assert.match(fixture.elements.mfaOnlineResults.textContent, /new@example\.test/);
    assert.doesNotMatch(fixture.elements.mfaOnlineStatus.textContent, /旧请求网络失败/);
    assert.equal(fixture.notifications.some(([message]) => String(message).includes("旧请求网络失败")), false);
  } finally {
    globalThis.fetch = originalFetch;
    fixture.dispose();
  }
});

test("邮箱 Token 导入会同步重置 masked 状态与复选框", async () => {
  const fixture = createFixture();
  fixture.elements.emailTokenMaskPreview.checked = false;
  fixture.elements.emailTokenMaskPreview.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );
  await fixture.email.importFiles([{
    name: "tokens.json",
    text: async () => credential("fresh@example.test")
  }]);

  assert.equal(fixture.elements.emailTokenMaskPreview.checked, true);
  assert.match(fixture.elements.emailTokenOutput.value, /\*{16}/);
  fixture.dispose();
});

test("拆分页独立更新自己的账号参与导出摘要", () => {
  const fixture = createFixture();
  fixture.accounts.replace([
    {
      uid: "openai:one",
      email: "one@example.test",
      provider: "openai",
      accountType: "oauth",
      accessToken: "access-one"
    },
    {
      uid: "openai:two",
      email: "two@example.test",
      provider: "openai",
      accountType: "oauth",
      accessToken: "access-two"
    }
  ]);

  assert.equal(fixture.elements.splitHeadingStatus.textContent, "2 个账号参与导出");
  fixture.accounts.clear();
  assert.equal(fixture.elements.splitHeadingStatus.textContent, "0 个账号参与导出");
  fixture.dispose();
});

function createFixture() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notifications = [];
  const notify = (...args) => notifications.push(args);
  const operations = createWorkspaceOperations({ notify });
  const downloads = {
    copyText: async () => {},
    downloadText: () => {},
    downloadZip: () => {}
  };
  const email = createEmailTokenController({
    root,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify
  });
  const mfa = createMfaController({
    root,
    elements,
    lifecycle,
    operations,
    downloads,
    notify
  });
  const split = createSplitController({
    root,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify
  });
  return {
    dom,
    root,
    elements,
    accounts,
    operations,
    email,
    mfa,
    split,
    notifications,
    dispose() {
      email.dispose();
      mfa.dispose();
      split.dispose();
      lifecycle.dispose();
      accounts.dispose();
      operations.dispose();
      dom.window.close();
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function credential(email) {
  return JSON.stringify({
    user: { email },
    account: { id: `account-${email}`, planType: "plus" },
    accessToken: "fixture-access-token",
    refreshToken: "fixture-refresh-token",
    expires: "2027-01-01T00:00:00.000Z"
  });
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
    clone() {
      return this;
    }
  };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await nextTurn();
  }
  throw new Error("等待测试请求启动超时");
}
