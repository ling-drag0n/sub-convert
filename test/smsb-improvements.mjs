import assert from "node:assert/strict";
import test from "node:test";

import { createSmsAutomation } from "../src/console/application/sms-automation.mjs";
import { createSmsBowerClient } from "../src/smsbower.mjs";
import { createSmsProvider } from "../src/sms-providers.mjs";

function responseFor(action, state) {
  if (action === "getNumber") return "ACCESS_NUMBER:activation-1:60123456789";
  if (action === "getStatus") return state.statuses.shift() || "STATUS_WAIT_CODE";
  if (action === "setStatus") {
    const status = state.lastUrl.searchParams.get("status");
    state.setStatuses.push(status);
    return {
      "1": "ACCESS_READY",
      "3": "ACCESS_RETRY_GET",
      "6": "ACCESS_ACTIVATION",
      "8": "ACCESS_CANCEL",
    }[status] || "BAD_STATUS";
  }
  return "BAD_ACTION";
}

function makeClient(state = {}) {
  const shared = {
    statuses: ["STATUS_WAIT_CODE", "STATUS_OK:OpenAI code 654321"],
    setStatuses: [],
    urls: [],
    ...state,
  };
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    shared.lastUrl = parsed;
    shared.urls.push(parsed);
    return new Response(responseFor(parsed.searchParams.get("action"), shared), { status: 200 });
  };
  return {
    state: shared,
    client: createSmsBowerClient({
      apiKey: "smsbower-test-key",
      apiBase: "https://sms.example/api",
      fetchImpl,
    }),
  };
}

test("SMSBower 使用官方状态 3 请求下一条短信，并保留 maxPrice", async () => {
  const { client, state } = makeClient();
  const order = await client.getNumber("dr", "1001", "0.42");
  assert.equal(order.requestId, "activation-1");
  assert.equal(state.urls[0].searchParams.get("maxPrice"), "0.42");

  assert.deepEqual(await client.getSms(order.requestId), { status: "waiting" });
  assert.deepEqual(await client.getSms(order.requestId), { status: "received", code: "654321" });
  assert.equal(await client.requestAnother(order.requestId), true);
  assert.deepEqual(state.setStatuses, ["3"]);
  assert.equal(await client.complete(order.requestId), true);
  assert.equal(await client.release(order.requestId), true);
  assert.deepEqual(state.setStatuses, ["3", "6", "8"]);
});

test("统一 SMS Provider 暴露 requestAnother，取号路径可强制价格上限而查询路径保留空值", async () => {
  const { state } = makeClient();
  const queryProvider = createSmsProvider("smsbower", {
    apiKey: "smsbower-test-key", service: "dr", country: "1001",
  }, { fetchImpl: async (url) => {
    const parsed = new URL(url);
    state.lastUrl = parsed;
    state.urls.push(parsed);
    return new Response(responseFor(parsed.searchParams.get("action"), state), { status: 200 });
  } });
  assert.equal(typeof queryProvider.requestAnother, "function");
  assert.equal(typeof queryProvider.listNumberOptions, "function");
  assert.throws(
    () => createSmsProvider("smsbower", {
      apiKey: "smsbower-test-key", service: "dr", country: "1001",
    }, { requireMaxPrice: true }),
    /请先查询 SMSBower 实时价格并选择国家/,
  );
});

test("首次查询 SMSBower 价格允许 maxPrice 为空，实际取号仍要求价格快照", async () => {
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    withLock: async (_email, callback) => callback(),
    providerOptions: {
      smsBowerApiBase: "https://sms.example/api",
      fetchImpl: async (url) => {
        const action = new URL(url).searchParams.get("action");
        if (action === "getPrices") return new Response(JSON.stringify({ 1001: { dr: { cost: 0.42, count: 3 } } }));
        if (action === "getCountries") return new Response(JSON.stringify({ data: [{ id: 1001, chn: "日本" }] }));
        return new Response("BAD_ACTION");
      },
    },
  });
  try {
    const result = await automation.options("smsbower", {
      apiKey: "smsbower-test-key", service: "dr", country: "1001",
    }, undefined, { source: "personal", scope: "key:test" });
    assert.equal(result.providerId, "smsbower");
    assert.equal(result.options[0].maxPrice, undefined);
    await assert.rejects(
      () => automation.acquire({ status: "phone", smsStatus: "idle", child: {}, scope: "key:test" }, "smsbower", {
        apiKey: "smsbower-test-key", service: "dr", country: "1001",
      }, { source: "personal" }),
      /请先查询 SMSBower 实时价格并选择国家/,
    );
  } finally {
    await automation.close();
  }
});

test("SMSBower 轮询状态映射覆盖 WAIT_RETRY、WAIT_RESEND、CANCEL 和 OK", async () => {
  const { client } = makeClient({
    statuses: ["STATUS_WAIT_RETRY:654321", "STATUS_WAIT_RESEND", "STATUS_CANCEL"],
  });
  assert.deepEqual(await client.getSms("activation-1"), { status: "waiting", lastCode: "654321" });
  assert.deepEqual(await client.getSms("activation-1"), { status: "waiting", canRequestAnother: true });
  await assert.rejects(
    () => client.getSms("activation-1"),
    (error) => error.terminal === true && error.code === "STATUS_CANCEL",
  );
});

test("SMSBower 429 按临时限流处理并读取 Retry-After", async () => {
  const client = createSmsBowerClient({
    apiKey: "smsbower-test-key",
    fetchImpl: async () => new Response("RATE_LIMIT", {
      status: 429,
      headers: { "retry-after": "7" },
    }),
  });
  await assert.rejects(
    () => client.getSms("activation-1"),
    (error) => error.terminal === false && error.retryAfterMs === 7_000,
  );
});

test("短信自动提交失败后，同一个验证码允许重试，不应被误判为重复码", async () => {
  let submitCalls = 0;
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    withLock: async (_email, callback) => callback(),
    pollIntervalMs: 1,
    timeoutMs: 200,
    submitInputLocked: async (job, body) => {
      assert.equal(body.action, "phone_otp");
      submitCalls += 1;
      if (submitCalls === 1) throw new Error("transient submit failure");
      job.status = "working";
    },
  });
  const job = {
    email: "smsb-retry@example.test",
    status: "phone_otp",
    smsStatus: "number_acquired",
    smsOrderId: "activation-1",
    smsNumber: "+60123456789",
    smsClient: {
      name: "SMSBower",
      getSms: async () => ({ status: "received", code: "654321" }),
      markReady: async () => true,
    },
    smsPollToken: null,
    smsLastSubmittedCode: null,
    child: {},
    outputPath: null,
    logs: "",
  };
  try {
    await automation.poll(job);
  } finally {
    await automation.close();
  }
  assert.equal(submitCalls, 2);
  assert.equal(job.status, "working");
});
