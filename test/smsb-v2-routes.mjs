import assert from "node:assert/strict";
import test from "node:test";

import { createSmsBowerClient } from "../src/smsbower.mjs";
import { createSmsProvider } from "../src/sms-providers.mjs";
import { createSmsAutomation } from "../src/console/application/sms-automation.mjs";

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("SMSBower V2 取号解析实际价格与订单元数据", async () => {
  const calls = [];
  const client = createSmsBowerClient({
    apiKey: "smsbower-test-key",
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed);
      return json({
        activationId: 414362165,
        phoneNumber: "60123456789",
        activationCost: "0.42",
        canGetAnotherSms: "1",
        activationTime: "2026-12-28 12:00:00",
        activationOperator: "operator-1",
      });
    },
  });

  const order = await client.getNumberV2("dr", "1001", "0.10", "0.50");
  assert.deepEqual(order, {
    requestId: "414362165",
    number: "+60123456789",
    activationCost: 0.42,
    canGetAnotherSms: true,
    activationTime: "2026-12-28 12:00:00",
    activationOperator: "operator-1",
  });
  assert.equal(calls[0].searchParams.get("action"), "getNumberV2");
  assert.equal(calls[0].searchParams.get("minPrice"), "0.10");
  assert.equal(calls[0].searchParams.get("maxPrice"), "0.50");
});

test("SMSBower V2 价格档位按国家、价格和库存展开", async () => {
  const client = createSmsBowerClient({
    apiKey: "smsbower-test-key",
    fetchImpl: async (url) => {
      const action = new URL(url).searchParams.get("action");
      if (action === "getPricesV2") {
        return json({
          7: { dr: { "0.18": 8, "0.25": 3 } },
          1001: { dr: { "0.42": 12 } },
        });
      }
      if (action === "getCountries") {
        return json({ data: [
          { id: 7, chn: "马来西亚", eng: "Malaysia" },
          { id: 1001, chn: "日本", eng: "Japan" },
        ] });
      }
      throw new Error(`unexpected action: ${action}`);
    },
  });

  const tiers = await client.getPriceTiers("dr");
  assert.deepEqual(tiers.map(({ country, title, price, count }) => ({ country, title, price, count })), [
    { country: "7", title: "马来西亚", price: 0.18, count: 8 },
    { country: "7", title: "马来西亚", price: 0.25, count: 3 },
    { country: "1001", title: "日本", price: 0.42, count: 12 },
  ]);
});

test("SMSBower Provider 规范化备用国家并按 priority 排序", () => {
  const provider = createSmsProvider("smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    routes: [
      { country: "1001", countryLabel: "日本", minPrice: "0.20", maxPrice: "0.50", priority: 2 },
      { country: "7", countryLabel: "马来西亚", minPrice: "", maxPrice: "0.25", priority: 1 },
    ],
  });
  assert.deepEqual(provider.getRoutes().map((route) => route.country), ["7", "1001"]);
  assert.equal(provider.getRoutes()[0].maxPrice, "0.25");
});

test("价格档位保存后不写入无效的 minPrice=0", async () => {
  const calls = [];
  const provider = createSmsProvider("smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    routes: [{ country: "7", countryLabel: "马来西亚", minPrice: "", maxPrice: "0.25", priority: 1 }],
  }, {
    smsBowerApiBase: "https://sms.example/api",
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      calls.push(parsed);
      if (parsed.searchParams.get("action") === "getNumberV2") {
        return json({ activationId: "order-min", phoneNumber: "60123456789", activationCost: "0.20" });
      }
      return new Response("ACCESS_READY");
    },
  });
  await provider.getNumberForRoute(provider.getRoutes()[0]);
  assert.equal(calls[0].searchParams.has("minPrice"), false);
  assert.equal(calls[0].searchParams.get("maxPrice"), "0.25");
});

test("实际成交价超过路线最高价时拒绝订单并保留订单号用于释放", async () => {
  const provider = createSmsProvider("smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    routes: [{ country: "1001", maxPrice: "0.50", priority: 1 }],
  }, {
    smsBowerApiBase: "https://sms.example/api",
    fetchImpl: async (url) => {
      const action = new URL(url).searchParams.get("action");
      if (action === "getNumberV2") {
        return json({ activationId: "order-over", phoneNumber: "60123456789", activationCost: "0.60" });
      }
      if (action === "setStatus") return new Response("ACCESS_CANCEL");
      return new Response("BAD_ACTION");
    },
  });
  await assert.rejects(
    () => provider.getNumberForRoute(provider.getRoutes()[0]),
    (error) => error.code === "WRONG_MAX_PRICE" && error.requestId === "order-over",
  );
});

