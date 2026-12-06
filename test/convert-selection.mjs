import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { createConvertController } from "../web/src/studio/controllers/convert-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { createWorkspaceOperations } from "../web/src/studio/core/operations.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";

test("Claude 单账号格式在合并 OpenAI 账号后自动协调到 sub2api", t => {
  const fixture = createFixture(t);
  const anthropic = credential("anthropic:one", {
    provider: "anthropic",
    accessToken: "anthropic-access"
  });
  const openai = credential("openai:one", {
    provider: "openai",
    accessToken: "openai-access"
  });

  fixture.accounts.replace([anthropic]);
  fixture.formatButton("claude-code").click();
  assert.equal(fixture.accounts.get().format, "claude-code");

  fixture.accounts.merge([openai]);

  assert.equal(fixture.accounts.get().format, "sub2api");
  assert.equal(fixture.elements.previewFormat.textContent, "sub2api");
  assert.equal(fixture.elements.accountRows.querySelectorAll("tr").length, 2);
  assert.equal(fixture.elements.copyCombined.disabled, false);
  assert.equal(fixture.elements.downloadCombined.disabled, false);
  assert.equal(fixture.elements.accountRows.querySelectorAll("[data-row-action='copy']:disabled").length, 0);
  assert.equal(fixture.formatButton("claude-code").disabled, true);
});

test("两个 Claude OAuth 账号保持 claude-code，合并操作禁用但 ZIP 保留两个原生文件", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("anthropic:one", {
      provider: "anthropic",
      sourceFormat: "claude-code",
      accessToken: "claude-access-one",
      raw: { claudeAiOauth: { accountUuid: "one" } }
    }),
    credential("anthropic:two", {
      provider: "anthropic",
      sourceFormat: "claude-code",
      accessToken: "claude-access-two",
      raw: { claudeAiOauth: { accountUuid: "two" } }
    })
  ]);
  fixture.formatButton("claude-code").click();

  assert.equal(fixture.accounts.get().format, "claude-code");
  assert.equal(fixture.elements.copyCombined.disabled, true);
  assert.equal(fixture.elements.downloadCombined.disabled, true);
  assert.equal(fixture.elements.downloadSelectedZip.disabled, false);
  fixture.elements.downloadSelectedZip.click();
  assert.equal(fixture.downloads.zips.length, 1);
  assert.equal(countZipEntries(fixture.downloads.zips[0][0]), 2);
  assert.deepEqual(
    readZipJson(fixture.downloads.zips[0][0]).map(item => item.claudeAiOauth.accountUuid),
    ["one", "two"]
  );
});

test("多个 Anthropic API Key 保持 anthropic-api，合并操作禁用且 ZIP 可用", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("anthropic:key-one", {
      provider: "anthropic",
      accountType: "apikey",
      apiKey: "sk-ant-api-one"
    }),
    credential("anthropic:key-two", {
      provider: "anthropic",
      accountType: "apikey",
      apiKey: "sk-ant-api-two"
    })
  ]);
  fixture.formatButton("anthropic-api").click();

  assert.equal(fixture.accounts.get().format, "anthropic-api");
  assert.equal(fixture.elements.copyCombined.disabled, true);
  assert.equal(fixture.elements.downloadCombined.disabled, true);
  assert.equal(fixture.elements.downloadSelectedZip.disabled, false);
  fixture.elements.downloadSelectedZip.click();
  assert.equal(fixture.downloads.zips.length, 1);
  assert.equal(countZipEntries(fixture.downloads.zips[0][0]), 2);
});

test("混合 provider 全选时完整导出，不静默丢弃账号", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("openai:one", { provider: "openai", accessToken: "openai-access" }),
    credential("anthropic:one", { provider: "anthropic", accessToken: "anthropic-access" })
  ]);

  assert.equal(fixture.accounts.selectedRecords().length, 2);
  assert.equal(fixture.accounts.get().format, "sub2api");
  fixture.elements.downloadSelectedZip.click();

  assert.equal(fixture.downloads.zips.length, 1);
  assert.equal(countZipEntries(fixture.downloads.zips[0][0]), 2);
  assert.equal(fixture.notifications.length, 0);
});

