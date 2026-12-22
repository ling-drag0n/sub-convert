import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { TlsFingerprintTransport } from "../src/tls-transport.mjs";

function fixture(onMessage = () => {}, options = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const state = { spawned: 0, terminated: 0, messages: [] };
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (line) => {
    const message = JSON.parse(line);
    state.messages.push(message);
    if (message.operation === "close") reply(message.id, {});
    else onMessage(message, reply, child);
  });
  function reply(id, result) {
    child.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
  }
  const transport = new TlsFingerprintTransport({
    profile: "chrome146", cloudflareSolver: false, responseGraceMs: 0,
    pythonResolver: async () => ({ command: "fixture-python", args: [] }),
    spawnImpl: () => { state.spawned += 1; return child; },
    terminateImpl: async () => {
      state.terminated += 1;
      child.signalCode = "SIGTERM";
      child.emit("exit", null, "SIGTERM");
      child.emit("close", null, "SIGTERM");
    },
    ...options,
  });
  return { transport, child, state };
}

test("并发首次请求只探测并启动一个 worker", async (t) => {
  let probes = 0;
  const { transport, state } = fixture(
    (message, reply) => reply(message.id, { echoed: message.value }),
    { pythonResolver: async () => { probes += 1; await delay(10); return { command: "python", args: [] }; } },
  );
  t.after(() => transport.close());
  const results = await Promise.all(Array.from({ length: 12 }, (_, value) => (
    transport.send({ operation: "fixture", value })
  )));
  assert.equal(probes, 1);
  assert.equal(state.spawned, 1);
  assert.deepEqual(results.map((result) => result.echoed), Array.from({ length: 12 }, (_, i) => i));
});

test("请求超时作废 worker 并等待清理，迟到响应不复活会话", async () => {
  const { transport, child, state } = fixture();
  const pending = transport.send({ operation: "fixture", timeoutMs: 20 });
  await assert.rejects(pending, { code: "TLS_WORKER_TIMEOUT" });
  await transport.close();
  assert.equal(state.terminated, 1);
  assert.equal(transport.pending.size, 0);
  assert.equal(transport.child, null);
  child.stdout.write('{"id":"1","ok":true,"result":{"late":true}}\n');
  await assert.rejects(transport.send({ operation: "fixture" }), { code: "TLS_TRANSPORT_CLOSED" });
  assert.equal(state.spawned, 1);
});

test("AbortSignal 取消整个有状态操作并单飞清理", async () => {
  const { transport, state } = fixture();
  const controller = new AbortController();
  const pending = transport.send({ operation: "fixture", timeoutMs: 5_000 }, { signal: controller.signal });
  await delay(1);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const a = transport.close();
  const b = transport.close();
  assert.equal(a, b);
  await Promise.all([a, b]);
  assert.equal(state.terminated, 1);
});

