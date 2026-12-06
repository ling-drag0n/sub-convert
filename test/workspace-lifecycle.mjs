import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";
import { createReloginController } from "../web/src/studio/controllers/relogin-controller.mjs";
import { createAccountsStore } from "../web/src/studio/core/accounts.mjs";
import { createWorkspaceDownloads } from "../web/src/studio/core/workspace-downloads.mjs";
import { createWorkspaceLifecycle } from "../web/src/studio/core/workspace-lifecycle.mjs";
import { createWorkspaceNotifier } from "../web/src/studio/core/workspace-notifications.mjs";
import { collectWorkspaceElements } from "../web/src/studio/workspace-elements.mjs";
import { workspaceTemplate } from "../web/src/studio/workspace-template.mjs";
import { WORKSPACE_ICONS } from "../web/src/studio/workspace-icons.mjs";
import { createIcons } from "../web/src/vendor/icons.mjs";

function createReloginFixture() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "http://localhost/"
  });
  const root = dom.window.document.createElement("div");
  root.innerHTML = workspaceTemplate();
  dom.window.document.body.append(root);
  const elements = collectWorkspaceElements(root);
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();
  const notices = [];
  const operations = {
    isBusy: () => false,
    assertMutationAllowed: () => true,
    setReloginActive: () => {},
    registerAbortController: () => () => {}
  };
  const controller = createReloginController({
    root,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads: { downloadJson: () => {} },
    notify: (message, tone) => notices.push({ message, tone }),
    renderIcons: () => {},
    navigate: () => {}
  });
  return { dom, root, elements, lifecycle, controller, notices };
}

function immediateReloginFile() {
  return {
    name: "fixture-relogin.json",
    text: async () =>
      JSON.stringify({
        email: "fixture-user@synthetic.example",
        password: "fixture-password"
      })
  };
}

test("lifecycle removes listeners and timers on dispose", async () => {
  const dom = new JSDOM("<!doctype html><button></button>");
  const button = dom.window.document.querySelector("button");
  const lifecycle = createWorkspaceLifecycle();
  let clicks = 0;
  let ticks = 0;

  lifecycle.listen(button, "click", () => {
    clicks += 1;
  });
  lifecycle.interval(() => {
    ticks += 1;
  }, 5);

  button.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  lifecycle.dispose();
  const ticksAtDispose = ticks;
  button.click();
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(clicks, 1);
  assert.equal(ticks, ticksAtDispose);
  assert.equal(lifecycle.disposed, true);
});

test("parent lifecycle disposes child scopes", async () => {
  const parent = createWorkspaceLifecycle();
  const child = parent.createScope();
  let ticks = 0;

  child.interval(() => {
    ticks += 1;
  }, 5);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(ticks > 0);

  parent.dispose();
  const ticksAtDispose = ticks;
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(child.disposed, true);
  assert.equal(ticks, ticksAtDispose);
});

test("parent abort performs full child disposal", async () => {
  const dom = new JSDOM("<!doctype html><button></button>");
  const button = dom.window.document.querySelector("button");
  const parentController = new AbortController();
  const child = createWorkspaceLifecycle(parentController.signal);
  let clicks = 0;
  let ticks = 0;
  let cleanups = 0;

  child.listen(button, "click", () => {
    clicks += 1;
  });
  child.interval(() => {
    ticks += 1;
  }, 5);
  child.timeout(() => {
    throw new Error("disposed child timer executed");
  }, 30);
  child.addCleanup(() => {
    cleanups += 1;
  });

  parentController.abort("parent closed");
  const ticksAtDispose = ticks;
  button.click();
  await new Promise(resolve => setTimeout(resolve, 45));

  assert.equal(child.disposed, true);
  assert.equal(clicks, 0);
  assert.equal(ticks, ticksAtDispose);
  assert.equal(cleanups, 1);
  assert.throws(() => child.listen(button, "click", () => {}), /生命周期已销毁/);
  assert.throws(() => child.interval(() => {}, 5), /生命周期已销毁/);
  assert.throws(() => child.timeout(() => {}, 5), /生命周期已销毁/);
  assert.throws(() => child.createScope(), /生命周期已销毁/);
});

test("already aborted parent creates an immediately disposed lifecycle", () => {
  const parentController = new AbortController();
  parentController.abort("already closed");
  const lifecycle = createWorkspaceLifecycle(parentController.signal);

  assert.equal(lifecycle.disposed, true);
  assert.throws(() => lifecycle.createScope(), /生命周期已销毁/);
});

