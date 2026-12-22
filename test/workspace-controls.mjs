import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { JSDOM } from "jsdom";
import test from "node:test";

import { createMfaController } from "../web/src/studio/controllers/mfa-controller.mjs";
import { createSplitController } from "../web/src/studio/controllers/split-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { createWorkspaceOperations } from "../web/src/studio/core/operations.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

const SECRET = "JBSWY3DPEHPK3PXP";
const MULTIBYTE_ENTRY = "账号二|GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("MFA 文本文件按钮、导入和复制全部使用当前多个 TOTP", async () => {
  const fixture = createFixture();
  let pickCalls = 0;
  fixture.elements.twoFaFileInput.click = () => {
    pickCalls += 1;
  };
  fixture.elements.pickTwoFaFile.click();
  assert.equal(pickCalls, 1);

  let copied = "";
  fixture.downloads.copyText = async value => {
    copied = value;
  };
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "codes.txt",
    text: async () => `${SECRET}\n${MULTIBYTE_ENTRY}`
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  await nextTurn();

  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 2);
  assert.equal(fixture.elements.twoFaInput.value, "");
  assert.equal(fixture.elements.twoFaFileInput.value, "");
  assert.equal(fixture.elements.copyAllTwoFa.disabled, false);
  fixture.elements.copyAllTwoFa.click();
  await nextTurn();
  assert.equal(copied.split("\n").length, 2);
  assert.match(copied, /^2FA 01\t\d{6}(?:\n|$)/);
  assert.match(copied, /账号二\t\d{6}/);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  await nextTurn();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 2);
  fixture.dispose();
});

test("复制全部失败时通知经过脱敏处理", async () => {
  const fixture = createFixture();
  fixture.elements.twoFaInput.value = SECRET;
  fixture.elements.generateTwoFa.click();
  fixture.downloads.copyText = async () => {
    throw new Error(`clipboard rejected ${SECRET} otpauth://totp/private`);
  };
  fixture.elements.copyAllTwoFa.click();
  await nextTurn();
  const [message, tone] = fixture.notifications.at(-1);
  assert.equal(tone, "danger");
  assert.doesNotMatch(String(message), new RegExp(SECRET));
  assert.doesNotMatch(String(message), /otpauth:\/\/totp\/private/);
  fixture.dispose();
});

test("MFA 生成结果在输入编辑后失效，延迟文件导入在新输入、clear、dispose 后不回写", async () => {
  const fixture = createFixture();
  fixture.elements.twoFaInput.value = SECRET;
  fixture.elements.generateTwoFa.click();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 1);

  fixture.elements.twoFaInput.value = "新的输入";
  fixture.elements.twoFaInput.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 0);
  assert.equal(fixture.elements.twoFaInputStatus.textContent, "待生成");

  const pending = deferred();
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "delayed.txt",
    text: () => pending.promise
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  fixture.elements.twoFaInput.value = SECRET;
  fixture.elements.twoFaInput.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
  pending.resolve(SECRET);
  await nextTurn();
  await nextTurn();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 0);

  const pendingAfterClear = deferred();
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "clear.txt",
    text: () => pendingAfterClear.promise
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  fixture.elements.clearTwoFa.click();
  pendingAfterClear.resolve(SECRET);
  await nextTurn();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 0);

  const pendingAfterNewImport = deferred();
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "old.txt",
    text: () => pendingAfterNewImport.promise
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "new.txt",
    text: async () => SECRET
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  await nextTurn();
  pendingAfterNewImport.resolve("账号旧|GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  await nextTurn();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 1);

  const pendingAfterDispose = deferred();
  setFiles(fixture.elements.twoFaFileInput, [{
    name: "dispose.txt",
    text: () => pendingAfterDispose.promise
  }]);
  fixture.elements.twoFaFileInput.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
  await nextTurn();
  fixture.mfa.dispose();
  pendingAfterDispose.resolve(SECRET);
  await nextTurn();
  assert.equal(fixture.elements.twoFaRows.querySelectorAll("tr").length, 1);
  fixture.dispose();
});

test("在线 MFA 输入后立即启用常用邮箱按钮", () => {
  const fixture = createFixture();
  assert.equal(fixture.elements.saveMfaFavorites.disabled, true);
  fixture.elements.mfaOnlineInput.value = "user@example.test";
  fixture.elements.mfaOnlineInput.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
  assert.equal(fixture.elements.saveMfaFavorites.disabled, false);
  fixture.dispose();
});

