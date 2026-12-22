import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";

function makeProbe({ result = { results: [] }, waitForAbort = false } = {}) {
  const calls = [];
  let closed = false;
  let closeCount = 0;
  let abortObserved = false;
  let resolveAbort;
  const abortPromise = new Promise((resolve) => { resolveAbort = resolve; });
  return {
    calls,
    get closed() { return closed; },
    get closeCount() { return closeCount; },
    get abortObserved() { return abortObserved; },
    async check(text, { signal } = {}) {
      calls.push({ text, signal });
      if (!waitForAbort) return result;
      if (signal?.aborted) {
        abortObserved = true;
        resolveAbort();
        throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
      }
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortObserved = true;
          resolveAbort();
          reject(Object.assign(new Error("请求已取消"), { name: "AbortError" }));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    async close() {
      closed = true;
      closeCount += 1;
      resolveAbort();
    },
    abortPromise,
  };
}

test("代理池测活接口：管理员通过，使用请求文本并保持返回结构", async (t) => {
  const probe = makeProbe({
    result: {
      results: [{
        index: 0, label: "http://proxy-a.example:8080", ok: true,
        latencyMs: 3, status: 200, ip: "192.0.2.10", error: null,
      }],
    },
  });
  const fixture = await createAdminFixture({ proxyProbe: probe });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const response = await admin.request("/api/admin/proxy-pool/check", {
    text: "http://user:secret@proxy-a.example:8080\nhttp://proxy-b.example:8080",
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.deepEqual(response.data.results[0], probeResultWithoutSecret(response.data.results[0]));
  assert.equal(probe.calls.length, 1);
  assert.equal(probe.calls[0].text.includes("secret"), true);
  assert.equal(JSON.stringify(response.data).includes("secret"), false);
});

test("代理池设置保存：多行规范化去重，读取和返回不回显凭据", async (t) => {
  const probe = makeProbe({ result: { results: [] } });
  const fixture = await createAdminFixture({ proxyProbe: probe });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const saved = await admin.request("/api/admin/settings", {
    integrations: {
      proxyUrl: [
        "http://user:secret@proxy-a.example:8080",
        "proxy-a.example:8080",
        "socks5h://proxy-b.example:1080",
      ].join("\n"),
    },
  }, { method: "PATCH" });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(JSON.stringify(saved.data).includes("secret"), false);

  const settings = await admin.request("/api/admin/settings");
  assert.equal(settings.status, 200);
  assert.equal(settings.data.integrations.proxyUrl.configured, true);
  assert.equal(JSON.stringify(settings.data).includes("secret"), false);
  const invalid = await admin.request("/api/admin/settings", {
    integrations: { proxyUrl: false },
  }, { method: "PATCH" });
  assert.equal(invalid.status, 400);

  // 省略 text 时必须把已保存的配置传给测活服务；代理秘密只存在服务端内存/密文设置中。
  const checked = await admin.request("/api/admin/proxy-pool/check", {});
  assert.equal(checked.status, 200, JSON.stringify(checked.data));
  assert.equal(probe.calls.length, 1);
  assert.match(probe.calls[0].text, /proxy-a\.example/);
  assert.match(probe.calls[0].text, /proxy-b\.example/);
  assert.equal(JSON.stringify(checked.data).includes("secret"), false);
});

test("代理池测活接口权限与输入合同", async (t) => {
  const probe = makeProbe({ result: { results: [] } });
  const fixture = await createAdminFixture({ proxyProbe: probe });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const noCsrf = await admin.request("/api/admin/proxy-pool/check", {
    text: "proxy.example:8080",
  }, { omitCsrf: true });
  assert.equal(noCsrf.status, 403);
  assert.equal(probe.calls.length, 0);

  const guest = fixture.client();
  assert.ok([200, 201].includes((await guest.guest()).status));
  assert.equal((await guest.request("/api/admin/proxy-pool/check", {
    text: "proxy.example:8080",
  })).status, 403);
  assert.equal(probe.calls.length, 0);

  const key = (await admin.request("/api/admin/keys", {
    name: "代理池测试", modules: ["authorization"], maxConcurrency: 1,
  })).data;
  const keyClient = fixture.client();
  assert.ok([200, 201].includes((await keyClient.key(key.secret)).status));
  assert.equal((await keyClient.request("/api/admin/proxy-pool/check", {
    text: "proxy.example:8080",
  })).status, 403);
  assert.equal(probe.calls.length, 0);

  const invalid = await admin.request("/api/admin/proxy-pool/check", { text: 42 });
  assert.equal(invalid.status, 400);
  assert.equal(probe.calls.length, 0);
});

test("请求断开会取消代理池测活，应用关闭会关闭 probe", async (t) => {
  const probe = makeProbe({ waitForAbort: true });
  const fixture = await createAdminFixture({ proxyProbe: probe });
  t.after(() => fixture.close());
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const controller = new AbortController();
  const request = fetch(`${fixture.baseUrl}/api/admin/proxy-pool/check`, {
    method: "POST",
    headers: {
      cookie: admin.cookie,
      "x-csrf-token": admin.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "proxy.example:8080" }),
    signal: controller.signal,
  });
  await waitFor(() => probe.calls.length === 1);
  controller.abort();
  await assert.rejects(request, (error) => error?.name === "AbortError");
  await Promise.race([probe.abortPromise, delay(2_000)]);
  assert.equal(probe.abortObserved, true);

  await fixture.app.close();
  assert.equal(probe.closed, true);
  assert.equal(probe.closeCount, 1);
});

function probeResultWithoutSecret(result) {
  return {
    index: result.index,
    label: result.label,
    ok: result.ok,
    latencyMs: result.latencyMs,
    status: result.status,
    ip: result.ip,
    error: result.error,
  };
}

async function waitFor(check, timeout = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error("等待代理池测活请求超时");
}
