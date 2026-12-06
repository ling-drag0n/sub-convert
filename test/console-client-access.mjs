import assert from "node:assert/strict";
import test from "node:test";
import { createConsoleClient } from "../web/src/api/console-client.mjs";
import { refreshCredential } from "../web/src/studio/api/refresh.mjs";

const keyAccess = {
  identity: { kind: "key", id: "key-fixture" },
  csrf: "csrf-fixture",
  modules: { authorization: true },
};

function jsonResponse(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("模块 403 会刷新能力但不重放原请求，停用策略立即反映到快照", async () => {
  let bootstraps = 0;
  let businessCalls = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") {
        bootstraps += 1;
        return jsonResponse({
          ...keyAccess,
          modules: bootstraps === 1 ? { authorization: true } : { authorization: false },
          policyVersion: bootstraps,
        });
      }
      businessCalls += 1;
      return jsonResponse({
        error: "当前模块已关闭",
        code: "module_forbidden",
      }, 403);
    },
  });

  const response = await client.request("/api/jobs");

  assert.equal(response.status, 403);
  assert.equal(businessCalls, 1);
  assert.equal(bootstraps, 2);
  assert.equal(client.access.modules.authorization, false);
});

test("来源或 CSRF 403 不刷新能力，也不会把当前身份标记为失效", async () => {
  for (const code of ["origin_forbidden", "csrf_failed"]) {
    let bootstraps = 0;
    const client = createConsoleClient({
      fetchImpl: async (url) => {
        if (url === "/api/bootstrap") {
          bootstraps += 1;
          return jsonResponse(keyAccess);
        }
        return jsonResponse({ error: "请求被拒绝", code }, 403);
      },
    });

    const response = await client.request("/api/jobs", { method: "POST", body: "{}" });

    assert.equal(response.status, 403);
    assert.equal(bootstraps, 1);
    assert.equal(client.access.identity.kind, "key");
  }
});

test("已取消的身份切换不发请求，也不清空当前工作区身份", async () => {
  let requests = 0;
  const client = createConsoleClient({
    fetchImpl: async () => { requests += 1; return jsonResponse(keyAccess); },
  });
  await client.bootstrap();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.loginWithKey("fixture-key", { signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(client.loginAdmin("fixture", "password", { signal: controller.signal }), { name: "AbortError" });
  assert.equal(requests, 1);
  assert.equal(client.access.identity.kind, "key");
  assert.equal(client.access.identity.id, keyAccess.identity.id);
});

test("Key 会话 401 进入 invalid，后续不会自动创建 guest 会话", async () => {
  let guestSessions = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(keyAccess);
      if (url === "/api/auth/guest-session") {
        guestSessions += 1;
        return jsonResponse({ identity: { kind: "guest" } }, 201);
      }
      return jsonResponse({ error: "Key 已失效", code: "key_session_invalid" }, 401);
    },
  });

  const response = await client.request("/api/jobs");

  assert.equal(response.status, 401);
  assert.equal(client.access.identity.kind, "invalid");
  await assert.rejects(client.request("/api/jobs"), /会话已失效/);
  assert.equal(guestSessions, 0);
});

test("刷新时 bootstrap 的失效会话错误保留原始 status、code、message", async () => {
  const client = createConsoleClient({
    fetchImpl: async (url) => url === "/api/bootstrap"
      ? jsonResponse({ error: "Key 已失效", code: "key_session_invalid" }, 401)
      : jsonResponse({ access_token: "unexpected" }),
  });

  await assert.rejects(
    refreshCredential({ provider: "openai", accountType: "oauth", refreshToken: "RT_FIXTURE" }, {
      fetchImpl: (url, options) => client.request(url, options),
    }),
    (error) => error.status === 401
      && error.code === "key_session_invalid"
      && error.message === "Key 已失效",
  );
});

test("刷新响应兼容控制台扁平错误 envelope，真实网络异常才归类为 network_error", async () => {
  await assert.rejects(
    refreshCredential({ provider: "openai", accountType: "oauth", refreshToken: "RT_FIXTURE" }, {
      fetchImpl: async () => jsonResponse({ error: "CSRF 校验失败", code: "csrf_failed" }, 403),
    }),
    (error) => error.status === 403
      && error.code === "csrf_failed"
      && error.message === "CSRF 校验失败",
  );

  await assert.rejects(
    refreshCredential({ provider: "openai", accountType: "oauth", refreshToken: "RT_FIXTURE" }, {
      fetchImpl: async () => {
        throw new TypeError("offline fixture");
      },
    }),
    (error) => error.code === "network_error" && error.status === undefined,
  );
});
