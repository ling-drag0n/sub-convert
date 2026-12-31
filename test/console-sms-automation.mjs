import assert from "node:assert/strict";
import test from "node:test";

import { createSmsAutomation } from "../src/console/application/sms-automation.mjs";
import { createCustomSmsClient } from "../src/custom-sms.mjs";
import { createLubanSmsClient } from "../src/luban-sms.mjs";
import { createSmsBowerClient } from "../src/smsbower.mjs";
import { createSmsProvider } from "../src/sms-providers.mjs";

function deferredFetch(started) {
  return async (_url, { signal }) => new Promise((resolve, reject) => {
    started?.();
    const abort = () => reject(signal?.reason || Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function settles(promise, timeoutMs = 500) {
  await Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise((_, reject) => setTimeout(() => reject(new Error("operation did not settle")), timeoutMs)),
  ]);
}

function automationFixture(providerOptions = {}) {
  return createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    submitInputLocked: async () => {},
    withLock: async (_email, callback) => callback(),
    providerOptions,
    pollIntervalMs: 60_000,
    timeoutMs: 60_000,
  });
}

test("LubanSMS, SMSBower and custom clients settle promptly when their signal is aborted", async () => {
  for (const start of [
    (signal) => createLubanSmsClient({
      apiKey: "luban-test-key",
      fetchImpl: deferredFetch(),
      apiBase: "https://sms.example/api/",
    }).getNumber("service", { signal }),
    (signal) => createSmsBowerClient({
      apiKey: "smsbower-test-key",
      fetchImpl: deferredFetch(),
      apiBase: "https://sms.example/api",
    }).getNumber("dr", "1001", "", { signal }),
  ]) {
    const controller = new AbortController();
    const promise = start(controller.signal);
    controller.abort();
    await settles(promise);
  }

  const customController = new AbortController();
  const custom = createCustomSmsClient({
    entries: "+8613711111111----https://sms.example/messages",
    fetchImpl: deferredFetch(),
  });
  const customPromise = custom.getNumber({ signal: customController.signal });
  customController.abort();
  await settles(customPromise);
});

test("stop cancels an in-flight getNumber and getSms without waiting for provider timeout", async () => {
  let requests = 0;
  const fetchImpl = async (url, options) => {
    requests += 1;
    if (new URL(url).searchParams.get("action") === "setStatus") {
      return new Response("ACCESS_READY", { status: 200 });
    }
    return deferredFetch()(url, options);
  };
  const automation = automationFixture({ fetchImpl, smsBowerApiBase: "https://sms.example/api" });
  const acquireJob = {
    email: "acquire@example.test",
    status: "phone",
    smsStatus: "idle",
    child: {},
    outputPath: null,
  };
  const acquiring = automation.acquire(acquireJob, "smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    country: "1001",
    maxPrice: "0.42",
  });
  while (requests < 1) await new Promise((resolve) => setTimeout(resolve, 0));
  automation.stop(acquireJob);
  await settles(acquiring);

  const pollJob = {
    email: "poll@example.test",
    status: "phone_otp",
    smsStatus: "number_acquired",
    smsOrderId: "activation-1",
    smsNumber: "+15555550123",
    smsClient: createSmsProvider("smsbower", {
      apiKey: "smsbower-test-key",
      service: "dr",
      country: "1001",
      maxPrice: "0.42",
    }, { fetchImpl, smsBowerApiBase: "https://sms.example/api" }),
    smsPollToken: null,
    smsLastSubmittedCode: null,
    child: {},
    outputPath: null,
    logs: "",
  };
  const polling = automation.poll(pollJob);
  while (requests < 3) await new Promise((resolve) => setTimeout(resolve, 0));
  automation.stop(pollJob);
  await settles(polling);
  assert.equal(pollJob.smsPollToken, null);
  await automation.close();
});

