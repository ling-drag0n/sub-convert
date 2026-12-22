import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { buildAuthorizationCopyText } from "../web/src/lib/authorization-copy.mjs";
import { writeClipboardText } from "../web/src/lib/clipboard.mjs";
import { loadAuthorizationCopyText } from "../web/src/authorization-console/adapters/copy-results.mjs";
import { selectionCapabilities } from "../web/src/authorization-console/model/jobs.mjs";

const web = (email = "web@example.test", token = "fixture-web-at") => ({
  email,
  data: {
    type: "chatgpt-web-session",
    authorization_mode: "web",
    credentials: { email, access_token: token },
    session: { user: { email }, accessToken: token, unknown: { nested: ["preserved"] } },
    cookies: [{ name: "cookie", value: "fixture-cookie" }],
  },
});
const oauth = {
  email: "oauth@example.test",
  data: { type: "sub2api-data", accounts: [{
    credentials: { email: "oauth@example.test", access_token: "fixture-oauth-at", refresh_token: "RT", id_token: "ID" },
  }] },
};

test("单选复制原始 Session 或纯 AT，不转换、不复制额外 Cookie", () => {
  const entry = web();
  const before = structuredClone(entry);
  assert.deepEqual(JSON.parse(buildAuthorizationCopyText([entry], "session")), entry.data.session);
  assert.equal(buildAuthorizationCopyText([entry], "at"), "fixture-web-at");
  assert.deepEqual(entry, before);
  assert.equal(buildAuthorizationCopyText([oauth], "at"), "fixture-oauth-at");
  assert.equal(buildAuthorizationCopyText([{
    email: oauth.email, data: oauth.data.accounts[0].credentials,
  }], "at"), "fixture-oauth-at");
});

test("多选每行一条原始 Session JSON 或纯 AT，不添加邮箱和数组包装", () => {
  const entries = [web(), web("second@example.test", "second-at")];
  entries[1].data.session.unknown.multiline = "first\nsecond";
  assert.deepEqual(buildAuthorizationCopyText(entries, "session").split("\n").map(JSON.parse),
    entries.map(({ data }) => data.session));
  assert.equal(buildAuthorizationCopyText([entries[0], oauth], "at"),
    "fixture-web-at\nfixture-oauth-at");
});

test("空选择、混合 Session、身份不符或缺少 AT 时整体失败，不跳过账号", () => {
  assert.throws(() => buildAuthorizationCopyText([], "at"), /勾选/);
  assert.throws(() => buildAuthorizationCopyText([web(), oauth], "session"), /全部具有/);
  assert.throws(() => buildAuthorizationCopyText([{ ...web(), email: "other@example.test" }], "at"), /邮箱不一致/);
  const mismatched = web();
  mismatched.data.session.accessToken = "OTHER_AT";
  assert.throws(() => buildAuthorizationCopyText([mismatched], "at"), /不一致/);
  const missing = web();
  delete missing.data.credentials.access_token;
  assert.throws(() => buildAuthorizationCopyText([web(), missing], "at"), /缺少有效 AT/);
});

test("剪贴板成功后不创建临时文本元素，异常不暴露正文", async () => {
  const writes = [];
  assert.equal(await writeClipboardText("fixture-at", {
    navigatorRef: { clipboard: { writeText: async (value) => writes.push(value) } },
    documentRef: { createElement() { assert.fail("不需要回退"); } },
  }), true);
  assert.deepEqual(writes, ["fixture-at"]);
  await assert.rejects(writeClipboardText("private-fixture-at", {
    navigatorRef: { clipboard: { writeText: async () => { throw new Error("private-fixture-at"); } } },
    documentRef: null,
  }), { message: "复制失败，当前浏览器未开放剪贴板" });
});