test("单账号下载与 ZIP 条目使用账号文件名，多个条目不会相互覆盖", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([credential("alice@example.test")]);
  fixture.elements.accountRows.querySelector('[data-row-action="download"]').click();
  fixture.elements.downloadCombined.click();
  assert.deepEqual(
    fixture.downloads.texts.map(({ filename }) => filename),
    ["alice@example.test.sub2api.json", "alice@example.test.sub2api.json"]
  );
  fixture.accounts.merge([credential("bob@example.test")]);
  fixture.elements.downloadSelectedZip.click();
  const zip = Buffer.from(fixture.downloads.zips[0][0]);
  assert.ok(zip.includes(Buffer.from("alice@example.test_01.sub2api.json")));
  assert.ok(zip.includes(Buffer.from("bob@example.test_02.sub2api.json")));
  assert.equal(countZipEntries(zip), 2);
});

test("取消和恢复全选会同步格式、JSON 预览、按钮和行状态", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("one@example.test", { provider: "openai", accessToken: "one-access" }),
    credential("two@example.test", { provider: "openai", accessToken: "two-access" })
  ]);
  fixture.root.querySelector("[data-result-tab='json']").click();

  assert.match(fixture.elements.jsonPreview.textContent, /accounts/);
  assert.equal(fixture.elements.selectionSummary.textContent, "已选 2 个");
  assert.equal(fixture.elements.copyCombined.disabled, false);

  fixture.elements.selectVisible.checked = false;
  fixture.elements.selectVisible.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));

  assert.equal(fixture.accounts.selectedRecords().length, 0);
  assert.equal(fixture.elements.selectionSummary.textContent, "已选 0 个");
  assert.equal(fixture.elements.copyCombined.disabled, true);
  assert.equal(fixture.elements.downloadSelectedZip.disabled, true);
  assert.equal(fixture.elements.jsonPreview.textContent, "等待可转换账号");

  fixture.elements.selectVisible.checked = true;
  fixture.elements.selectVisible.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));

  assert.equal(fixture.accounts.selectedRecords().length, 2);
  assert.equal(fixture.elements.selectionSummary.textContent, "已选 2 个");
  assert.equal(fixture.elements.copyCombined.disabled, false);
  assert.equal(fixture.elements.accountRows.querySelectorAll("[data-row-action='copy']:disabled").length, 0);
});

test("replace 新导入默认全选，并一次协调默认输出格式", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("session-key@example.test", {
      provider: "anthropic",
      accountType: "session-key",
      sessionKey: "sk-ant-sid-session"
    })
  ]);

  assert.equal(fixture.accounts.selectedRecords().length, 1);
  assert.equal(fixture.accounts.get().format, "portable");
  assert.equal(fixture.elements.previewFormat.textContent, "通用凭据");
});

test("updateRecord 改变 UID 时迁移选中集并保持兼容格式", t => {
  const fixture = createFixture(t);
  const original = credential("openai:one", {
    provider: "openai",
    accessToken: "one-access"
  });
  fixture.accounts.replace([original]);
  const updated = {
    ...original,
    uid: "openai:renamed",
    email: "renamed@example.test",
    accessToken: "renamed-access"
  };

  assert.equal(fixture.accounts.updateRecord(original.uid, updated), true);
  assert.deepEqual([...fixture.accounts.get().selected], ["openai:renamed"]);
  assert.equal(fixture.accounts.get().format, "sub2api");
  assert.match(fixture.elements.accountRows.textContent, /renamed@example\.test/);
});

test("没有共同兼容格式时显示明确的不可导出状态", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([credential("broken@example.test", {
    provider: "openai",
    accessToken: undefined,
    apiKey: undefined,
    sessionKey: undefined
  })]);
  fixture.root.querySelector("[data-result-tab='json']").click();

  assert.equal(fixture.accounts.get().format, null);
  assert.match(fixture.elements.resultMeta.textContent, /当前选择不可转换/);
  assert.equal(fixture.elements.previewFormat.textContent, "无可导出格式");
  assert.equal(fixture.elements.jsonPreview.textContent, "当前选择不可转换：没有共同兼容的输出格式");
  assert.equal(fixture.elements.copyCombined.disabled, true);
  assert.equal(fixture.elements.downloadCombined.disabled, true);
  assert.equal(fixture.elements.downloadSelectedZip.disabled, true);
  assert.equal(fixture.elements.accountRows.querySelector("[data-row-action='copy']").disabled, true);
});