test("close cancels price queries and is idempotent while release keeps an independent signal", async () => {
  let releaseCalls = 0;
  let releaseSignal;
  const fetchImpl = async (url, { signal }) => {
    const action = new URL(url).searchParams.get("action");
    if (action === "setStatus") {
      releaseCalls += 1;
      releaseSignal = signal;
      return new Response("ACCESS_CANCEL", { status: 200 });
    }
    return deferredFetch()(url, { signal });
  };
  const automation = automationFixture({ fetchImpl, smsBowerApiBase: "https://sms.example/api" });
  const querying = automation.options("smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    country: "1001",
  });
  const firstClose = automation.close();
  const secondClose = automation.close();
  assert.strictEqual(firstClose, secondClose);
  await settles(firstClose);
  await settles(querying);
  assert.equal(releaseCalls, 0);

  const releaseAutomation = automationFixture({
    fetchImpl,
    smsBowerApiBase: "https://sms.example/api",
  });
  const releaseClient = createSmsProvider("smsbower", {
    apiKey: "smsbower-test-key",
    service: "dr",
    country: "1001",
    maxPrice: "0.42",
  }, { fetchImpl, smsBowerApiBase: "https://sms.example/api" });
  const releaseJob = {
    email: "release@example.test",
    smsClient: releaseClient,
    smsProviderName: "SMSBower",
    smsOrderId: "activation-release",
    smsNumber: "+15555550124",
    smsStatus: "number_acquired",
    smsLastSubmittedCode: null,
    smsPollToken: null,
    outputPath: null,
  };
  releaseAutomation.release(releaseJob);
  await releaseAutomation.close();
  assert.equal(releaseSignal?.aborted, false);
  assert.equal(releaseCalls, 1);
});

test("个人自定义号码池按工作区分配，后台私人池仅在管理员工作区使用", async (t) => {
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    submitInputLocked: async () => {},
    withLock: async (_email, callback) => callback(),
    personalFetchImpl: async () => new Response("{}"),
    providerOptions: { fetchImpl: async () => new Response("{}") },
  });
  t.after(() => automation.close());
  const entries = "+15555550101----https://sms.fixture.test/1\n+15555550102----https://sms.fixture.test/2";
  const makeJob = (scope) => ({ scope, email: `${scope}@fixture.test`, status: "phone", child: {}, logs: "" });
  const [a, b, c, d, e] = ["key:a", "key:b", "key:a", "admin:admin", "admin:admin"].map(makeJob);
  await automation.acquire(a, "custom", { entries }, { source: "personal" });
  await automation.acquire(b, "custom", { entries }, { source: "personal" });
  await automation.acquire(c, "custom", { entries }, { source: "personal" });
  assert.equal(a.smsNumber, "+15555550101");
  assert.equal(b.smsNumber, "+15555550101");
  assert.equal(c.smsNumber, "+15555550102");
  await assert.rejects(automation.acquire(makeJob("key:a"), "custom", { entries }, { source: "default" }),
    { status: 403, code: "private_integration_forbidden" });
  await automation.acquire(d, "custom", { entries }, { source: "default" });
  await automation.acquire(e, "custom", { entries }, { source: "default" });
  assert.equal(d.smsNumber, "+15555550101");
  assert.equal(e.smsNumber, "+15555550102");
});

test("同一短信订单的轮询与释放固定使用取号时的客户端", async (t) => {
  const seen = [];
  const automation = createSmsAutomation({
    persistence: { saveMetadata: async () => {} },
    submitInputLocked: async (job, body) => {
      if (body.action === "phone_otp") job.status = "working";
    },
    withLock: async (_email, callback) => callback(),
    providerOptions: {
      smsBowerApiBase: "https://sms.fixture.test",
      fetchImpl: async (url) => {
        const query = new URL(url).searchParams;
        seen.push({ action: query.get("action"), key: query.get("api_key") });
        if (query.get("action") === "getNumber") return new Response("ACCESS_NUMBER:fixture-order:15555550101");
        if (query.get("action") === "getStatus") return new Response("STATUS_OK:654321");
        return new Response("ACCESS_READY");
      },
    },
  });
  t.after(() => automation.close());
  const config = { apiKey: "initial-sms-key", service: "dr", country: "1001", maxPrice: "0.42" };
  const job = { scope: "key:a", email: "a@fixture.test", status: "phone", child: {}, logs: "" };
  await automation.acquire(job, "smsbower", config, { source: "personal" });
  config.apiKey = "changed-sms-key";
  job.status = "phone_otp";
  await automation.poll(job);
  automation.release(job);
  await automation.close();
  assert(seen.some(({ action }) => action === "getStatus"));
  assert(seen.every(({ key }) => key === "initial-sms-key"));
});
