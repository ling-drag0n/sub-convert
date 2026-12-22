import assert from "node:assert/strict";
import test from "node:test";

import { createProxyPoolProbe } from "../src/console/application/proxy-pool-probe.mjs";

const proxyA = "http://user:pass@proxy-a.example:8080";
const proxyB = "http://proxy-b.example:8081";

test("单条代理成功并返回脱敏标签与出口 IP", async () => {
  const calls = [];
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => new FakeTransport({
      calls,
      attemptId,
      response: { status: 200, body: { ip: "203.0.113.10" } },
    }),
    now: monotonicNow(),
  });

  const result = await service.check(proxyA);
  assert.equal(result.results.length, 1);
  assert.deepEqual(result.results[0], {
    index: 0,
    label: "http://proxy-a.example:8080",
    ok: true,
    latencyMs: 1,
    status: 200,
    ip: "203.0.113.10",
    error: null,
  });
  assert.equal(calls[0].proxy, `${proxyA}/`);
  assert.equal(calls[0].target, "https://api.ipify.org?format=json");
  assert.equal(calls[0].attemptId.length, 36);
  await service.close();
});

test("多条代理保留输入顺序、限制并发并隔离单条失败", async () => {
  const state = { active: 0, maxActive: 0, requests: [], closed: 0 };
  const pending = [];
  const service = createProxyPoolProbe({
    concurrency: 2,
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => new FakeTransport({
      attemptId,
      state,
    request: (proxy) => new Promise((resolve) => pending.push({ proxy, resolve })),
    }),
    now: monotonicNow(),
  });

  const operation = service.check([proxyA, proxyB, "http://proxy-c.example:8082"]);
  await eventually(() => pending.length === 2);
  assert.equal(state.maxActive, 2);
  for (const item of pending.splice(0, 2)) {
    item.resolve({
      status: item.proxy.includes("proxy-b") ? 503 : 200,
      body: item.proxy.includes("proxy-b") ? {} : { ip: "203.0.113.11" },
    });
  }
  await eventually(() => pending.length === 1);
  pending[0].resolve({ status: 200, body: { ip: "203.0.113.12" } });
  const result = await operation;

  assert.deepEqual(result.results.map(({ index, ok, status, ip, error }) => ({
    index, ok, status, ip, error,
  })), [
    { index: 0, ok: true, status: 200, ip: "203.0.113.11", error: null },
    { index: 1, ok: false, status: 503, ip: null, error: "HTTP 503" },
    { index: 2, ok: true, status: 200, ip: "203.0.113.12", error: null },
  ]);
  assert.equal(state.active, 0);
  assert.equal(state.closed, 3);
  await service.close();
});

test("sid 模板为每条测活生成独立 UUID，不复用授权环境", async () => {
  const configured = [];
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => new FakeTransport({
      attemptId,
      onConfigure: (proxy) => configured.push({ proxy, attemptId }),
      response: { status: 200, body: { ip: "203.0.113.13" } },
    }),
    now: monotonicNow(),
  });

  await service.check([
    "http://sid-{sid}:pass@proxy-a.example:8080",
    "http://sid-{sid}:pass@proxy-b.example:8081",
  ]);
  assert.equal(configured.length, 2);
  assert.notEqual(configured[0].attemptId, configured[1].attemptId);
  assert.match(configured[0].proxy, /^http:\/\/sid-[0-9a-f]{16}:pass@proxy-a\.example:8080\/$/);
  assert.match(configured[1].proxy, /^http:\/\/sid-[0-9a-f]{16}:pass@proxy-b\.example:8081\/$/);
  await service.close();
});

test("configure 失败、响应 JSON 无 IP 和请求异常都归类为固定错误", async () => {
  let sequence = 0;
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => {
      const index = sequence++;
      return new FakeTransport({
        attemptId,
        failConfigure: index === 0,
        requestError: index === 1 ? new Error("secret@proxy-password leaked") : null,
        response: { status: 200, body: {} },
      });
    },
    now: monotonicNow(),
  });

  const result = await service.check([
    "http://proxy-a.example:8080",
    "http://proxy-b.example:8081",
    "http://proxy-c.example:8082",
  ]);
  assert.equal(result.results.length, 3);
  assert.ok(result.results.every(({ error }) => error === "响应缺少有效 IP" || error === "代理配置失败" || error === "代理请求失败"));
  assert.ok(result.results.every(({ error }) => !String(error).includes("secret@")));
  await service.close();
});

test("超时释放 transport，且不依赖 request 的 HTTP timeout", async () => {
  let transport;
  const service = createProxyPoolProbe({
    timeoutMs: 10,
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => {
      transport = new FakeTransport({ attemptId, hangConfigure: true });
      return transport;
    },
    now: monotonicNow(),
  });

  const result = await service.check(proxyA);
  assert.equal(result.results[0].index, 0);
  assert.equal(result.results[0].label, "http://proxy-a.example:8080");
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].status, null);
  assert.equal(result.results[0].ip, null);
  assert.equal(result.results[0].error, "代理测活超时");
  assert.ok(result.results[0].latencyMs >= 0);
  assert.equal(transport.closed, true);
  await service.close();
});

