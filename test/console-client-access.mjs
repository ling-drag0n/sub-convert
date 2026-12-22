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

function activityTarget() {
  const listeners = new Map();
  return {
    visibilityState: "visible",
    addEventListener(name, handler) { listeners.set(name, handler); },
    removeEventListener(name, handler) {
      if (listeners.get(name) === handler) listeners.delete(name);
    },
    emit(name, overrides) { return listeners.get(name)?.({ isTrusted: true, ...overrides }); },
  };
}

test("可见页的真实输入按分钟合并续期，后台轮询、隐藏页和访客均不续期", async () => {
  const page = activityTarget();
  let now = 10_000;
  let renewals = 0;
  let kind = "visitor";
  const client = createConsoleClient({
    now: () => now,
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse({ identity: { kind }, csrf: `csrf-${kind}` });
      if (url === "/api/jobs" || url === "/api/jobs/query") return jsonResponse({ jobs: [] });
      assert.equal(url, "/api/auth/session/renew");
      assert.equal(options.method, "POST");
      assert.equal(options.credentials, "include");
      assert.equal(options.headers.get("x-csrf-token"), `csrf-${kind}`);
      renewals++;
      return jsonResponse({ expiresAt: new Date(now + 3_600_000).toISOString() });
    },
  });
  const dispose = client.watchActivity(page);
  for (kind of ["visitor", "guest", "admin"]) {
    await client.bootstrap({ force: true });
    if (kind !== "admin") await page.emit("pointerdown");
  }
  await client.json("/api/jobs");
  await client.json("/api/jobs/query", { method: "POST", body: "{}" });
  await page.emit("click", { isTrusted: false });
  await page.emit("keydown", { repeat: true });
  page.visibilityState = "hidden";
  await page.emit("pointerdown");
  assert.equal(renewals, 0);
  page.visibilityState = "visible";
  await Promise.all([page.emit("pointerdown"), page.emit("click"), page.emit("input")]);
  assert.equal(renewals, 1);
  assert.equal((await client.bootstrap()).identity.expiresAt, new Date(now + 3_600_000).toISOString());
  now += 59_999;
  await page.emit("wheel");
  assert.equal(renewals, 1);
  now++;
  await page.emit("keydown");
  assert.equal(renewals, 2);
  kind = "key";
  await client.bootstrap({ force: true });
  await page.emit("input");
  assert.equal(renewals, 3);
  dispose();
  now += 120_000;
  await page.emit("click");
  assert.equal(renewals, 3);
});

test("续期临时失败等下一次操作，已过期会话不再续期或静默创建 guest", async () => {
  const page = activityTarget();
  let now = 1_000;
  let attempts = 0;
  const client = createConsoleClient({
    now: () => now,
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(keyAccess);
      assert.equal(url, "/api/auth/session/renew");
      return ++attempts === 1 ? jsonResponse({ error: "offline" }, 503)
        : jsonResponse({ code: "session_expired" }, 401);
    },
  });
  const dispose = client.watchActivity(page);
  await client.bootstrap();
  await page.emit("click");
  assert.equal(client.access.identity.kind, "key");
  now += 5_000;
  await page.emit("wheel");
  assert.equal(client.access.identity.kind, "invalid");
  assert.equal(client.access.identity.reason, "session_expired");
  await page.emit("click");
  await assert.rejects(client.ensureSession(), (error) => error.status === 401);
  assert.equal(attempts, 2);
  dispose();
});

test("退出时中止未完成的续期，迟到响应不会恢复旧身份", async () => {
  const page = activityTarget();
  let loggedIn = true;
  const pending = Promise.withResolvers();
  let renewalSignal;
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse(loggedIn ? keyAccess : { identity: { kind: "visitor" } });
      if (url === "/api/auth/session/renew") {
        renewalSignal = options.signal;
        return pending.promise;
      }
      assert.equal(url, "/api/auth/key-session");
      loggedIn = false;
      return jsonResponse(null, 204);
    },
  });
  const dispose = client.watchActivity(page);
  await client.bootstrap();
  const renewing = page.emit("click");
  await client.logoutKey();
  assert.equal(renewalSignal.aborted, true);
  pending.resolve(jsonResponse({ expiresAt: "2099-01-01T00:00:00Z" }));
  await renewing;
  assert.deepEqual(client.access.identity, { kind: "visitor" });
  dispose();
});

test("同一工作区更换会话后，旧续期的 401 不会把新会话踢下线", async () => {
  const page = activityTarget();
  const pending = Promise.withResolvers();
  let csrf = "first-session";
  let firstSignal;
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse({ ...keyAccess, csrf });
      assert.equal(url, "/api/auth/session/renew");
      if (options.headers.get("x-csrf-token") === "first-session") {
        firstSignal = options.signal;
        return pending.promise;
      }
      return jsonResponse({ expiresAt: "2026-12-15T00:00:00Z" });
    },
  });
  const dispose = client.watchActivity(page);
  await client.bootstrap();
  const first = page.emit("click");
  csrf = "second-session";
  await client.bootstrap({ force: true });
  pending.resolve(jsonResponse({ code: "session_invalid" }, 401));
  await first;
  assert.equal(firstSignal.aborted, true);
  await page.emit("click");
  assert.equal(client.access.identity.kind, "key");
  assert.equal(client.access.identity.expiresAt, "2026-12-15T00:00:00Z");
  dispose();
});