test("MFA 生成、编辑和本地账户变更即时发布侧栏统计", () => {
  const fixture = createFixture();
  fixture.elements.twoFaInput.value = SECRET;
  fixture.elements.generateTwoFa.click();
  assert.deepEqual(fixture.summaries.at(-1), { twoFaCount: 1, issueCount: 0 });
  fixture.elements.localMfaEmail.value = "local@example.test";
  fixture.elements.localMfaSecret.value = SECRET;
  fixture.elements.localMfaForm.dispatchEvent(new fixture.dom.window.Event("submit", {
    bubbles: true,
    cancelable: true
  }));
  assert.deepEqual(fixture.summaries.at(-1), { twoFaCount: 2, issueCount: 0 });
  fixture.elements.twoFaInput.value = "invalid secret";
  fixture.elements.twoFaInput.dispatchEvent(new fixture.dom.window.Event("input", { bubbles: true }));
  assert.deepEqual(fixture.summaries.at(-1), { twoFaCount: 1, issueCount: 0 });
  fixture.elements.generateTwoFa.click();
  assert.deepEqual(fixture.summaries.at(-1), { twoFaCount: 1, issueCount: 1 });
  fixture.elements.localMfaResults.querySelector('[data-local-mfa-action="remove"]').click();
  assert.deepEqual(fixture.summaries.at(-1), { twoFaCount: 0, issueCount: 1 });
  fixture.dispose();
});

test("拆分模式切换同步更新数量标签及输入语义", () => {
  const fixture = createFixture();
  assert.equal(fixture.elements.splitAmountLabel.textContent, "每份账号数");
  assert.equal(fixture.elements.splitAmount.getAttribute("aria-label"), "每份账号数");
  fixture.root.querySelector('[data-split-mode="parts"]').click();
  assert.equal(fixture.elements.splitAmountLabel.textContent, "输出文件份数");
  assert.equal(fixture.elements.splitAmount.getAttribute("aria-label"), "输出文件份数");
  fixture.root.querySelector('[data-split-mode="size"]').click();
  assert.equal(fixture.elements.splitAmountLabel.textContent, "每份账号数");
  fixture.dispose();
});

test("重登与测活并发使用可输入的正整数控件", () => {
  const fixture = createFixture();
  for (const [element, label] of [
    [fixture.elements.reloginConcurrency, "重登并发数"],
    [fixture.elements.reloginProbeConcurrency, "测活并发数"]
  ]) {
    assert.equal(element.type, "number");
    assert.equal(element.min, "1");
    assert.equal(element.step, "1");
    assert.equal(element.getAttribute("aria-label"), label);
    element.value = "8";
    assert.equal(element.value, "8");
  }
  fixture.dispose();
});

test("拆分导出遇到不兼容账号时只通知明确错误，不抛异常或静默丢账号", () => {
  const fixture = createFixture();
  fixture.accounts.replace([{
    uid: "openai:fixture",
    email: "fixture@example.test",
    provider: "openai",
    accountType: "oauth",
    accessToken: "fixture-access-token"
  }]);
  fixture.accounts.store.patch({ format: "claude-code" });
  assert.doesNotThrow(() => fixture.elements.downloadPackages.click());
  assert.equal(fixture.downloads.downloadZipCalls.length, 0);
  assert.equal(fixture.downloads.downloadTextCalls.length, 0);
  assert.match(
    fixture.notifications.map(([message]) => String(message)).join("\n"),
    /不兼容/
  );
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
  const summaries = [];
  const notify = (...args) => notifications.push(args);
  const operations = createWorkspaceOperations({ notify });
  const downloads = {
    copyText: async () => {},
    downloadTextCalls: [],
    downloadZipCalls: [],
    downloadText(value, name) {
      this.downloadTextCalls.push({ value, name });
    },
    downloadZip(value, name) {
      this.downloadZipCalls.push({ value, name });
    }
  };
  const mfa = createMfaController({
    root,
    elements,
    lifecycle,
    operations,
    downloads,
    notify,
    onSummaryChange: summary => summaries.push(summary)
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
    downloads,
    mfa,
    split,
    notifications,
    summaries,
    dispose() {
      mfa.dispose();
      split.dispose();
      lifecycle.dispose();
      accounts.dispose();
      operations.dispose();
      dom.window.close();
    }
  };
}

function setFiles(input, files) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: files
  });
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
