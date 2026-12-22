import assert from "node:assert/strict";
import test from "node:test";
import { saveDownloadResponse } from "../web/src/authorization-console/adapters/downloads.mjs";
import { mergeDownloadPayloads } from "../web/src/lib/job-batches.mjs";

const noDownloadDocument = {
  createElement() {
    assert.fail("失败响应不得创建下载链接");
  },
};

test("下载接口的文本错误不会保存成授权文件", async () => {
  await assert.rejects(saveDownloadResponse(new Response(JSON.stringify({
    error: "选中的任务里没有已完成的导入文件",
  }), {
    status: 409,
    headers: { "content-type": "application/json" },
  }), "result.json", noDownloadDocument), {
    message: "选中的任务里没有已完成的导入文件",
  });
});

test("下载接口的结构化错误保留服务端说明", async () => {
  await assert.rejects(saveDownloadResponse(new Response(JSON.stringify({
    error: { message: "任务不存在" },
  }), { status: 404 }), "result.json", noDownloadDocument), {
    message: "任务不存在",
  });
});

test("下载接口返回非 JSON 错误时显示 HTTP 状态而不下载", async () => {
  await assert.rejects(saveDownloadResponse(new Response("<html>upstream error</html>", {
    status: 502,
  }), "result.json", noDownloadDocument), {
    message: "下载失败：HTTP 502",
  });
});

test("批量下载同时包含 OAuth 与 Web Session 时保留两类原始 Bundle", () => {
  const oauth = {
    type: "sub2api-data",
    accounts: [{ credentials: { email: "oauth@example.test" } }],
    proxies: [{ id: "proxy-a" }],
  };
  const web = {
    type: "authorization-results",
    results: [{
      type: "chatgpt-web-session",
      authorization_mode: "web",
      credentials: { email: "web@example.test", access_token: "AT" },
    }],
  };
  assert.deepEqual(mergeDownloadPayloads([oauth, web]), {
    type: "authorization-results",
    version: 1,
    results: [oauth, ...web.results],
  });
});

test("批量下载全为 OAuth 时仍生成旧 Sub2API 合并结构", () => {
  assert.deepEqual(mergeDownloadPayloads([
    { type: "sub2api-data", accounts: [{ id: 1 }], proxies: [{ id: "a" }] },
    { type: "sub2api-data", accounts: [{ id: 2 }], proxies: [{ id: "a" }, { id: "b" }] },
  ]), {
    accounts: [{ id: 1 }, { id: 2 }],
    proxies: [{ id: "a" }, { id: "b" }],
  });
});
