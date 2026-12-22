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
    pretendToBeVisual: true
  });
  const root = dom.window.document.createElement("main");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notices = [];
  const copied = [];
  let busy = false;
  let copyImpl = value => {
    copied.push(String(value));
    return Promise.resolve();
  };
  const controller = createReloginController({
    root,
    elements,
    lifecycle,
    accounts,
    operations: {
      isBusy: () => busy,
      assertMutationAllowed: () => true,
      setReloginActive: () => {},
      registerAbortController: () => () => {}
    },
    downloads: {
      downloadJson: () => {},
      copyText: value => copyImpl(value)
    },
    notify: (message, tone) => notices.push({ message, tone }),
    renderIcons: () => {}
  });
  return {
    dom,
    root,
    elements,
    controller,
    notices,
    copied,
    setCopyImpl(value) {
      copyImpl = value;
    },
    setBusy(value) {
      busy = Boolean(value);
    },
    dispose() {
      controller.dispose();
      accounts.dispose();
      lifecycle.dispose();
      dom.window.close();
    }
  };
}

async function loadResults(fixture, results) {
  await fixture.controller.importFiles(results.map(result => ({
    name: `${result.candidate.email}.json`,
    text: async () => JSON.stringify({
      email: result.candidate.email,
      password: "fixture-password"
    })
  })));
  const state = fixture.controller.store.get();
  for (const result of results) {
    const candidate = state.candidates.find(
      item => item.email === result.candidate.email
    );
    state.results.set(candidate.uid, { ...result, candidate });
  }
  fixture.controller.render();
}

function webResult(email, suffix) {
  const accessToken = `fixture-web-at-${suffix}`;
  return {
    candidate: { email },
    authorizationMode: "web",
    credential: { access_token: accessToken },
    webSession: {
      type: "chatgpt-web-session",
      version: 1,
      authorization_mode: "web",
      session: {
        user: { email },
        accessToken,
        unknown_field: { keep: true }
      },
      cookies: [{ name: "session-token.1", value: `cookie-${suffix}` }],
      credentials: { access_token: accessToken },
      workspaces: []
    }
  };
}

function oauthResult(email, suffix) {
  return {
    candidate: { email },
    authorizationMode: "oauth",
    credential: {
      email,
      access_token: `fixture-oauth-at-${suffix}`,
      refresh_token: `fixture-oauth-rt-${suffix}`
    }
  };
}

function brokenWebResult(email, suffix, { jobId = "", kind = "missing" } = {}) {
  const result = webResult(email, suffix);
  result.jobId = jobId;
  if (kind === "missing") {
    result.webSession = undefined;
  } else if (kind === "mismatch") {
    result.webSession.session.accessToken = `fixture-mismatched-at-${suffix}`;
  }
  return result;
}

function selectResult(fixture, email, checked = true) {
  const checkbox = [...fixture.root.querySelectorAll(
    "[data-relogin-select]"
  )].find(item => item.getAttribute("aria-label")?.includes(email));
  assert.ok(checkbox, `找不到 ${email} 的统一选择框`);
  checkbox.checked = checked;
  checkbox.dispatchEvent(new fixture.dom.window.Event("change", { bubbles: true }));
}

function clickCopy(fixture, id) {
  fixture.root.querySelector(id).dispatchEvent(
    new fixture.dom.window.Event("click", { bubbles: true })
  );
}

test("未选择时复制按钮禁用，单个 Web 账号复制原始 Session 与纯 AT", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const result = webResult("one@example.test", "one");
  await loadResults(fixture, [result]);

  assert.equal(fixture.elements.copyReloginSession.disabled, true);
  assert.equal(fixture.elements.copyReloginAccessToken.disabled, true);
  selectResult(fixture, result.candidate.email);
  assert.equal(fixture.elements.copyReloginSession.disabled, false);
  assert.equal(fixture.elements.copyReloginAccessToken.disabled, false);

  clickCopy(fixture, "#copy-relogin-session");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fixture.copied.at(-1),
    JSON.stringify(result.webSession.session)
  );
  clickCopy(fixture, "#copy-relogin-at");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.copied.at(-1), result.credential.access_token);
});