test("download object URLs are released once after the download window", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  dom.window.HTMLAnchorElement.prototype.click = () => {};
  const lifecycle = createWorkspaceLifecycle();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const revoked = [];
  URL.createObjectURL = () => "blob:test-download";
  URL.revokeObjectURL = url => revoked.push(url);

  try {
    const downloads = createWorkspaceDownloads({
      documentRef: dom.window.document,
      lifecycle,
      downloadUrlRevokeDelayMs: 5
    });
    downloads.downloadText("fixture", "fixture.txt");
    assert.deepEqual(revoked, []);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(revoked, ["blob:test-download"]);
    lifecycle.dispose();
    assert.deepEqual(revoked, ["blob:test-download"]);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test("account update migrates selected UID without leaving a ghost selection", () => {
  const accounts = createAccountsStore();
  const first = { uid: "uid:first", email: "first@example.test" };
  const second = { uid: "uid:second", email: "second@example.test" };
  accounts.replace([first, second]);
  accounts.setSelected(second.uid, false);
  accounts.setSelected("uid:ghost", true);
  accounts.selectVisible([{ uid: "uid:ghost" }], true);

  const updated = accounts.updateRecord(first.uid, {
    ...first,
    uid: "uid:first-renamed"
  });

  assert.equal(updated, true);
  const state = accounts.get();
  assert.deepEqual(state.records.map(record => record.uid), ["uid:first-renamed", "uid:second"]);
  assert.deepEqual([...state.selected], ["uid:first-renamed"]);
  assert.deepEqual(accounts.selectedRecords().map(record => record.uid), ["uid:first-renamed"]);
  assert.ok([...state.selected].every(uid => state.records.some(record => record.uid === uid)));
});

test("relogin import is ignored after clear invalidates its generation", async () => {
  const fixture = createReloginFixture();
  let resolveFile;
  const pendingFile = {
    name: "delayed-relogin.json",
    text: () => new Promise(resolve => {
      resolveFile = resolve;
    })
  };

  const importPromise = fixture.controller.importFiles([pendingFile]);
  await Promise.resolve();
  fixture.controller.clear();
  resolveFile(JSON.stringify({
    email: "stale-user@synthetic.example",
    password: "stale-password"
  }));
  await importPromise;

  assert.equal(fixture.controller.store.get().candidates.length, 0);
  assert.equal(
    fixture.notices.some(({ message }) => message.includes("已读取")),
    false
  );
  fixture.controller.dispose();
});

test("relogin clear cancels the lifecycle debounce before it can parse input", async () => {
  const fixture = createReloginFixture();
  fixture.elements.reloginInput.value = JSON.stringify({
    email: "debounce-user@synthetic.example",
    password: "debounce-password"
  });
  fixture.elements.reloginInput.dispatchEvent(
    new fixture.dom.window.Event("input", { bubbles: true })
  );
  fixture.controller.clear();

  await new Promise(resolve => setTimeout(resolve, 260));

  assert.equal(fixture.controller.store.get().candidates.length, 0);
  fixture.controller.dispose();
});

test("relogin dispose settles batch and probe confirmation promises", async () => {
  const batchFixture = createReloginFixture();
  await batchFixture.controller.importFiles([immediateReloginFile()]);
  const batchPromise = batchFixture.controller.runBatch(
    batchFixture.controller.store.get().candidates
  );
  await new Promise(resolve => setImmediate(resolve));
  batchFixture.controller.dispose();
  assert.equal(
    await Promise.race([
      batchPromise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 100))
    ]),
    true
  );

  const probeFixture = createReloginFixture();
  await probeFixture.controller.importFiles([immediateReloginFile()]);
  const candidate = probeFixture.controller.store.get().candidates[0];
  probeFixture.controller.store.get().results.set(candidate.uid, {
    candidate,
    credential: { accessToken: "fixture-access-token" }
  });
  const probePromise = probeFixture.controller.runProbe([candidate]);
  await new Promise(resolve => setImmediate(resolve));
  probeFixture.controller.dispose();
  assert.equal(
    await Promise.race([
      probePromise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 100))
    ]),
    true
  );
});

test("createIcons scopes replacement to the supplied workspace root", () => {
  const first = new JSDOM('<!doctype html><i data-lucide="check"></i>');
  const second = new JSDOM('<!doctype html><i data-lucide="check"></i>');

  createIcons({ icons: WORKSPACE_ICONS, root: first.window.document });

  assert.ok(first.window.document.querySelector("svg"));
  assert.equal(second.window.document.querySelector("svg"), null);
});

test("notifier ignores late notifications after lifecycle disposal", () => {
  const dom = new JSDOM("<!doctype html><body><div id='toast'></div></body>");
  const region = dom.window.document.querySelector("#toast");
  const lifecycle = createWorkspaceLifecycle();
  const notifier = createWorkspaceNotifier({
    region,
    lifecycle,
    renderIcons: () => {}
  });

  lifecycle.dispose();

  assert.equal(notifier.notify("late message"), null);
  assert.equal(region.children.length, 0);
});
