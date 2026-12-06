import assert from "node:assert/strict";
import test from "node:test";

import { createSub2ApiService } from "../src/console/application/sub2api-service.mjs";
import {
  getAutoRepairEligibility,
  normalizeSub2ApiConfig,
} from "../src/console/domain/sub2api-config.mjs";

test("Sub2API 配置规范化保留上传与监控字段", () => {
  const config = normalizeSub2ApiConfig({
    baseUrl: "http://sub2api.test///",
    adminApiKey: "admin-key",
    groupIds: ["7", 8, "7"],
    proxyId: "3",
    concurrency: "12",
    loadFactor: 4,
    priority: "",
    modelWhitelist: "gpt-5\n gpt-4.1, gpt-5",
    codexFingerprintMode: "full",
  });
  assert.deepEqual(config, {
    baseUrl: "http://sub2api.test",
    adminApiKey: "admin-key",
    groupIds: [7, 8],
    proxyId: 3,
    concurrency: 12,
    loadFactor: 4,
    priority: null,
    modelWhitelist: ["gpt-5", "gpt-4.1"],
    codexFingerprintMode: "full",
  });
  assert.throws(
    () => normalizeSub2ApiConfig({ baseUrl: "ftp://sub2api.test", adminApiKey: "key" }),
    /必须使用 HTTP 或 HTTPS/,
  );
});

test("Sub2API 上传、选项和监控自动修复使用窄端口", async () => {
  const calls = [];
  const backgroundSignals = [];
  const runBackgroundNetwork = async (operation) => {
    const controller = new AbortController();
    backgroundSignals.push(controller.signal);
    return operation(controller.signal);
  };
  const job = {
    id: "job-1",
    email: "account@example.com",
    status: "completed",
    resultSaved: true,
    password: "secret",
    lastAuthAutomated: true,
    lastAuthRequirements: {},
    autoRepairBlocked: false,
    autoRepairOperation: null,
    autoRepairLastAttemptAt: null,
    logs: "",
  };
  const reloginContexts = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/groups/all")) {
      return jsonResponse([{ id: 7, name: "主号池", status: "active" }]);
    }
    if (parsed.pathname.endsWith("/proxies/all")) {
      return jsonResponse([{ id: 3, name: "代理", protocol: "http", host: "proxy", port: 8080 }]);
    }
    if (parsed.pathname.endsWith("/accounts/batch")) {
      return jsonResponse({ success: 1, failed: 0 });
    }
    if (parsed.pathname.endsWith("/accounts") && parsed.searchParams.get("status") === "error") {
      return jsonResponse({
        data: {
          items: [{
            id: 91,
            status: "error",
            platform: "openai",
            group_ids: [7],
            credentials: { email: job.email },
          }],
          pages: 1,
        },
      });
    }
    if (parsed.pathname.endsWith("/accounts/91")) {
      if (options.method === "PUT") return jsonResponse({ id: 91 });
      return jsonResponse({
        id: 91,
        credentials: { email: job.email, old: true },
        extra: {},
      });
    }
    if (parsed.pathname.endsWith("/clear-error") || parsed.pathname.endsWith("/schedulable")) {
      return jsonResponse({ id: 91 });
    }
    throw new Error(`unexpected Sub2API request: ${url}`);
  };

  const persistence = {
    saved: 0,
    async saveMetadata() {
      this.saved += 1;
    },
  };
  const tasks = {
    find(email) {
      return email === job.email ? job : null;
    },
    resolve(ids) {
      assert.deepEqual(ids, [job.id]);
      return [job];
    },
    async *iterate() {
      yield job;
    },
    async withLock(_email, fn) {
      return fn();
    },
    async relogin(_job, _options, context) {
      reloginContexts.push(context);
      job.autoRepairOperation = context.autoRepair;
    },
  };
  const outcomes = {
    async buildUploadPayload(jobs) {
      assert.deepEqual(jobs, [job]);
      return {
        accounts: [{
          name: `oauth---${job.email}`,
          credentials: { email: job.email, access_token: "new-token" },
          extra: {},
          proxy_key: "private",
        }],
        proxies: [],
      };
    },
  };
  const service = createSub2ApiService({
    config: { monitorIntervalMs: 60_000, autoRepairCooldownMs: 0 },
    monitorStore: createMemoryMonitorStore(),
    tasks,
    persistence,
    outcomes,
    runBackgroundNetwork,
    fetchImpl,
  });

  const remoteConfig = { baseUrl: "http://sub2api.test", adminApiKey: "admin-key", groupIds: [7] };
  assert.deepEqual((await service.groups(remoteConfig)).groups[0].id, 7);
  assert.deepEqual((await service.options(remoteConfig)).proxies[0].id, 3);
  const upload = await service.upload([job.id], {
    ...remoteConfig,
    modelWhitelist: "gpt-5",
    codexFingerprintMode: "session",
  });
  assert.equal(upload.uploaded, 1);
  const batchCall = calls.find(({ url }) => url.endsWith("/accounts/batch"));
  const batchBody = JSON.parse(batchCall.options.body);
  assert.equal(batchBody.accounts[0].credentials.model_mapping["gpt-5"], "gpt-5");
  assert.equal(batchBody.accounts[0].extra.codex_fingerprint_mode, "session");

  await service.configure({ enabled: true, config: remoteConfig });
  const result = await service.check("manual");
  assert.equal(result.checked, 1);
  assert.equal(result.started, 1);
  assert.equal(reloginContexts.length, 1);
  assert.equal(job.autoRepairOperation.accountIds[0], 91);
  assert.equal(await service.finishSuccess(job), true);
  assert.equal(job.autoRepairOperation, null);
  assert.deepEqual(job.autoRepairPendingAccountIds, []);
  assert.equal(backgroundSignals.length, 4);
  assert.ok(backgroundSignals.every((signal) => signal instanceof AbortSignal));
  assert.ok(persistence.saved >= 2);

  await service.close();
});

