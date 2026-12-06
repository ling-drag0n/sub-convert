import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createConsoleClient } from "../web/src/api/console-client.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

async function withTestDeadline(promise, milliseconds = 150) {
  return Promise.race([
    promise,
    delay(milliseconds).then(() => {
      throw new Error("测试超时：请求没有按合同结束");
    }),
  ]);
}

{
  const gate = deferred();
  let calls = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      assert.equal(url, "/api/bootstrap");
      calls += 1;
      return gate.promise;
    },
  });
  const first = client.bootstrap();
  const second = client.bootstrap();
  gate.resolve(response({ token: "TOKEN-A", features: {} }));
  const [firstData, secondData] = await Promise.all([first, second]);
  assert.deepEqual(firstData, secondData);
  assert.equal(calls, 1, "并发 bootstrap 必须 singleflight");
}

{
  let calls = 0;
  const client = createConsoleClient({
    bootstrapTimeoutMs: 20,
    fetchImpl: async () => {
      calls += 1;
      return new Promise(() => {});
    },
  });
  await assert.rejects(withTestDeadline(client.bootstrap()), /超时/);
  assert.equal(calls, 1);
  const retry = client.bootstrap();
  await assert.rejects(withTestDeadline(retry), /超时/);
  assert.equal(calls, 2, "超时后必须清理 singleflight，允许重试");
}

{
  const gates = [];
  let requestOptions;
  const client = createConsoleClient({
    fetchImpl: async (url, options = {}) => {
      if (url !== "/api/bootstrap") {
        requestOptions = options;
        return response({ jobs: [] });
      }
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    },
  });
  const old = client.bootstrap();
  const fresh = client.bootstrap({ force: true });
  await delay(0);
  gates[0].resolve(response({
    identity: { kind: "key", id: "old" },
    csrf: "CSRF-OLD",
    modules: { authorization: true },
  }));
  gates[1].resolve(response({
    identity: { kind: "key", id: "new" },
    csrf: "CSRF-NEW",
    modules: { authorization: true },
  }));
  await Promise.all([old, fresh]);
  await client.request("/api/jobs", { method: "POST", body: "{}" });
  assert.equal(requestOptions.headers.get("x-csrf-token"), "CSRF-NEW", "旧响应不能覆盖强制重试 CSRF");
}

{
  const gate = deferred();
  const client = createConsoleClient({
    fetchImpl: async (url, options = {}) => {
      if (url === "/api/bootstrap") {
        options.signal?.addEventListener("abort", () => gate.reject(new DOMException("aborted", "AbortError")), { once: true });
        return gate.promise;
      }
      throw new Error(`unexpected request: ${url}`);
    },
  });
  const abortController = new AbortController();
  const first = client.bootstrap({ signal: abortController.signal });
  const second = client.bootstrap();
  abortController.abort();
  gate.resolve(response({ token: "TOKEN-SHARED", features: {} }));
  await assert.rejects(first, /aborted|取消/i);
  assert.equal((await second).token, "TOKEN-SHARED", "一个消费者取消不能误杀其他消费者");
}

{
  const gate = deferred();
  let businessCalls = 0;
  const client = createConsoleClient({
    fetchImpl: async (url) => {
      if (url === "/api/bootstrap") return gate.promise;
      businessCalls += 1;
      return response({});
    },
  });
  const controller = new AbortController();
  const request = client.request("/api/jobs?page=1", { signal: controller.signal });
  await delay(0);
  controller.abort();
  gate.resolve(response({ token: "TOKEN-CANCELLED", features: {} }));
  await assert.rejects(request, /取消|aborted/i);
  assert.equal(businessCalls, 0, "业务请求在 bootstrap 完成前取消时不得发送");
}

await delay(0);
console.log("console bootstrap tests passed");
