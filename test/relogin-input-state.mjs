import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createReloginController } from "../web/src/studio/controllers/relogin-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

function fixture(t) {
  const dom = new JSDOM("<!doctype html><main></main>", { url: "http://localhost/", pretendToBeVisual: true });
  const root = dom.window.document.querySelector("main");
  root.innerHTML = workspaceTemplate();
  for (const dialog of root.querySelectorAll("dialog")) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
  }
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notices = [];
  const controller = createReloginController({
    root, elements, lifecycle, accounts,
    operations: {
      isBusy: () => false,
      assertMutationAllowed: () => true,
      setReloginActive() {},
      registerAbortController: () => () => {},
    },
    proxyInput: { value: "http://fixture-proxy.test:8080", setDisabled() {}, dispose() {} },
    downloads: { downloadJson() {} },
    notify: message => notices.push(message),
  });
  t.after(() => {
    controller.dispose();
    accounts.dispose();
    lifecycle.dispose();
    dom.window.close();
  });
  return {
    dom, root, elements, controller, notices,
    state: () => controller.store.get(),
    async load(email = "old@example.test", extra = { totp_secret: "JBSWY3DPEHPK3PXP" }) {
      await controller.importFiles([{ name: "fixture.json", text: async () => JSON.stringify({ email, password: "FIXTURE_PASSWORD", ...extra }) }]);
    },
    edit(value) {
      elements.reloginInput.value = value;
      elements.reloginInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    },
  };
}

const material = email => JSON.stringify({ email, password: "FIXTURE_PASSWORD", totp_secret: "JBSWY3DPEHPK3PXP" });

test("开始重登在读取候选前提交最新待解析输入", async t => {
  const f = fixture(t);
  await f.load();
  f.edit(material("new@example.test"));
  f.elements.startRelogin.click();
  assert.deepEqual(f.state().candidates.map(item => item.email), ["new@example.test"]);
  assert.equal(f.elements.reloginDialog.open, true);
});

test("行内重登按 UID 取得最新资料，而非沿用输入前的对象", async t => {
  const f = fixture(t);
  await f.load();
  const previous = f.state().candidates[0];
  f.edit(JSON.stringify({ email: previous.email, password: "NEW_FIXTURE_PASSWORD", totp_secret: "JBSWY3DPEHPK3PXP" }));
  void f.controller.runBatch([previous]);
  assert.equal(f.state().candidates[0].password, "NEW_FIXTURE_PASSWORD");
  assert.notEqual(f.state().candidates[0], previous);
  assert.equal(f.elements.reloginDialog.open, true);
});

for (const [label, value] of [["空", ""], ["无效", "invalid replacement"]]) {
  test(`${label}输入立即开始时不再授权旧账号`, async t => {
    const f = fixture(t);
    await f.load();
    f.edit(value);
    f.elements.startRelogin.click();
    assert.equal(f.state().candidates.length, 0);
    assert.equal(f.elements.reloginDialog.open, false);
  });
}

test("切换授权目标会提交待解析输入而非丢弃它", async t => {
  const f = fixture(t);
  await f.load();
  f.edit(material("web@example.test"));
  f.root.querySelector('[data-authorization-mode="web"]').click();
  assert.equal(f.state().authorizationMode, "web");
  assert.deepEqual(f.state().candidates.map(item => item.email), ["web@example.test"]);
});

test("清空文本后立即切换登录方式不会恢复旧候选", async t => {
  const f = fixture(t);
  await f.load();
  f.edit("");
  f.root.querySelector('[data-relogin-mode="email_otp"]').click();
  assert.equal(f.state().candidates.length, 0);
});

test("文件追加前先提交文本编辑，保留新输入而非旧候选", async t => {
  const f = fixture(t);
  await f.load();
  f.edit(material("edited@example.test"));
  await f.load("file@example.test");
  assert.deepEqual(f.state().candidates.map(item => item.email), ["edited@example.test", "file@example.test"]);
});

test("手工 MFA 输入即时启用重登且保留输入节点和焦点", async t => {
  const f = fixture(t);
  await f.load("manual@example.test", {});
  const input = f.root.querySelector('[data-relogin-code-field="mfaCode"]');
  assert.equal(f.root.querySelector('[data-relogin-action="run"]').disabled, true);
  input.focus();
  input.value = "1";
  input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
  assert.equal(input.value, "1", "未输完的验证码应保留在输入框中");
  assert.equal(f.state().candidates[0].mfaCode, "1");
  assert.equal(f.elements.startRelogin.disabled, true);
  input.value = "123456";
  input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
  assert.equal(input.isConnected, true);
  assert.equal(f.dom.window.document.activeElement, input);
  assert.equal(f.root.querySelector('[data-relogin-action="run"]').disabled, false);
  assert.equal(f.elements.startRelogin.disabled, false);
  input.dispatchEvent(new f.dom.window.Event("change", { bubbles: true }));
  assert.equal(input.isConnected, true, "失焦不重建 MFA 输入节点");
  assert.equal(f.state().candidates[0].mfaCode, "123456");
  f.root.querySelector('[data-relogin-action="run"]').click();
  assert.equal(f.elements.reloginDialog.open, true, "未编辑正文时不能重新解析正文并覆盖行内手工码");
  assert.equal(f.state().candidates[0].mfaCode, "123456");
});

test("MFA 编辑清理旧结果时同步账号行和工具栏，不销毁正在输入的控件", async t => {
  const f = fixture(t);
  await f.load();
  const state = f.state();
  const candidate = state.candidates[0];
  state.results.set(candidate.uid, {
    candidate,
    authorizationMode: "oauth",
    credential: { email: candidate.email, access_token: "fixture-at", refresh_token: "fixture-rt", id_token: "fixture-id" },
    workspaceId: "workspace-a",
    workspaces: [{ id: "workspace-a", name: "空间A" }, { id: "workspace-b", name: "空间B" }],
  });
  state.jobs.set(candidate.uid, { status: "success" });
  state.selected.add(candidate.uid);
  f.controller.render();
  assert.equal(f.elements.copyReloginAccessToken.disabled, false);
  assert.ok(f.root.querySelector(".relogin-workspace-control"));
  const input = f.root.querySelector('[data-relogin-code-field="mfaCode"]');
  input.focus();
  input.value = "654321";
  input.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
  assert.equal(state.results.size, 0);
  assert.equal(f.elements.copyReloginAccessToken.disabled, true);
  assert.equal(f.elements.downloadReloginResults.disabled, true);
  assert.equal(f.root.querySelector('[data-relogin-action="download"]').disabled, true);
  assert.equal(f.root.querySelector('[data-relogin-select]'), null);
  assert.equal(f.root.querySelector(".relogin-workspace-control"), null);
  assert.equal(input.isConnected, true);
  assert.equal(f.dom.window.document.activeElement, input);
});