test("Sub2API 监控关闭时取消在途请求", async () => {
  let closing = false;
  let abortObserved = false;
  const fetchImpl = (_url, options = {}) => new Promise((resolve, reject) => {
    options.signal?.addEventListener("abort", () => {
      abortObserved = true;
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }, { once: true });
    void resolve;
  });
  const job = { email: "account@example.com", status: "completed", resultSaved: true };
  const service = createSub2ApiService({
    config: { monitorIntervalMs: 60_000, autoRepairCooldownMs: 0 },
    monitorStore: createMemoryMonitorStore(),
    isClosing: () => closing,
    runBackgroundNetwork: async (operation) => operation(new AbortController().signal),
    tasks: {
      find: () => job,
      resolve: () => [job],
      withLock: async (_email, fn) => fn(),
      relogin: async () => {},
    },
    persistence: { saveMetadata: async () => {} },
    outcomes: { buildUploadPayload: async () => ({ accounts: [] }) },
    fetchImpl,
  });

  const pending = service.groups({ baseUrl: "http://sub2api.test", adminApiKey: "key" });
  closing = true;
  await service.close();
  await assert.rejects(pending, /请求已因服务关闭而取消/);
  assert.equal(abortObserved, true);
});

test("Sub2API 后台网络端口拒绝时不触发远程请求", async () => {
  let portCalls = 0;
  let fetchCalls = 0;
  const service = createSub2ApiService({
    config: { monitorIntervalMs: 60_000, autoRepairCooldownMs: 0 },
    monitorStore: createMemoryMonitorStore(),
    tasks: {
      find: () => null,
      resolve: () => [],
      async *iterate() {},
      withLock: async (_email, fn) => fn(),
      relogin: async () => {},
    },
    persistence: { saveMetadata: async () => {} },
    outcomes: { buildUploadPayload: async () => ({ accounts: [] }) },
    runBackgroundNetwork: async (operation) => {
      portCalls += 1;
      assert.equal(typeof operation, "function");
      throw Object.assign(new Error("后台网络并发已达上限"), {
        status: 429,
        code: "network_capacity_limited",
      });
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse([]);
    },
  });

  await service.configure({
    enabled: true,
    config: { baseUrl: "http://sub2api.test", adminApiKey: "admin-key" },
  });
  await assert.rejects(
    service.check("manual"),
    (error) => error.status === 429 && error.code === "network_capacity_limited",
  );
  assert.equal(portCalls, 1);
  assert.equal(fetchCalls, 0);
  await service.close();
});

test("自动修复资格只依赖任务状态与凭据，不依赖 HTTP", () => {
  assert.deepEqual(
    getAutoRepairEligibility({
      lastAuthAutomated: true,
      lastAuthRequirements: { emailOtp: true },
      mailApiUrl: "http://mail.test",
      hasTotpCredential: false,
    }),
    { eligible: true, reason: "上次完整登录全自动完成，所需资料仍可用" },
  );
  assert.equal(
    getAutoRepairEligibility({ lastAuthAutomated: false }).eligible,
    false,
  );
});

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function defaultEmailValidator(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function createMemoryMonitorStore() {
  let value = null;
  return {
    async load() {
      return value ? structuredClone(value) : null;
    },
    async save(next) {
      value = structuredClone(next);
    },
    async clear() {
      value = null;
    },
    async close() {},
  };
}