test("坏 Web Session 不启用 Session/AT 复制；无 jobId 时不提供统一选择框", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const missing = brokenWebResult(
    "missing-session@example.test",
    "missing-session",
    { jobId: "broken-missing-job", kind: "missing" }
  );
  const mismatch = brokenWebResult(
    "mismatch-session@example.test",
    "mismatch-session",
    { jobId: "broken-mismatch-job", kind: "mismatch" }
  );
  const noJob = brokenWebResult(
    "no-job@example.test",
    "no-job",
    { jobId: "", kind: "missing" }
  );
  await loadResults(fixture, [missing, mismatch, noJob]);

  assert.equal(fixture.root.querySelectorAll("[data-relogin-select]").length, 2);
  const noJobRow = [...fixture.root.querySelectorAll("tr")]
    .find(row => row.textContent.includes(noJob.candidate.email));
  assert.equal(noJobRow.querySelector("[data-relogin-select]"), null);
  assert.equal(fixture.elements.copyReloginSession.disabled, true);
  assert.equal(fixture.elements.copyReloginAccessToken.disabled, true);

  selectResult(fixture, missing.candidate.email);
  selectResult(fixture, mismatch.candidate.email);
  assert.equal(fixture.elements.copyReloginSession.disabled, true);
  assert.equal(fixture.elements.copyReloginAccessToken.disabled, true);
  assert.equal(fixture.elements.checkReloginPromotions.disabled, false);
});

test("多选 Web 账号按勾选顺序逐行复制 Session JSON 与 AT", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const first = webResult("first@example.test", "first");
  const second = webResult("second@example.test", "second");
  await loadResults(fixture, [first, second]);

  selectResult(fixture, second.candidate.email);
  selectResult(fixture, first.candidate.email);
  clickCopy(fixture, "#copy-relogin-session");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fixture.copied.at(-1),
    [
      JSON.stringify(second.webSession.session),
      JSON.stringify(first.webSession.session)
    ].join("\n")
  );
  clickCopy(fixture, "#copy-relogin-at");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fixture.copied.at(-1),
    [
      second.credential.access_token,
      first.credential.access_token
    ].join("\n")
  );
});

test("统一选择同时驱动适用操作：Session 仅复制 Web，AT 可复制 Web 与 OAuth", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const web = webResult("web@example.test", "web");
  const oauth = oauthResult("oauth@example.test", "oauth");
  await loadResults(fixture, [web, oauth]);

  const checkboxes = fixture.root.querySelectorAll("[data-relogin-select]");
  assert.equal(checkboxes.length, 2);
  assert.equal(
    [...checkboxes].every(item => item.getAttribute("aria-label")?.startsWith("选择 ")),
    true
  );

  selectResult(fixture, web.candidate.email);
  selectResult(fixture, oauth.candidate.email);
  assert.equal(fixture.elements.copyReloginSession.disabled, false);
  assert.equal(fixture.elements.copyReloginAccessToken.disabled, false);
  assert.equal(fixture.controller.store.get().selected.size, 2);

  clickCopy(fixture, "#copy-relogin-session");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fixture.copied.at(-1),
    JSON.stringify(web.webSession.session)
  );
  assert.match(
    fixture.notices.at(-1).message,
    /已复制 1 个账号的Session，跳过 1 个不适用账号/
  );

  clickCopy(fixture, "#copy-relogin-at");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fixture.copied.at(-1),
    [
      web.credential.access_token,
      oauth.credential.access_token
    ].join("\n")
  );
});

