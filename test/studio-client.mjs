import assert from "node:assert/strict";
import test from "node:test";
import { createConsoleClient } from "../web/src/api/console-client.mjs";

const access = {
  identity: { kind: "guest", id: "guest-1" },
  csrf: "csrf-fixture",
  modules: { authorization: true, sub2api_upload: true },
};

const jsonResponse = (body, status = 200) => new Response(
  body === null ? null : JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } },
);

test("同时初始化仅请求一次 bootstrap，客户端不再发送旧 token", async () => {
  let bootstraps = 0;
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") {
        bootstraps += 1;
        return jsonResponse(access);
      }
      assert.equal(options.headers.get("x-console-token"), null);
      return jsonResponse({ jobs: [] });
    },
  });
  await Promise.all([
    client.bootstrap(),
    client.bootstrap(),
    client.json("/api/jobs", { headers: { "x-console-token": "old-token" } }),
  ]);
  assert.equal(bootstraps, 1);
});

test("公开能力查询不创建访客后台会话", async () => {
  const requests = [];
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      requests.push(url);
      return jsonResponse(url === "/api/bootstrap" ? { identity: { kind: "visitor" } } : {});
    },
  });
  await client.json("/api/v1/studio/capabilities");
  assert.deepEqual(requests, ["/api/bootstrap", "/api/v1/studio/capabilities"]);
});

test("上游业务 403 不重复发送请求或刷新会话", async () => {
  let calls = 0;
  let bootstraps = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") {
        bootstraps += 1;
        return jsonResponse(access);
      }
      calls += 1;
      return jsonResponse({ error: { code: "origin_mismatch", message: "provider rejected" } }, 403);
    },
  });
  const response = await client.request("/api/v1/token/refresh", { method: "POST", body: "{}" });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "origin_mismatch");
  assert.equal(calls, 1);
  assert.equal(bootstraps, 1);
});

test("失效 Key 进入显式 invalid 身份，不自动降级为访客会话", async () => {
  let guestSessions = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") {
        return jsonResponse({
          identity: { kind: "key", id: "key-a" },
          csrf: "csrf-key",
          modules: { authorization: true },
        });
      }
      if (url === "/api/auth/guest-session") {
        guestSessions += 1;
        return jsonResponse({ identity: { kind: "guest" } }, 201);
      }
      return jsonResponse({ error: { code: "key_session_invalid", message: "Key 已失效" } }, 401);
    },
  });
  const response = await client.request("/api/jobs");
  assert.equal(response.status, 401);
  assert.equal(client.access.identity.kind, "invalid");
  await assert.rejects(client.request("/api/jobs"), /会话已失效/);
  assert.equal(guestSessions, 0);
});

test("完成结果导入使用全分页 selection，超过 200 条分批获取且不导入未完成任务", async () => {
  const ids = Array.from({ length: 405 }, (_, index) => `job-${index}`);
  const chunks = [];
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse(access);
      if (url === "/api/jobs/selection") {
        const cursor = JSON.parse(options.body).cursor;
        const start = cursor ? Number(cursor) : 0;
        const page = ids.slice(start, start + 200).map((id) => ({ id, canDownload: true }));
        return jsonResponse({
          selection: page,
          nextCursor: start + page.length < ids.length ? String(start + page.length) : null,
        });
      }
      const body = JSON.parse(options.body);
      chunks.push(body.ids);
      return jsonResponse({ accounts: body.ids.map((id) => ({ name: id })) });
    },
  });
  const result = await client.completed();
  assert.equal(result.accounts.length, 405);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [200, 200, 5]);
  assert.deepEqual(result.accounts.map((account) => account.name), ids);
});

test("选择导入只下载指定任务、去重，空任务给出可操作错误", async () => {
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse(access);
      assert.equal(url, "/api/jobs/download-batch");
      assert.deepEqual(JSON.parse(options.body).ids, ["selected"]);
      return jsonResponse({ accounts: [{ name: "selected" }] });
    },
  });
  assert.equal((await client.completed(["selected", "selected"])).accounts.length, 1);
  await assert.rejects(client.completed([]), /先完成授权任务/);
});

test("拒绝跨站地址；非 JSON 和后端错误会返回明确失败", async () => {
  const client = createConsoleClient({
    fetchImpl: async (url) => url === "/api/bootstrap"
      ? jsonResponse(access)
      : new Response("<html>error</html>", { status: 502 }),
  });
  await assert.rejects(client.request("https://example.test/api/jobs"), /本站/);
  await assert.rejects(client.json("/api/jobs"), /非 JSON/);
});