test("退出会话的 204 响应即使带空流也不重新包装响应体", async () => {
  for (const kind of ["admin", "key"]) {
    let authenticated = true;
    let streamCanceled = false;
    const controller = new AbortController();
    const client = createConsoleClient({
      fetchImpl: async (url) => {
        if (url === "/api/bootstrap") {
          return jsonResponse({
            identity: { kind: authenticated ? kind : "visitor", id: "fixture" },
            csrf: authenticated ? "csrf-fixture" : "",
          });
        }
        assert.equal(url, kind === "admin" ? "/api/admin/session" : "/api/auth/key-session");
        authenticated = false;
        // 某些浏览器传输层会给 204 暴露空 ReadableStream；Response 构造器仍禁止该状态携带 body。
        return {
          status: 204,
          statusText: "No Content",
          headers: new Headers(),
          body: new ReadableStream({ cancel() { streamCanceled = true; } }),
        };
      },
    });
    try {
      await client.bootstrap();
      const snapshot = kind === "admin"
        ? await client.logoutAdmin({ signal: controller.signal })
        : await client.logoutKey({ signal: controller.signal });
      assert.equal(snapshot.identity.kind, "visitor");
      assert.equal(client.access.identity.kind, "visitor");
      assert.equal(streamCanceled, true, "无响应体状态应释放传输流");
    } finally {
      controller.abort();
    }
  }
});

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

test("工作区初始化等待正在进行的 Key/管理员登录，不并发创建 guest", async () => {
  for (const kind of ["key", "admin"]) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let identity = { kind: "visitor" };
    let guestSessions = 0;
    const client = createConsoleClient({
      fetchImpl: async (url) => {
        if (url === "/api/bootstrap") return jsonResponse({ identity });
        if (url === "/api/auth/guest-session") {
          guestSessions += 1;
          identity = { kind: "guest", id: "unexpected-guest" };
        } else {
          started.resolve();
          await release.promise;
          identity = { kind, id: "fixture-workspace" };
        }
        return jsonResponse({});
      },
    });
    const login = kind === "key"
      ? client.loginWithKey("fixture-key")
      : client.loginAdmin("fixture-admin", "fixture-password");
    await started.promise;
    const initialization = client.ensureSession();
    await new Promise((resolve) => setImmediate(resolve));
    const concurrentGuests = guestSessions;
    release.resolve();
    await login;
    assert.equal((await initialization).identity.kind, kind);
    assert.equal(concurrentGuests, 0, "身份切换期间不得创建 guest 会话");
    assert.equal(guestSessions, 0);
  }
});

test("访客初始化的旧 bootstrap 晚到时，不越过新 Key 登录创建 guest", async () => {
  const bootstrapStarted = Promise.withResolvers();
  const releaseBootstrap = Promise.withResolvers();
  const loginStarted = Promise.withResolvers();
  const releaseLogin = Promise.withResolvers();
  let identity = { kind: "visitor" };
  let bootstrapCalls = 0;
  let guestSessions = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") {
        const snapshot = { identity };
        if (++bootstrapCalls === 1) {
          bootstrapStarted.resolve();
          await releaseBootstrap.promise;
        }
        return jsonResponse(snapshot);
      }
      if (url === "/api/auth/key-session") {
        loginStarted.resolve();
        await releaseLogin.promise;
        identity = keyAccess.identity;
      } else {
        assert.equal(url, "/api/auth/guest-session");
        guestSessions += 1;
        identity = { kind: "guest", id: "unexpected-guest" };
      }
      return jsonResponse({});
    },
  });
  const initialization = client.ensureSession();
  await bootstrapStarted.promise;
  const login = client.loginWithKey("fixture-key");
  await loginStarted.promise;
  releaseBootstrap.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const concurrentGuests = guestSessions;
  releaseLogin.resolve();
  await login;
  assert.equal((await initialization).identity.kind, "key");
  assert.equal(concurrentGuests, 0);
  assert.equal(guestSessions, 0);
});

test("Key 登录失败后，等待中的工作区初始化正常建立 guest", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let identity = { kind: "visitor" };
  let guestSessions = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") return jsonResponse({ identity });
      if (url === "/api/auth/key-session") {
        started.resolve();
        await release.promise;
        return jsonResponse({ error: "fixture key invalid" }, 401);
      }
      assert.equal(url, "/api/auth/guest-session");
      guestSessions += 1;
      identity = { kind: "guest", id: "fixture-guest" };
      return jsonResponse({});
    },
  });
  const login = assert.rejects(client.loginWithKey("fixture-key"), /fixture key invalid/);
  await started.promise;
  const initialization = client.ensureSession();
  await new Promise((resolve) => setImmediate(resolve));
  const concurrentGuests = guestSessions;
  release.resolve();
  await login;
  assert.equal((await initialization).identity.kind, "guest");
  assert.equal(concurrentGuests, 0);
  assert.equal(guestSessions, 1);
});

test("取消工作区初始化等待不会取消正在进行的 Key 登录", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let identity = { kind: "visitor" };
  let guestSessions = 0;
  const client = createConsoleClient({
    fetchImpl: async (url, options) => {
      if (url === "/api/bootstrap") return jsonResponse({ identity });
      if (url === "/api/auth/guest-session") {
        guestSessions += 1;
        return jsonResponse({});
      }
      started.resolve();
      await release.promise;
      options.signal.throwIfAborted();
      identity = keyAccess.identity;
      return jsonResponse({});
    },
  });
  const login = client.loginWithKey("fixture-key");
  await started.promise;
  const controller = new AbortController();
  const initialization = client.ensureSession({ signal: controller.signal });
  controller.abort();
  await assert.rejects(initialization, { name: "AbortError" });
  release.resolve();
  assert.equal((await login).identity.kind, "key");
  assert.equal(guestSessions, 0);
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