test("已取消的请求不探测运行时或建立新会话", async () => {
  let probes = 0;
  const { transport, state } = fixture(() => {}, {
    pythonResolver: async () => { probes += 1; return { command: "python", args: [] }; },
  });
  await assert.rejects(
    transport.request("GET", "http://fixture.invalid/", { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  assert.equal(probes, 0);
  assert.equal(state.spawned, 0);
  await transport.close();
});

test("stdin EPIPE 有稳定错误码，晚到 error 不成为未处理异常", async () => {
  const { transport, child, state } = fixture();
  const pending = transport.send({ operation: "fixture" });
  await delay(1);
  child.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
  await assert.rejects(pending, { code: "TLS_WORKER_IO_ERROR" });
  child.emit("error", new Error("late child error"));
  await transport.close();
  assert.equal(state.terminated, 1);
});

test("worker 诊断保留 systemCode 与 retryable", async () => {
  const { transport } = fixture((_message, _reply, worker) => {
    worker.stdout.write(`${JSON.stringify({
      id: "1",
      ok: false,
      code: "TLS_WORKER_IO_ERROR",
      error: "worker communication failed",
      diagnostics: {
        operation: "worker_io",
        systemCode: "EAGAIN",
        retryable: false,
      },
    })}\n`);
  });
  await assert.rejects(transport.send({ operation: "fixture" }), (error) => {
    assert.equal(error.code, "TLS_WORKER_IO_ERROR");
    assert.equal(error.diagnostics.systemCode, "EAGAIN");
    assert.equal(error.diagnostics.retryable, false);
    return true;
  });
  await transport.close();
});

test("同步 spawn 资源错误保留资源分类", async () => {
  const { transport } = fixture(() => {}, {
    spawnImpl: () => { throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" }); },
  });
  await assert.rejects(transport.send({ operation: "fixture" }), { code: "PYTHON_RESOURCE_UNAVAILABLE" });
  await transport.close();
});

test("异常解释器 resolver 永不返回时，启动与关闭仍有 deadline", async () => {
  const { transport, state } = fixture(() => {}, {
    pythonResolver: () => new Promise(() => {}), startupTimeoutMs: 20,
  });
  const pending = transport.send({ operation: "fixture" });
  await assert.rejects(pending, { code: "PYTHON_RUNTIME_PROBE_TIMEOUT" });
  await transport.close();
  assert.equal(state.spawned, 0);
  assert.equal(transport.closed, true);
});

test("close 对永不完成的启动 resolver 有限等待，并取消等待中的 send", async () => {
  const { transport, state } = fixture(() => {}, {
    pythonResolver: () => new Promise(() => {}),
    startupTimeoutMs: 20,
  });
  const pending = transport.send({ operation: "fixture" });
  await delay(1);
  const startedAt = Date.now();
  await transport.close();
  assert.ok(Date.now() - startedAt < 1_000);
  await assert.rejects(pending, { code: "TLS_TRANSPORT_CLOSED" });
  assert.equal(state.spawned, 0);
  assert.equal(transport.child, null);
});

test("close 后迟到的启动结果不会创建 worker", async () => {
  let releaseResolver;
  const { transport, state } = fixture(() => {}, {
    pythonResolver: () => new Promise((resolve) => { releaseResolver = resolve; }),
    startupTimeoutMs: 20,
  });
  const pending = transport.send({ operation: "fixture" });
  await delay(1);
  await transport.close();
  releaseResolver({ command: "late-python", args: [] });
  await assert.rejects(pending, { code: "TLS_TRANSPORT_CLOSED" });
  await delay(1);
  assert.equal(state.spawned, 0);
  assert.equal(transport.child, null);
});

test("worker 非法消息导致有界失败，不抛出监听器异常", async () => {
  for (const response of ["not-json\n", "null\n", "[]\n", '{"id":"1","ok":"yes"}\n']) {
    const { transport, child } = fixture();
    const pending = transport.send({ operation: "fixture" });
    await delay(1);
    child.stdout.write(response);
    await assert.rejects(pending, { code: "TLS_WORKER_INVALID_RESPONSE" });
    await transport.close();
  }
});

test("worker 请求队列有上限，拒绝超额不泄漏挂起请求", async () => {
  const { transport } = fixture();
  const pending = Array.from({ length: 16 }, () => (
    transport.send({ operation: "fixture" }).catch((error) => error)
  ));
  await delay(1);
  await assert.rejects(transport.send({ operation: "fixture" }), { code: "TLS_WORKER_BUSY" });
  await transport.close();
  assert.equal((await Promise.all(pending)).every((error) => error.code === "TLS_TRANSPORT_CLOSED"), true);
  assert.equal(transport.pending.size, 0);
});

test("close 等待已经开始的 worker 树清理并传播清理错误", async () => {
  let release;
  const cleanup = new Promise((resolve) => { release = resolve; });
  const { transport } = fixture(() => {}, {
    terminateImpl: async () => { await cleanup; throw new Error("fixture cleanup failure"); },
  });
  const pending = transport.send({ operation: "fixture", timeoutMs: 10 });
  await assert.rejects(pending, { code: "TLS_WORKER_TIMEOUT" });
  let done = false;
  const close = transport.close().finally(() => { done = true; });
  const rejected = assert.rejects(close, /fixture cleanup failure/);
  await delay(10);
  assert.equal(done, false);
  release();
  await rejected;
});

test("Python 本地故障不包装成代理错误，正常透传 header 不误报", async () => {
  const proxy = "http://fixture.proxy:8080";
  for (const code of [
    "PYTHON_RUNTIME_UNAVAILABLE", "PYTHON_RUNTIME_PROBE_TIMEOUT",
    "PYTHON_RESOURCE_UNAVAILABLE", "TLS_WORKER_EXITED",
  ]) {
    const transport = new TlsFingerprintTransport({ profile: "chrome146", cloudflareSolver: false });
    transport.configure = async () => { throw Object.assign(new Error("Timeout: fixture local error"), { code }); };
    await assert.rejects(transport.prepareProxy(proxy, "http://fixture.invalid/"), { code });
    await transport.close();
  }
  const transport = new TlsFingerprintTransport({ profile: "chrome146", cloudflareSolver: false });
  transport.configure = async () => {};
  transport.request = async () => ({
    status: 200,
    headers: new Headers({ "content-type": "text/html", "cf-mitigated": "challenge" }),
    text: async () => "<html><title>Check your email</title><input name=\"code\"></html>",
  });
  assert.equal(await transport.prepareProxy(proxy, "http://fixture.invalid/"), new URL(proxy).href);
  transport.request = async () => ({ status: 503, headers: new Headers(), text: async () => "service unavailable" });
  await assert.rejects(transport.prepareProxy(proxy, "http://fixture.invalid/"), { code: "PROXY_VALIDATION_FAILED" });
  await transport.close();
});