test("顶部全选正确反映半选状态并按当前可操作账号统一选择", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const web = webResult("select-web@example.test", "select-web");
  const oauth = oauthResult("select-oauth@example.test", "select-oauth");
  await loadResults(fixture, [web, oauth]);

  selectResult(fixture, web.candidate.email);
  assert.equal(fixture.elements.reloginSelectAll.checked, false);
  assert.equal(fixture.elements.reloginSelectAll.indeterminate, true);

  fixture.elements.reloginSelectAll.checked = true;
  fixture.elements.reloginSelectAll.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );
  assert.equal(fixture.controller.store.get().selected.size, 2);
  assert.equal(fixture.elements.reloginSelectAll.checked, true);
  assert.equal(fixture.elements.reloginSelectAll.indeterminate, false);

  fixture.elements.reloginSelectAll.checked = false;
  fixture.elements.reloginSelectAll.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );
  assert.equal(fixture.controller.store.get().selected.size, 0);
});

test("busy 状态合成事件不改变统一选择，恢复后保留原选择", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const web = webResult("busy-web@example.test", "busy-web");
  const oauth = oauthResult("busy-oauth@example.test", "busy-oauth");
  await loadResults(fixture, [web, oauth]);
  selectResult(fixture, web.candidate.email);

  const webUid = fixture.controller.store.get().candidates.find(
    item => item.email === web.candidate.email
  ).uid;
  fixture.setBusy(true);
  fixture.controller.render();

  assert.equal(fixture.elements.reloginSelectAll.disabled, true);
  assert.equal(fixture.root.querySelector(
    `[data-relogin-select][aria-label="选择 ${web.candidate.email}"]`
  ).disabled, true);
  assert.equal(fixture.elements.copyReloginSession.disabled, true);
  assert.equal(fixture.controller.store.get().selected.has(webUid), true);

  fixture.elements.reloginSelectAll.checked = false;
  fixture.elements.reloginSelectAll.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );
  const webCheckbox = fixture.root.querySelector(
    `[data-relogin-select][aria-label="选择 ${web.candidate.email}"]`
  );
  webCheckbox.checked = false;
  webCheckbox.dispatchEvent(
    new fixture.dom.window.Event("change", { bubbles: true })
  );
  assert.equal(fixture.controller.store.get().selected.has(webUid), true);

  fixture.setBusy(false);
  fixture.controller.render();
  assert.equal(fixture.elements.reloginSelectAll.disabled, false);
  assert.equal(fixture.controller.store.get().selected.has(webUid), true);
});

test("清空、删除和切换登录方式都会清理统一选择", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const first = webResult("first@example.test", "first");
  const second = webResult("second@example.test", "second");
  await loadResults(fixture, [first, second]);
  selectResult(fixture, first.candidate.email);
  const firstUid = fixture.controller.store.get().candidates.find(
    item => item.email === first.candidate.email
  ).uid;
  const firstRow = [...fixture.root.querySelectorAll("tr")].find(
    row => row.textContent.includes(first.candidate.email)
  );
  firstRow.querySelector('[data-relogin-action="remove"]').click();
  assert.equal(fixture.controller.store.get().selected.has(firstUid), false);

  selectResult(fixture, second.candidate.email);
  fixture.root.querySelector('[data-relogin-mode="password_2fa"]').click();
  assert.equal(fixture.controller.store.get().selected.size, 0);
  fixture.controller.clear();
  assert.equal(fixture.controller.store.get().selected.size, 0);
});

test("剪贴板失败提示错误，销毁后不发送晚到通知", async t => {
  const fixture = createFixture();
  t.after(() => fixture.dispose());
  const result = webResult("late@example.test", "late");
  await loadResults(fixture, [result]);
  selectResult(fixture, result.candidate.email);

  fixture.setCopyImpl(() => Promise.reject(new Error("clipboard denied")));
  clickCopy(fixture, "#copy-relogin-at");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.notices.at(-1).tone, "danger");
  assert.match(fixture.notices.at(-1).message, /clipboard denied/);

  let resolveCopy;
  const beforeDispose = fixture.notices.length;
  fixture.setCopyImpl(() => new Promise(resolve => {
    resolveCopy = resolve;
  }));
  clickCopy(fixture, "#copy-relogin-at");
  fixture.controller.dispose();
  resolveCopy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.notices.length, beforeDispose);
});
