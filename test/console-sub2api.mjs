import assert from "node:assert/strict";
import test from "node:test";

import { createSub2ApiService } from "../src/console/application/sub2api-service.mjs";
import {
  getAutoRepairEligibility,
  normalizeSub2ApiConfig,
} from "../src/console/domain/sub2api-config.mjs";

const persistenceStub = { saveMetadata() {}, resultsCurrent: async () => true };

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
  assert.throws(
    () => normalizeSub2ApiConfig({ baseUrl: "http://sub2api.test", adminApiKey: "key", loadFactor: 0 }),
    /负载因子范围必须是 1 到 10000/,
  );
  assert.equal(
    normalizeSub2ApiConfig({ baseUrl: "http://sub2api.test", adminApiKey: "key", loadFactor: 1 }).loadFactor,
    1,
  );
});

test("Sub2API 两种选项独立验权，保留成功列表，错误脱敏且不伪造空结果", async (t) => {
  const config = { baseUrl: "https://personal.fixture.test", adminApiKey: "fixture-personal-key" };
  let failed = "proxies";
  const service = createSub2ApiService({
    tasks: { find() {}, resolve() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMemoryMonitorStore(),
    outcomes: { buildUploadPayload() {} },
    runBackgroundNetwork: (operation) => operation(),
    personalFetchImpl: async (url) => {
      const groups = url.includes("/groups/");
      if (failed === "all" || failed === (groups ? "groups" : "proxies")) {
        return jsonResponse({ message: `权限不足 ${config.adminApiKey}` }, 403);
      }
      if (failed === "invalid" && groups) return jsonResponse({ code: 1, data: [] });
      return jsonResponse({ code: 0, data: [{ id: groups ? 7 : 9, name: "fixture" }] });
    },
  });
  t.after(() => service.close());
  const options = () => service.options(config, undefined, "personal");
  const first = await options();
  assert.deepEqual(first.groups.map(({ id }) => id), [7]);
  assert.deepEqual(first.proxies, []);
  assert.deepEqual(Object.keys(first.errors), ["proxies"]);
  assert.match(first.errors.proxies, /403.*权限不足/);
  assert.ok(!JSON.stringify(first).includes(config.adminApiKey));
  failed = "groups";
  const second = await options();
  assert.deepEqual(second.proxies.map(({ id }) => id), [9]);
  assert.match(second.errors.groups, /403/);
  failed = "invalid";
  assert.match((await options()).errors.groups, /列表格式无效/);
  failed = "all";
  await assert.rejects(options(), { status: 502, message: /号池列表.*403.*代理列表.*403/ });
});

test("个人 Sub2API 取消查询时两条在途请求一起收尾", async (t) => {
  const signals = [];
  const service = createSub2ApiService({
    tasks: { find() {}, resolve() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMemoryMonitorStore(),
    outcomes: { buildUploadPayload() {} },
    runBackgroundNetwork: (operation) => operation(),
    personalFetchImpl: async (_url, { signal }) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  t.after(() => service.close());
  const controller = new AbortController();
  const pending = service.options({
    baseUrl: "https://personal.fixture.test", adminApiKey: "fixture-personal-key",
  }, controller.signal, "personal");
  assert.equal(signals.length, 2);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(signals.every((signal) => signal.aborted), true);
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
    operationId: "initial-operation",
    resultOperationId: "initial-operation",
    workspaces: [{ id: "workspace-91", kind: "personal", name: "默认空间" }],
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
    if (parsed.pathname.endsWith("/accounts/import/codex-session")) {
      const requestBody = JSON.parse(options.body);
      assert.deepEqual(requestBody.group_ids, [7]);
      assert.equal(requestBody.update_existing, true);
      assert.equal(requestBody.contents.length, 1);
      const imported = JSON.parse(requestBody.contents[0]);
      assert.equal(imported.email, job.email);
      assert.equal(imported.access_token, "new-token");
      assert.equal(imported.chatgpt_user_id, "user-91");
      assert.deepEqual(requestBody.credential_extras, { model_mapping: { "gpt-5": "gpt-5" } });
      assert.deepEqual(requestBody.extra, { codex_fingerprint_mode: "session" });
      assert.equal("proxy_key" in imported, false);
      assert.equal("rate_multiplier" in requestBody, false);
      return jsonResponse({
        code: 0,
        data: {
          total: 1,
          created: 1,
          updated: 0,
          skipped: 0,
          failed: 0,
          items: [{ index: 1, action: "created", account_id: 91 }],
        },
      });
    }
    if (parsed.pathname.endsWith("/accounts") && parsed.searchParams.get("status") === "error") {
      return jsonResponse({
        code: 0,
        data: {
          items: [{
            id: 91,
            status: "error",
            platform: "openai",
            type: "oauth",
            group_ids: [7],
            credentials: { model_mapping: {} },
          }],
          total: 1, page: 1, page_size: 100,
        },
      });
    }
    if (parsed.pathname.endsWith("/accounts/91")) {
      if (options.method === "PUT") {
        assert.deepEqual(JSON.parse(options.body), {
          credentials: { access_token: "new-token", refresh_token: "new-refresh", id_token: "new-id" },
        });
        return jsonResponse({ code: 0, data: { id: 91 } });
      }
      return jsonResponse({
        code: 0,
        data: { id: 91, platform: "openai", type: "oauth", group_ids: [7], credentials: { model_mapping: {} } },
      });
    }
    if (["/refresh", "/clear-error", "/schedulable"].some((suffix) => parsed.pathname.endsWith(suffix))) {
      return jsonResponse({ code: 0, data: { id: 91 } });
    }
    throw new Error(`unexpected Sub2API request: ${url}`);
  };

  const persistence = {
    ...persistenceStub,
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
    async relogin(_job, options, context) {
      assert.equal(options.workspaceId, "workspace-91");
      reloginContexts.push(context);
      job.operationId = "repair-operation";
      job.autoRepairOperation = context.autoRepair;
      job.autoRepairOperation.jobOperationId = job.operationId;
    },
  };
  const outcomes = {
    async buildUploadPayload(jobs) {
      assert.deepEqual(jobs, [job]);
      return {
        accounts: [{
          name: `oauth---${job.email}`,
          credentials: {
            email: job.email, chatgpt_account_id: "workspace-91",
            access_token: "new-token", refresh_token: "new-refresh", id_token: "new-id",
          },
          extra: { chatgpt_user_id: "user-91" },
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
  const upload = await service.upload([job], {
    ...remoteConfig,
    modelWhitelist: "gpt-5",
    codexFingerprintMode: "session",
  });
  assert.equal(upload.uploaded, 1);
  const importCall = calls.find(({ url }) => url.endsWith("/accounts/import/codex-session"));
  assert.ok(importCall);

  await service.configure({ enabled: true, config: remoteConfig });
  const result = await service.check("manual");
  assert.equal(result.checked, 1);
  assert.equal(result.started, 1);
  assert.equal(reloginContexts.length, 1);
  assert.equal(job.autoRepairOperation.targets[0].accountId, 91);
  job.resultOperationId = job.operationId;
  assert.equal(await service.finishSuccess(job), 1);
  assert.equal(job.autoRepairOperation, null);
  assert.equal(job.sub2apiBindings[0].accountId, 91);
  assert.equal(backgroundSignals.length, 6);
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
      async *iterate() {},
    },
    persistence: persistenceStub,
    outcomes: { buildUploadPayload: async () => ({ accounts: [] }) },
    fetchImpl,
  });

  const pending = service.groups({ baseUrl: "http://sub2api.test", adminApiKey: "key" });
  closing = true;
  await service.close();
  await assert.rejects(pending, /请求已因服务关闭而取消/);
  assert.equal(abortObserved, true);
});

test("Sub2API 配置变化会让旧巡检轮在任何写入前失效", async () => {
  let releaseAccounts;
  const calls = [];
  const job = {
    email: "stale@example.com",
    status: "completed",
    resultSaved: true,
    lastAuthAutomated: true,
    lastAuthRequirements: {},
    password: "secret",
  };
  const service = createSub2ApiService({
    config: { monitorIntervalMs: 60_000, autoRepairCooldownMs: 0 },
    monitorStore: createMemoryMonitorStore(),
    tasks: {
      find: () => job,
      resolve: () => [job],
      async *iterate() {},
      withLock: async (_email, fn) => fn(),
      relogin: async () => {
        throw new Error("旧巡检不应启动重新登录");
      },
    },
    persistence: persistenceStub,
    outcomes: { buildUploadPayload: async () => ({ accounts: [] }) },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async (url) => {
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/accounts") && parsed.searchParams.get("status") === "error") {
        return new Promise((resolve) => {
          releaseAccounts = () => resolve(jsonResponse({
            data: {
              items: [{
                id: 91,
                status: "error",
                platform: "openai",
                credentials: { email: job.email },
              }],
              pages: 1,
            },
          }));
        });
      }
      throw new Error(`unexpected Sub2API request: ${url}`);
    },
  });

  await service.configure({
    enabled: true,
    config: { baseUrl: "http://sub2api.test", adminApiKey: "key", groupIds: [] },
  });
  const pending = service.check("manual");
  for (let attempt = 0; attempt < 20 && !releaseAccounts; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(typeof releaseAccounts, "function");
  const disabling = service.configure({ enabled: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
  // fixture 故意忽略 abort，先放行迟到响应；配置提交必须等旧轮完整收尾。
  releaseAccounts();
  await disabling;
  const result = await pending;
  assert.equal(result.stale, true);
  assert.equal(calls.length, 1);
  await service.close();
});

test("Sub2API 上传严格使用 Codex 导入路由并按逐项结果统计", async (t) => {
  const calls = [];
  const jobs = Array.from({ length: 4 }, (_, index) => ({
    id: `import-${index + 1}`,
    email: `import-${index + 1}@example.test`,
    status: "completed",
    resultSaved: true,
  }));
  const service = createSub2ApiService({
    tasks: {
      resolve(ids) {
        assert.deepEqual(ids, jobs.map((job) => job.id));
        return jobs;
      },
      find() {},
      withLock() {},
      relogin() {},
      async *iterate() {},
    },
    persistence: persistenceStub,
    monitorStore: createMemoryMonitorStore(),
    outcomes: {
      async buildUploadPayload(selected) {
        assert.equal(selected.length, 1);
        return {
          accounts: selected.map((job) => ({
            name: `oauth---${job.email}`,
            credentials: {
              email: job.email,
              access_token: `token-${job.id}`,
            },
            extra: { ignored_by_import: true, chatgpt_user_id: `user-${job.id}` },
            proxy_key: "must-not-be-forwarded",
          })),
        };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async (url, options = {}) => {
      const pathname = new URL(url).pathname;
      calls.push({ pathname, options });
      if (pathname.endsWith("/accounts/batch")) {
        return jsonResponse({ message: "管理密钥未获此操作权限" }, 403);
      }
      assert.equal(pathname, "/api/v1/admin/accounts/import/codex-session");
      const body = JSON.parse(options.body);
      assert.deepEqual(body.group_ids, []);
      assert.equal(body.contents.length, 4);
      assert.deepEqual(body.extra, { codex_fingerprint_mode: "session" });
      assert.equal("extra" in JSON.parse(body.contents[0]), false);
      assert.equal("proxy_key" in JSON.parse(body.contents[0]), false);
      assert.equal(JSON.parse(body.contents[0]).chatgpt_user_id, "user-import-1");
      return jsonResponse({
        code: 0,
        data: {
          total: 4,
          created: 1,
          updated: 1,
          skipped: 1,
          failed: 1,
          items: [
            { index: 1, action: "created", account_id: 101 },
            { index: 2, action: "updated", account_id: 102 },
            { index: 3, action: "skipped", message: "已存在" },
            { index: 4, action: "failed", message: "令牌无效" },
          ],
          errors: [{ index: 4, message: "令牌无效" }],
        },
      });
    },
  });
  t.after(() => service.close());

  const result = await service.upload(jobs, {
    baseUrl: "http://sub2api.test",
    adminApiKey: "admin-key",
    codexFingerprintMode: "session",
  });
  assert.equal(result.uploaded, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.result.created, 1);
  assert.equal(result.result.updated, 1);
  assert.equal(result.result.skipped, 1);
  assert.equal(result.result.failed, 1);
  assert.deepEqual(
    calls.map(({ pathname }) => pathname),
    ["/api/v1/admin/accounts/import/codex-session"],
  );
  await service.close();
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
    persistence: persistenceStub,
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