test("HTTP/权限受限时在模态框内回退复制，成功或失败都清理临时凭据并恢复焦点", async () => {
  for (const outcome of ["success", "denied", "throws"]) {
    const dom = new JSDOM("<body><dialog open><button>复制</button></dialog></body>");
    const documentRef = dom.window.document;
    const button = documentRef.querySelector("button");
    button.focus();
    documentRef.execCommand = (command) => {
      assert.equal(command, "copy");
      assert.equal(documentRef.querySelector("textarea").value, "fixture-at");
      assert.equal(documentRef.activeElement, documentRef.querySelector("dialog textarea"));
      if (outcome === "throws") throw new Error("private-fixture-at");
      return outcome === "success";
    };
    const copying = writeClipboardText("fixture-at", {
      documentRef,
      navigatorRef: { clipboard: { writeText: async () => { throw new Error("permission denied"); } } },
    });
    if (outcome === "success") assert.equal(await copying, true);
    else await assert.rejects(copying, { message: "复制失败，请检查浏览器剪贴板权限后重试" });
    assert.equal(documentRef.querySelector("textarea"), null);
    assert.equal(documentRef.activeElement, button);
    dom.window.close();
  }
});

test("复制能力依据已发布结果，未完成或混合 Session 不开放复制", () => {
  const jobs = [
    { id: "web", email: "web@example.test", authorizationMode: "oauth", resultAuthorizationMode: "web", canDownload: true },
    { id: "oauth", email: "oauth@example.test", authorizationMode: "oauth", canDownload: true },
    { id: "pending", authorizationMode: "web", canDownload: false },
  ];
  assert.equal(selectionCapabilities(jobs, new Set()).canCopyAt, false);
  const single = selectionCapabilities(jobs, new Set(["web"]));
  assert.equal(single.canCopySession, true, "切换授权未完成时按旧发布结果类型复制");
  assert.equal(single.canCopyAt, true);
  const mixed = selectionCapabilities(jobs, new Set(["web", "oauth"]));
  assert.equal(mixed.canCopySession, false);
  assert.equal(mixed.canCopyAt, true);
  assert.equal(selectionCapabilities(jobs, new Set(["web", "pending"])).canCopyAt, false);
  assert.equal(selectionCapabilities(jobs, new Set(["web", "unknown"])).canCopySession, false);
});

test("复制读取已有单任务下载端点，保留账号顺序且同时请求最多四个", async () => {
  const entries = Array.from({ length: 9 }, (_, index) => web(`copy-${index}@example.test`, `AT-${index}`));
  const jobs = entries.map((entry, index) => ({
    id: `${index}`, email: entry.email, resultAuthorizationMode: "web", canDownload: true,
  }));
  const paths = [];
  let active = 0;
  let peak = 0;
  const output = await loadAuthorizationCopyText(jobs, "at", {
    fetchImpl: async (url) => {
      paths.push(url);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return Response.json(entries[Number(url.split("/")[3])].data);
    },
  });
  assert.equal(peak, 4);
  assert.deepEqual(paths, jobs.map((job) => `/api/jobs/${job.id}/download`));
  assert.equal(output, entries.map((entry, index) => `AT-${index}`).join("\n"));
});

test("读取授权失败或操作已取消时不返回部分凭据，错误不含响应正文", async () => {
  const jobs = [{ id: "web", email: "web@example.test", resultAuthorizationMode: "web", canDownload: true }];
  await assert.rejects(loadAuthorizationCopyText(jobs, "at", {
    fetchImpl: async () => new Response("PRIVATE_ERROR_BODY", { status: 403 }),
  }), { message: "读取所选授权结果失败（HTTP 403）" });
  await assert.rejects(loadAuthorizationCopyText(jobs, "at", {
    fetchImpl: async () => new Response('{"access_token":"PRIVATE_ERROR_BODY"'),
  }), { message: "所选授权结果不是完整 JSON，请重新获取结果" });
  const controller = new AbortController();
  await assert.rejects(loadAuthorizationCopyText(jobs, "session", {
    signal: controller.signal,
    fetchImpl: async () => {
      controller.abort();
      return Response.json(web().data);
    },
  }), { name: "AbortError" });
});
