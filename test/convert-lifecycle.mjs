import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createConvertController } from "../web/src/studio/controllers/convert-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { createWorkspaceOperations } from "../web/src/studio/core/operations.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

test("清空转换页后，延迟文件读取不会重新导入账号", async (t) => {
  const fixture = createFixture(t);
  const file = deferred();
  fixture.importFile("delayed.json", file.promise);
  fixture.controller.clear();
  file.resolve(credential("delayed@example.test"));
  await flush();
  assert.equal(fixture.accounts.records().length, 0);
  assert.equal(fixture.notifications.length, 0);
});

test("文件和文件夹选择先快照再清空 input，重复选择同一路径仍能导入", async (t) => {
  const fixture = createFixture(t);
  const first = deferred();
  fixture.selectFiles("file", "same.json", first.promise);
  assert.equal(fixture.elements.fileInput.value, "");
  first.resolve(credential("first@example.test"));
  await flush();

  fixture.controller.clear();
  const second = deferred();
  fixture.selectFiles("file", "same.json", second.promise);
  assert.equal(fixture.elements.fileInput.value, "");
  second.resolve(credential("second@example.test"));
  await flush();
  assert.deepEqual(fixture.accounts.records().map((record) => record.email), ["second@example.test"]);

  fixture.controller.clear();
  const folder = deferred();
  fixture.selectFiles("folder", "same.json", folder.promise);
  assert.equal(fixture.elements.folderInput.value, "");
  folder.resolve(credential("folder@example.test"));
  await flush();
  assert.deepEqual(fixture.accounts.records().map((record) => record.email), ["folder@example.test"]);
});

test("并行文件读取只提交最新一次导入", async (t) => {
  const fixture = createFixture(t);
  const first = deferred();
  fixture.importFile("first.json", first.promise);
  fixture.importFile("second.json", Promise.resolve(credential("latest@example.test")));
  await flush();
  assert.equal(fixture.accounts.records()[0].email, "latest@example.test");
  first.resolve(credential("stale@example.test"));
  await flush();
  assert.deepEqual(fixture.accounts.records().map((record) => record.email), ["latest@example.test"]);
  assert.equal(fixture.notifications.length, 1);
});

test("销毁转换页后，延迟剪贴板结果不回写页面或共享账号", async (t) => {
  const fixture = createFixture(t);
  const clipboard = deferred();
  Object.defineProperty(fixture.dom.window.navigator, "clipboard", {
    value: { readText: () => clipboard.promise },
  });
  fixture.elements.readSessionClipboard.click();
  fixture.controller.dispose();
  fixture.controller.dispose();
  clipboard.resolve(credential("clipboard@example.test"));
  await flush();
  assert.equal(fixture.accounts.records().length, 0);
  assert.equal(fixture.elements.sourceInput.value, "");
  assert.equal(fixture.notifications.length, 0);
});

test("转换页渲染不覆盖工作区侧栏或拆分页摘要", (t) => {
  const fixture = createFixture(t);
  fixture.elements.sideIssueCount.textContent = "7";
  fixture.elements.sideAccountCount.textContent = "9";
  fixture.elements.splitHeadingStatus.textContent = "拆分页持有摘要";
  fixture.controller.render();
  assert.equal(fixture.elements.sideIssueCount.textContent, "7");
  assert.equal(fixture.elements.sideAccountCount.textContent, "9");
  assert.equal(fixture.elements.splitHeadingStatus.textContent, "拆分页持有摘要");
});

function createFixture(t) {
  const dom = new JSDOM("<!doctype html><main></main>", { pretendToBeVisual: true });
  const root = dom.window.document.querySelector("main");
  root.innerHTML = workspaceTemplate();
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notifications = [];
  const notify = (...args) => notifications.push(args);
  const operations = createWorkspaceOperations({ notify });
  const controller = createConvertController({
    root, elements, lifecycle, accounts, operations, downloads: {}, notify,
  });
  t.after(() => {
    controller.dispose();
    lifecycle.dispose();
    accounts.dispose();
    operations.dispose();
    dom.window.close();
  });
  return {
    dom, controller, accounts, elements, notifications,
    importFile(name, text) {
      Object.defineProperty(elements.fileInput, "files", {
        configurable: true, value: [{ name, text: () => text }],
      });
      elements.fileInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    },
    selectFiles(kind, name, text) {
      const input = kind === "folder" ? elements.folderInput : elements.fileInput;
      let selected = true;
      const files = [{ name, text: () => text }];
      let value = "selected";
      Object.defineProperty(input, "files", {
        configurable: true,
        get: () => selected ? files : [],
      });
      Object.defineProperty(input, "value", {
        configurable: true,
        get: () => value,
        set: next => {
          value = next;
          selected = Boolean(next);
        },
      });
      input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function credential(email) {
  return JSON.stringify({
    user: { email },
    account: { id: `account-${email}`, planType: "plus" },
    accessToken: "fixture-access-token",
    expires: "2027-01-01T00:00:00.000Z",
  });
}

async function flush() {
  await nextTurn();
  await nextTurn();
}