test("ZIP 遇到不兼容选中账号时明确失败且不调用下载", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([
    credential("valid@example.test", { provider: "openai", accessToken: "valid-access" }),
    credential("broken@example.test", { provider: "openai", accessToken: undefined })
  ]);

  fixture.elements.downloadSelectedZip.dispatchEvent(new fixture.dom.window.Event("click", { bubbles: true }));

  assert.equal(fixture.downloads.zips.length, 0);
  assert.match(String(fixture.notifications.at(-1)?.[0]), /无法全部转换/);
});

test("复制、单行下载和合并下载的转换错误都会通知用户", t => {
  const fixture = createFixture(t);
  fixture.accounts.replace([credential("broken@example.test", {
    provider: "openai",
    accessToken: undefined
  })]);
  const dispatch = element => element.dispatchEvent(new fixture.dom.window.Event("click", { bubbles: true }));

  dispatch(fixture.elements.copyCombined);
  dispatch(fixture.elements.downloadCombined);
  dispatch(fixture.elements.accountRows.querySelector("[data-row-action='copy']"));
  dispatch(fixture.elements.accountRows.querySelector("[data-row-action='download']"));

  assert.equal(fixture.downloads.texts.length, 0);
  assert.equal(fixture.downloads.copied.length, 0);
  assert.equal(fixture.notifications.length, 4);
  assert.ok(fixture.notifications.every(([message]) => String(message).includes("没有共同兼容")));
});

function createFixture(t) {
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
  const downloads = {
    copied: [],
    texts: [],
    zips: [],
    copyText(value) {
      this.copied.push(value);
      return Promise.resolve();
    },
    downloadText(value, filename) {
      this.texts.push({ value, filename });
    },
    downloadZip(value, filename) {
      this.zips.push([value, filename]);
    }
  };
  const notify = (...args) => notifications.push(args);
  const operations = createWorkspaceOperations({ notify });
  const controller = createConvertController({
    root,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify
  });
  t.after(() => {
    controller.dispose();
    lifecycle.dispose();
    accounts.dispose();
    operations.dispose();
    dom.window.close();
  });
  return {
    dom,
    root,
    elements,
    accounts,
    downloads,
    notifications,
    formatButton(value) {
      return root.querySelector(`.format-bar [data-format="${value}"]`);
    }
  };
}

function credential(uid, overrides = {}) {
  return {
    uid,
    provider: "openai",
    accountType: "oauth",
    email: uid.replace(/^[^:]+:/, ""),
    accessToken: "fixture-access",
    ...overrides
  };
}

function countZipEntries(bytes) {
  let count = 0;
  for (let index = 0; index + 3 < bytes.length; index += 1) {
    if (bytes[index] === 0x50 && bytes[index + 1] === 0x4b
      && bytes[index + 2] === 0x03 && bytes[index + 3] === 0x04) {
      count += 1;
    }
  }
  return count;
}

function readZipJson(bytes) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= bytes.length
    && bytes[offset] === 0x50 && bytes[offset + 1] === 0x4b
    && bytes[offset + 2] === 0x03 && bytes[offset + 3] === 0x04) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
    const compression = view.getUint16(8, true);
    const compressedSize = view.getUint32(18, true);
    const nameLength = view.getUint16(26, true);
    const extraLength = view.getUint16(28, true);
    const dataStart = offset + 30 + nameLength + extraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    const content = compression === 8
      ? inflateRawSync(compressed)
      : Buffer.from(compressed);
    entries.push(JSON.parse(new TextDecoder().decode(content)));
    offset = dataStart + compressedSize;
  }
  return entries;
}