test("多国家取号在无库存时切换到下一条路线", async () => {
  const calls = [];
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    submitInputLocked: async () => {},
    withLock: async (_email, callback) => callback(),
    providerOptions: {
      smsBowerApiBase: "https://sms.example/api",
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        calls.push(parsed);
        if (parsed.searchParams.get("action") === "getNumberV2"
          && parsed.searchParams.get("country") === "7") {
          return new Response("NO_NUMBERS", { status: 200 });
        }
        if (parsed.searchParams.get("action") === "getNumberV2") {
          return json({ activationId: "order-1001", phoneNumber: "60123456789", activationCost: "0.42", canGetAnotherSms: "1" });
        }
        if (parsed.searchParams.get("action") === "setStatus") return new Response("ACCESS_READY");
        throw new Error(`unexpected action: ${parsed.searchParams.get("action")}`);
      },
    },
  });
  const job = {
    scope: "key:test", email: "route@example.test", status: "phone", child: {}, logs: "",
    smsStatus: "idle", outputPath: null,
  };
  let acquiredNumber;
  try {
    await automation.acquire(job, "smsbower", {
      apiKey: "smsbower-test-key",
      service: "dr",
      routes: [
        { country: "7", maxPrice: "0.25", priority: 1 },
        { country: "1001", maxPrice: "0.50", priority: 2 },
      ],
    }, { source: "personal" });
    acquiredNumber = job.smsNumber;
  } finally {
    await automation.close();
  }
  assert.deepEqual(
    calls.filter((url) => url.searchParams.get("action") === "getNumberV2")
      .map((url) => url.searchParams.get("country")),
    ["7", "1001"],
  );
  assert.equal(acquiredNumber, "+60123456789");
});

test("备用订单取消失败会重试并记录，持续失败时保留订单且停止购买", async () => {
  for (const failAlways of [false, true]) {
    let cancelCalls = 0;
    const countries = [];
    const automation = createSmsAutomation({
      persistence: { saveMetadata: async () => {} },
      submitInputLocked: async () => {},
      withLock: async (_email, callback) => callback(),
      providerOptions: {
        smsBowerApiBase: "https://sms.example/api",
        fetchImpl: async (url) => {
          const parsed = new URL(url);
          if (parsed.searchParams.get("action") === "getNumberV2") {
            const country = parsed.searchParams.get("country");
            countries.push(country);
            return json({ activationId: `order-${country}`, phoneNumber: "60123456789", activationCost: country === "7" ? "0.60" : "0.42" });
          }
          if (parsed.searchParams.get("action") === "setStatus") {
            cancelCalls += 1;
            if (failAlways || cancelCalls === 1) return new Response("BAD_ACTION");
            return new Response("ACCESS_CANCEL");
          }
          throw new Error("unexpected mock action");
        },
      },
    });
    const job = { scope: "key:test", email: "cleanup@example.test", status: "phone", child: {}, logs: "", smsStatus: "idle", outputPath: null };
    const acquire = () => automation.acquire(job, "smsbower", {
      apiKey: "smsbower-test-key", service: "dr",
      routes: [{ country: "7", maxPrice: "0.25" }, { country: "1001", maxPrice: "0.50" }],
    });
    try {
      if (failAlways) {
        await assert.rejects(acquire, /订单取消失败/);
        assert.deepEqual(countries, ["7"]);
        assert.equal(cancelCalls, 2);
        assert.equal(job.smsOrderId, "order-7");
        assert.ok(job.smsClient);
        assert.match(job.logs, /平台控制台检查订单/);
        await assert.rejects(acquire, /订单取消失败/);
        assert.deepEqual(countries, ["7"]);
        assert.equal(cancelCalls, 4);
        assert.equal(job.smsOrderId, "order-7");
      } else {
        await acquire();
        assert.deepEqual(countries, ["7", "1001"]);
        assert.equal(cancelCalls, 2);
        assert.equal(job.smsOrderId, "order-1001");
      }
      assert.match(job.logs, /释放失败/);
      assert.match(job.logs, /正在重试/);
      assert.equal(job.logs.includes("smsbower-test-key"), false);
    } finally {
      await automation.close();
    }
    if (failAlways) {
      assert.equal(cancelCalls, 6);
      assert.equal(job.smsOrderId, "order-7");
    }
  }
});

test("V2 明确禁止再次收码时不调用 status=3", async () => {
  const statuses = [];
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    withLock: async (_email, callback) => callback(),
  });
  const job = {
    status: "phone_otp",
    smsOrderId: "order-1",
    smsCanGetAnotherSms: false,
    smsStatus: "number_acquired",
    smsClient: {
      apiKey: "smsbower-test-key",
      requestAnother: async () => { statuses.push(3); },
    },
  };
  try {
    const result = await automation.requestAnother(job);
    assert.equal(result, false);
  } finally {
    await automation.close();
  }
  assert.deepEqual(statuses, []);
});