test("取消和服务关闭都会结束本轮并释放 transport", async () => {
  let transport;
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => {
      transport = new FakeTransport({ attemptId, hangConfigure: true });
      return transport;
    },
    now: monotonicNow(),
  });
  const controller = new AbortController();
  const operation = service.check(proxyA, { signal: controller.signal });
  await eventually(() => transport);
  controller.abort();
  await assert.rejects(operation, { name: "AbortError" });
  assert.equal(transport.closed, true);

  let closingTransport;
  const closing = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => {
      closingTransport = new FakeTransport({ attemptId, hangConfigure: true });
      return closingTransport;
    },
    now: monotonicNow(),
  });
  const closingOperation = closing.check(proxyA);
  await eventually(() => closingTransport);
  await closing.close();
  await assert.rejects(closingOperation, { name: "AbortError" });
  assert.equal(closingTransport.closed, true);
});

test("非法输入被拒绝，并发 check 返回 409", async () => {
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: ({ attemptId }) => new FakeTransport({ attemptId, hangConfigure: true }),
    now: monotonicNow(),
  });
  await assert.rejects(service.check({ invalid: true }), { status: 400, code: "proxy_pool_invalid" });

  const first = service.check(proxyA);
  await assert.rejects(service.check(proxyB), { status: 409, code: "proxy_probe_busy" });
  await service.close();
  await assert.rejects(first, { name: "AbortError" });
});

test("取消会等待全部连接退出，再允许下一轮测活", async () => {
  const closeGates = [];
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: () => ({
      configure: async () => new Promise(() => {}),
      request: async () => {},
      close: () => new Promise((resolve) => closeGates.push(resolve)),
    }),
  });
  const controller = new AbortController();
  let settled = false;
  const operation = service.check([proxyA, proxyB], { signal: controller.signal });
  const completion = operation.then(() => { settled = true; }, () => { settled = true; });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await eventually(() => closeGates.length === 2);
    closeGates[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "第二条连接仍在清理，整轮不得提前结束");
    await assert.rejects(service.check(proxyA), { status: 409 });
  } finally {
    closeGates.forEach((resolve) => resolve());
    await completion;
    await service.close();
  }
  await assert.rejects(operation, { name: "AbortError" });
});

test("Profile 发现期间也可取消，已取消的请求不启动测活连接", async () => {
  let created = 0;
  const service = createProxyPoolProbe({
    getProfiles: () => new Promise(() => {}),
    createTransport: () => { created += 1; },
  });
  const controller = new AbortController();
  const operation = service.check(proxyA, { signal: controller.signal });
  controller.abort();
  await assert.rejects(operation, { name: "AbortError" });
  assert.equal(created, 0);
  await service.close();
});

test("进程清理异常使用固定文案，不返回伪成功或反射凭据", async () => {
  const service = createProxyPoolProbe({
    getProfiles: async () => ["chrome146"],
    createTransport: () => ({
      configure: async () => {},
      request: async () => makeResponse({ status: 200, body: { ip: "192.0.2.10" } }),
      close: async () => { throw new Error("user:secret@proxy.fixture"); },
    }),
  });
  await assert.rejects(service.check(proxyA), {
    code: "PROXY_PROBE_CLEANUP", message: "代理测活进程清理失败",
  });
  await service.close();
});

class FakeTransport {
  constructor({
    attemptId,
    calls,
    state,
    response = { status: 200, body: { ip: "203.0.113.1" } },
    request,
    requestError,
    failConfigure = false,
    hangConfigure = false,
    onConfigure,
  }) {
    this.attemptId = attemptId;
    this.calls = calls;
    this.state = state;
    this.response = response;
    this.requestImpl = request;
    this.requestError = requestError;
    this.failConfigure = failConfigure;
    this.hangConfigure = hangConfigure;
    this.onConfigure = onConfigure;
    this.closed = false;
    this.proxy = null;
  }

  async configure(proxy) {
    this.proxy = proxy;
    this.onConfigure?.(proxy);
    this.calls?.push({ proxy, target: null, attemptId: this.attemptId, closed: this.closed });
    if (this.state) {
      this.state.active += 1;
      this.state.maxActive = Math.max(this.state.maxActive, this.state.active);
    }
    if (this.hangConfigure) return new Promise(() => {});
    if (this.failConfigure) throw new Error("secret@proxy-password");
  }

  async request(_method, target) {
    this.calls?.at(-1) && (this.calls.at(-1).target = target);
    if (this.requestError) throw this.requestError;
    if (this.requestImpl) {
      const response = await this.requestImpl(this.proxy);
      this.state.active -= 1;
      return makeResponse(response);
    }
    this.state && (this.state.active -= 1);
    return makeResponse(this.response);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.state) this.state.closed += 1;
  }
}

function makeResponse({ status, body }) {
  return {
    status,
    async json() {
      return body;
    },
  };
}

function monotonicNow() {
  let value = 0;
  return () => value++;
}

async function eventually(predicate, timeoutMs = 500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started >= timeoutMs) throw new Error("fixture did not reach expected state");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