test("导入多批本机授权结果保留代理定义，并去除完全相同的重复定义", async () => {
  const proxy = { proxy_key: "proxy-one", protocol: "socks5", host: "fixture.local", port: 1080 };
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse(access);
      return jsonResponse({
        accounts: JSON.parse(options.body).ids.map((id) => ({ name: id, proxy_key: "proxy-one" })),
        proxies: [proxy],
      });
    },
  });
  const result = await client.completed(Array.from({ length: 201 }, (_, index) => `job-${index}`));
  assert.equal(result.accounts.length, 201);
  assert.deepEqual(result.proxies, [proxy]);
  assert.ok(Number.isFinite(Date.parse(result.exported_at)));
});

test("取消的业务请求不会在 bootstrap 完成后重新发送", async () => {
  let resolveBootstrap;
  let businessCalls = 0;
  const bootstrap = new Promise((resolve) => { resolveBootstrap = resolve; });
  const controller = new AbortController();
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") return bootstrap;
      businessCalls += 1;
      return jsonResponse({});
    },
  });
  const request = client.request("/api/jobs/batch", { method: "POST", body: "{}", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  resolveBootstrap(jsonResponse(access));
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(businessCalls, 0);
});

test("切换 Key 前先读取当前会话 CSRF，过期 Cookie 允许直接登录", async () => {
  let bootstrapCalls = 0;
  let authHeaders;
  const client = createConsoleClient({
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/bootstrap") {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) return jsonResponse({
          identity: { kind: "guest", id: "guest-1" },
          csrf: "guest-csrf",
          modules: {},
        });
        return jsonResponse({
          identity: { kind: "key", id: "key-1" },
          csrf: "key-csrf",
          modules: { authorization: true },
        });
      }
      assert.equal(url, "/api/auth/key-session");
      authHeaders = options.headers;
      return jsonResponse({ identity: { kind: "key", id: "key-1" }, csrf: "key-csrf" });
    },
  });
  await client.loginWithKey("KEY-1");
  assert.equal(authHeaders.get("x-csrf-token"), "guest-csrf");

  let expiredAuthHeaders;
  let expiredBootstraps = 0;
  const expiredClient = createConsoleClient({
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/bootstrap") {
        expiredBootstraps += 1;
        if (expiredBootstraps === 1) return jsonResponse({ error: "过期" }, 401);
        return jsonResponse({
          identity: { kind: "admin", id: "admin-1" },
          csrf: "admin-csrf",
          modules: {},
        });
      }
      expiredAuthHeaders = options.headers;
      return jsonResponse({ identity: { kind: "admin", id: "admin-1" }, csrf: "admin-csrf" });
    },
  });
  await expiredClient.loginAdmin("admin", "password");
  assert.equal(expiredAuthHeaders.get("x-csrf-token"), null);
});

test("切换身份会取消旧业务请求，旧 Key 结果不会回写", async () => {
  let bootstrapCalls = 0;
  let oldRequestAborted = false;
  const client = createConsoleClient({
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/bootstrap") {
        bootstrapCalls += 1;
        return jsonResponse(bootstrapCalls < 2
          ? { identity: { kind: "key", id: "key-a", scope: "key:key-a" }, csrf: "csrf-a", modules: { authorization: true } }
          : { identity: { kind: "key", id: "key-b", scope: "key:key-b" }, csrf: "csrf-b", modules: { authorization: true } });
      }
      if (url === "/api/auth/key-session") {
        return jsonResponse({ identity: { kind: "key", id: "key-b" }, csrf: "csrf-b" });
      }
      if (url === "/api/jobs") {
        return new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            oldRequestAborted = true;
            reject(options.signal.reason);
          }, { once: true });
        });
      }
      return jsonResponse({});
    },
  });
  await client.bootstrap();
  const oldRequest = client.json("/api/jobs");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await client.loginWithKey("KEY-B");
  await assert.rejects(oldRequest, { name: "AbortError", code: "identity_changed" });
  assert.equal(oldRequestAborted, true);
  assert.equal(client.access.identity.id, "key-b");
});

test("裸 NDJSON 响应在读到响应头后仍随身份切换取消", async () => {
  let identity = "key-a";
  let canceled = false;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") {
        return jsonResponse({ identity: { kind: "key", id: identity }, csrf: "fixture-csrf" });
      }
      if (url === "/api/auth/key-session") {
        identity = "key-b";
        return jsonResponse({});
      }
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"type":"progress"}\n')); },
        cancel() { canceled = true; },
      }));
    },
  });
  const response = await client.request("/api/v1/relogin");
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  const next = reader.read();
  const rejected = assert.rejects(next, { name: "AbortError", code: "identity_changed" });
  await client.loginWithKey("fixture-key-b");
  await rejected;
  assert.equal(canceled, true);
});
