import assert from "node:assert/strict";
import test from "node:test";

import { createSub2ApiService } from "../src/console/application/sub2api-service.mjs";
import { monitorBackendIdentity } from "../src/console/infrastructure/sub2api-client.mjs";

const CONFIG = {
  baseUrl: "https://sub2api-monitor.fixture",
  adminApiKey: "MONITOR_KEY",
  groupIds: [7],
  codexFingerprintMode: "session",
};

test("Sub2API 默认上传按逐项索引保存空间绑定，使用锁内最新任务", async (t) => {
  const jobs = ["a", "b"].map((suffix) => baseJob({
    id: `job-${suffix}`, email: `${suffix}@example.test`,
  }));
  const snapshots = jobs.map((job) => ({ ...job }));
  const saved = [];
  const service = createMonitorService({
    job: jobs[0],
    tasks: { resolve: async (ids) => ids.map((id) => jobs.find((job) => job.id === id)) },
    persistence: { async saveMetadata(job) { saved.push(structuredClone(job)); } },
    outcomes: {
      async buildUploadPayload([job]) {
        const suffix = job.id.slice(-1);
        return { accounts: [{
          name: `oauth---${job.email}`,
          credentials: { email: job.email, access_token: `ACCESS_${suffix}` },
          extra: { workspace_id: `workspace-${suffix}`, chatgpt_user_id: `user-${suffix}` },
        }] };
      },
    },
    remote: async (_url, options) => {
      const contents = JSON.parse(options.body).contents.map(JSON.parse);
      assert.deepEqual(contents.map((item) => item.chatgpt_account_id), ["workspace-a", "workspace-b"]);
      return envelope({
        total: 2, created: 1, updated: 1, skipped: 0, failed: 0,
        items: [
          { index: 2, action: "updated", account_id: 202 },
          { index: 1, action: "created", account_id: 101 },
        ],
      });
    },
  });
  t.after(() => service.close());
  const result = await service.upload(snapshots, CONFIG);
  assert.equal(result.uploaded, 2);
  assert.deepEqual(result.result.items.map((item) => item.jobId), ["job-b", "job-a"]);
  assert.deepEqual(jobs.map((job) => job.sub2apiBindings[0]), [
    { backend: monitorBackendIdentity(CONFIG), accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
    { backend: monitorBackendIdentity(CONFIG), accountId: 202, workspaceId: "workspace-b", userId: "user-b" },
  ]);
  assert.deepEqual(snapshots.map((job) => job.sub2apiBindings), [[], []]);
  assert.equal(saved.length, 2);
});

test("Sub2API 已导入而本地绑定保存失败时明确报告，不伪造完整成功", async (t) => {
  const job = baseJob();
  const service = createMonitorService({
    job,
    persistence: { async saveMetadata() { throw new Error("fixture database offline"); } },
    remote: async () => envelope({
      total: 1, created: 1, updated: 0, skipped: 0, failed: 0,
      items: [{ index: 1, action: "created", account_id: 101 }],
    }),
  });
  t.after(() => service.close());
  const receipt = await service.upload([job], CONFIG);
  assert.equal(receipt.uploaded, 1);
  assert.equal(receipt.result.items[0].jobId, job.id);
  assert.equal(receipt.result.warnings[0].index, 1);
  assert.equal(receipt.result.warnings[0].source, "binding");
  assert.match(receipt.result.warnings[0].message, /远端已导入.*绑定保存未确认/);
  assert.doesNotMatch(JSON.stringify(receipt), /database offline/);
  assert.deepEqual(job.sub2apiBindings, []);
});

test("读取期间更换了任务结果时，本批次在发出请求前终止", async (t) => {
  const job = baseJob({ resultOperationId: "before" });
  let calls = 0;
  const service = createMonitorService({
    job,
    outcomes: {
      async buildUploadPayload() {
        job.resultOperationId = "after";
        return defaultOutcomes(job).buildUploadPayload();
      },
    },
    remote: async () => { calls += 1; },
  });
  t.after(() => service.close());
  await assert.rejects(service.upload([job], CONFIG), { status: 409, message: /读取期间任务结果已变化/ });
  assert.equal(calls, 0);
});

test("读取第一个文件时后续任务已被替换，整批终止", async (t) => {
  const first = baseJob({ id: "first", resultOperationId: "one" });
  const last = baseJob({ id: "last", resultOperationId: "two" });
  let calls = 0;
  const service = createMonitorService({
    job: first,
    outcomes: {
      async buildUploadPayload([job]) {
        if (job === first) last.resultOperationId = "changed";
        return defaultOutcomes(job).buildUploadPayload();
      },
    },
    remote: async () => { calls += 1; },
  });
  t.after(() => service.close());
  await assert.rejects(service.upload([first, last], CONFIG), { status: 409 });
  assert.equal(calls, 0);
});

test("数据库中的历史任务已删除时，手里的旧副本不能继续提交", async (t) => {
  const job = baseJob({ resultOperationId: "before" });
  let calls = 0;
  const service = createMonitorService({
    job,
    persistence: {
      async resultsCurrent(jobs) {
        assert.deepEqual(jobs, [job]);
        return false;
      },
      async saveMetadata() { assert.fail("失效任务不得写入绑定"); },
    },
    remote: async () => { calls += 1; },
  });
  t.after(() => service.close());
  await assert.rejects(service.upload([{ ...job }], CONFIG), { status: 409 });
  assert.equal(calls, 0);
});

test("Sub2API 收到回执前本地结果被替换时不写入旧巡检绑定", async (t) => {
  const job = baseJob({ resultOperationId: "first" });
  const service = createMonitorService({
    job,
    remote: async () => {
      job.resultOperationId = "next";
      return envelope({
        total: 1, created: 1, updated: 0, skipped: 0, failed: 0,
        items: [{ index: 1, action: "created", account_id: 101 }],
      });
    },
  });
  t.after(() => service.close());
  const receipt = await service.upload([job], CONFIG);
  assert.equal(receipt.uploaded, 1);
  assert.match(receipt.result.warnings[0].message, /任务结果已变化/);
  assert.deepEqual(job.sub2apiBindings, []);
});

test("切换 Sub2API 部署后不在新目标下显示或保存旧目标的巡检结果", async (t) => {
  const store = createMemoryStore();
  const service = createMonitorService({ monitorStore: store });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  await service.check();
  const last = service.status();
  assert.ok(last.lastCheckAt && last.lastResult);
  await service.configure({ enabled: true, config: { ...CONFIG, baseUrl: `${CONFIG.baseUrl}/` } });
  assert.equal(service.status().lastCheckAt, last.lastCheckAt);
  await service.configure({ enabled: true, config: { ...CONFIG, baseUrl: `${CONFIG.baseUrl}/another` } });
  for (const state of [service.status(), store.value.state]) {
    assert.equal(state.lastCheckAt, null);
    assert.equal(state.lastResult, null);
  }
});

test("Sub2API 巡检按远端绑定 ID 分组，多个空间每轮只启动一个空间", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "completed",
    workspaces: [
      { id: "workspace-a", name: "空间 A" },
      { id: "workspace-b", name: "空间 B" },
    ],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
      { backend, accountId: 202, workspaceId: "workspace-b", userId: "user-b" },
    ],
  });
  const relogins = [];
  const service = createMonitorService({
    job,
    remote: async (url) => {
      if (url.includes("/accounts?")) return envelope({
        items: [
          remoteErrorAccount(101, [7]),
          remoteErrorAccount(202, [7]),
          remoteErrorAccount(999, [7]),
        ],
        total: 3,
        page: 1,
        page_size: 100,
      });
      throw new Error(`unexpected request ${url}`);
    },
    tasks: {
      async relogin(value, options, context) {
        relogins.push({ value, options, context });
        value.operationId = "operation-monitor-a";
        value.autoRepairOperation = context.autoRepair;
        value.autoRepairOperation.jobOperationId = value.operationId;
      },
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  const summary = await service.check("manual");
  assert.equal(summary.checked, 3);
  assert.equal(summary.matched, 2);
  assert.equal(summary.unbound, 1);
  assert.equal(summary.started, 1);
  assert.equal(summary.deferred, 1);
  assert.equal(relogins.length, 1);
  assert.equal(relogins[0].options.workspaceId, "workspace-a");
  assert.equal(relogins[0].context.autoRepair.workspaceId, "workspace-a");
  assert.equal(relogins[0].context.autoRepair.userId, "user-a");
  assert.deepEqual(relogins[0].context.autoRepair.targets, [
    { accountId: 101, stage: "credentials" },
  ]);
});

test("Sub2API 巡检忽略未绑定账号和移出目标号池的账号", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "completed",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
    ],
  });
  let reloginCount = 0;
  const service = createMonitorService({
    job,
    remote: async (url) => {
      if (url.includes("/accounts?")) return envelope({
        items: [
          remoteErrorAccount(101, [99]),
          remoteErrorAccount(202, [7]),
        ],
        total: 2,
        page: 1,
        page_size: 100,
      });
      throw new Error(`unexpected request ${url}`);
    },
    tasks: { async relogin() { reloginCount += 1; } },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  const summary = await service.check("manual");
  assert.equal(summary.started, 0);
  assert.equal(summary.outsideGroups, 1);
  assert.equal(summary.unbound, 1);
  assert.equal(reloginCount, 0);
});

test("Sub2API 巡检完整读取分页并合并同一空间的多个绑定", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "completed",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
      { backend, accountId: 102, workspaceId: "workspace-a", userId: "user-a" },
    ],
  });
  const pages = [];
  const relogins = [];
  const service = createMonitorService({
    job,
    remote: async (url) => {
      const query = new URL(url).searchParams;
      pages.push(query.get("page"));
      return envelope({
        items: query.get("page") === "1"
          ? [remoteErrorAccount(101, [7])]
          : [remoteErrorAccount(102, [7])],
        total: 101,
        page: Number(query.get("page")),
        page_size: 100,
      });
    },
    tasks: {
      async relogin(value, options, context) {
        relogins.push({ value, options, context });
        value.operationId = "operation-page";
        value.autoRepairOperation = context.autoRepair;
        value.autoRepairOperation.jobOperationId = value.operationId;
      },
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  const summary = await service.check("manual");
  assert.deepEqual(pages, ["1", "2"]);
  assert.equal(summary.matched, 2);
  assert.equal(summary.started, 2);
  assert.equal(relogins[0].context.autoRepair.targets.length, 2);
});

test("Sub2API 回写严格执行 PUT 三令牌→refresh→clear-error→schedulable", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "completed",
    resultSaved: true,
    operationId: "operation-writeback",
    resultOperationId: "operation-writeback",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
    ],
    autoRepairOperation: {
      id: "repair-1",
      configurationId: "CONFIG_ID",
      backend,
      workspaceId: "workspace-a",
      userId: "user-a",
      phase: "authorizing",
      jobOperationId: "operation-writeback",
      targets: [{ accountId: 101, stage: "credentials" }],
      startedAt: "2026-12-11T00:00:00.000Z",
    },
  });
  const calls = [];
  const store = createMemoryStore();
  const service = createMonitorService({
    job,
    monitorStore: store,
    remote: async (url, options = {}) => {
      calls.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
      if (url.endsWith("/accounts/101")) {
        if (options.method === "PUT") return envelope({ id: 101 });
        return envelope(remoteErrorAccount(101, [7]));
      }
      if (url.endsWith("/accounts/101/refresh")) return envelope({ id: 101, expires_at: "remote-only" });
      if (url.endsWith("/accounts/101/clear-error")) return envelope({ id: 101 });
      if (url.endsWith("/accounts/101/schedulable")) return envelope({ id: 101 });
      throw new Error(`unexpected request ${url}`);
    },
    outcomes: {
      async buildUploadPayload() {
        return {
          accounts: [{
            name: "oauth---monitor@example.test",
            credentials: {
              email: "monitor@example.test",
              access_token: jwt({ email: "monitor@example.test", chatgpt_account_id: "workspace-a" }),
              refresh_token: "NEW_REFRESH",
              id_token: jwt({ email: "monitor@example.test", chatgpt_account_id: "workspace-a" }),
              chatgpt_account_id: "workspace-a",
              chatgpt_user_id: "user-a",
            },
            extra: { chatgpt_user_id: "user-a" },
          }],
        };
      },
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation.configurationId = store.value.state.configurationId;
  const updated = await service.finishSuccess(job);
  assert.equal(updated, 1);
  assert.deepEqual(calls.map((call) => `${call.options.method || "GET"} ${new URL(call.url).pathname}`), [
    "GET /api/v1/admin/accounts/101",
    "PUT /api/v1/admin/accounts/101",
    "POST /api/v1/admin/accounts/101/refresh",
    "POST /api/v1/admin/accounts/101/clear-error",
    "POST /api/v1/admin/accounts/101/schedulable",
  ]);
  assert.deepEqual(calls[1].body, {
    credentials: {
      access_token: calls[1].body.credentials.access_token,
      refresh_token: "NEW_REFRESH",
      id_token: calls[1].body.credentials.id_token,
    },
  });
  assert.equal("expires_at" in calls[1].body, false);
  assert.equal(job.autoRepairOperation, null);
  assert.equal(job.sub2apiBindings.length, 1);
});

test("Sub2API 回写在 refresh 失败后保留阶段并下轮续传，不重复 PUT", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "completed",
    resultSaved: true,
    operationId: "operation-resume",
    resultOperationId: "operation-resume",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
    ],
    autoRepairOperation: {
      id: "repair-2",
      configurationId: "CONFIG_ID",
      backend,
      workspaceId: "workspace-a",
      userId: "user-a",
      phase: "writeback",
      jobOperationId: "operation-resume",
      targets: [{ accountId: 101, stage: "refresh" }],
      startedAt: "2026-12-11T00:00:00.000Z",
    },
  });
  let failRefresh = true;
  const calls = [];
  const store = createMemoryStore();
  const service = createMonitorService({
    job,
    monitorStore: store,
    remote: async (url, options = {}) => {
      calls.push(`${options.method || "GET"} ${new URL(url).pathname}`);
      if (url.endsWith("/accounts/101")) return envelope(remoteErrorAccount(101, [7]));
      if (url.endsWith("/accounts/101/refresh") && failRefresh) {
        failRefresh = false;
        return new Response(JSON.stringify({ message: "refresh 失败" }), {
          status: 502, headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/accounts/101/refresh")) return envelope({ id: 101 });
      if (url.endsWith("/accounts/101/clear-error")) return envelope({ id: 101 });
      if (url.endsWith("/accounts/101/schedulable")) return envelope({ id: 101 });
      throw new Error(`unexpected request ${url}`);
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation.configurationId = store.value.state.configurationId;
  assert.equal(await service.finishSuccess(job), 0);
  assert.equal(job.autoRepairOperation.targets[0].stage, "refresh");
  assert.match(job.autoRepairLastError, /refresh 失败/);
  assert.deepEqual(calls, [
    "GET /api/v1/admin/accounts/101",
    "POST /api/v1/admin/accounts/101/refresh",
  ]);

  job.autoRepairLastAttemptAt = null;
  assert.equal(await service.finishSuccess(job), 1);
  assert.deepEqual(calls, [
    "GET /api/v1/admin/accounts/101",
    "POST /api/v1/admin/accounts/101/refresh",
    "GET /api/v1/admin/accounts/101",
    "POST /api/v1/admin/accounts/101/refresh",
    "POST /api/v1/admin/accounts/101/clear-error",
    "POST /api/v1/admin/accounts/101/schedulable",
  ]);
});

test("Sub2API 授权结果空间身份不一致时不发 PUT", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const store = createMemoryStore();
  const job = baseJob({
    status: "completed",
    resultSaved: true,
    operationId: "operation-mismatch",
    resultOperationId: "operation-mismatch",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [
      { backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" },
    ],
    autoRepairOperation: {
      id: "repair-mismatch",
      configurationId: "CONFIG_ID",
      backend,
      workspaceId: "workspace-a",
      userId: "user-a",
      phase: "writeback",
      jobOperationId: "operation-mismatch",
      targets: [{ accountId: 101, stage: "credentials" }],
      startedAt: "2026-12-11T00:00:00.000Z",
    },
  });
  let putCount = 0;
  const service = createMonitorService({
    job,
    monitorStore: store,
    outcomes: {
      async buildUploadPayload() {
        return {
          accounts: [{
            name: "oauth---monitor@example.test",
            credentials: {
              email: "monitor@example.test",
              access_token: jwt({ email: "monitor@example.test", chatgpt_account_id: "workspace-b" }),
              refresh_token: "REFRESH_B",
              id_token: jwt({ email: "monitor@example.test", chatgpt_account_id: "workspace-b" }),
              chatgpt_account_id: "workspace-b",
              chatgpt_user_id: "user-b",
            },
          }],
        };
      },
    },
    remote: async (url, options = {}) => {
      if (url.endsWith("/accounts/101")) {
        if (options.method === "PUT") putCount += 1;
        return envelope(remoteErrorAccount(101, [7]));
      }
      throw new Error(`unexpected request ${url}`);
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation.configurationId = store.value.state.configurationId;
  assert.equal(await service.finishSuccess(job), 0);
  assert.equal(putCount, 0);
  assert.match(job.autoRepairLastError, /空间或用户身份不一致/);
});

test("Sub2API 被中断授权的旧结果不会触发回写", async (t) => {
  const backend = monitorBackendIdentity(CONFIG);
  const store = createMemoryStore();
  const job = baseJob({
    status: "completed",
    resultSaved: true,
    operationId: "operation-new",
    resultOperationId: "operation-old",
    sub2apiBindings: [{
      backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a",
    }],
    autoRepairOperation: {
      id: "repair-old",
      configurationId: "CONFIG_ID",
      backend,
      workspaceId: "workspace-a",
      userId: "user-a",
      phase: "authorizing",
      jobOperationId: "operation-new",
      targets: [{ accountId: 101, stage: "credentials" }],
      startedAt: "2026-12-11T00:00:00.000Z",
    },
  });
  let remoteCalls = 0;
  const service = createMonitorService({
    job,
    monitorStore: store,
    remote: async () => {
      remoteCalls += 1;
      return envelope(remoteErrorAccount(101, [7]));
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation.configurationId = store.value.state.configurationId;
  assert.equal(await service.finishSuccess(job), 0);
  assert.equal(remoteCalls, 0);
  assert.equal(job.autoRepairOperation, null);
});

test("Sub2API 监控配置同配置重启可恢复，换配置会终止旧请求", async (t) => {
  const store = createMemoryStore();
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const service = createMonitorService({
    monitorStore: store,
    remote: async (url, options = {}) => {
      if (url.includes("/accounts?")) {
        await Promise.race([pending, abortPromise(options.signal)]);
        return envelope({ items: [], total: 0, page: 1, page_size: 100 });
      }
      throw new Error(`unexpected request ${url}`);
    },
  });
  t.after(() => service.close());

  await service.configure({ enabled: true, config: CONFIG });
  const firstConfiguration = store.value.state.configurationId;
  const running = service.check("manual");
  await delay(10);
  await service.configure({
    enabled: true,
    config: { ...CONFIG, groupIds: [8] },
  });
  release();
  const stale = await running;
  assert.equal(stale.stale, true);
  assert.notEqual(store.value.state.configurationId, firstConfiguration);
  await service.close();

  const restarted = createMonitorService({ monitorStore: store });
  t.after(() => restarted.close());
  await restarted.initialize();
  assert.equal(restarted.status().enabled, true);
  assert.equal(restarted.status().groupIds.join(","), "8");
  assert.ok(store.value.state.configurationId);
});

test("Sub2API 巡检状态写入失败保持暂停，重试确认后才启用", async (t) => {
  const store = createMemoryStore();
  const save = store.save.bind(store);
  let failSave = true;
  store.save = async (value) => {
    if (failSave) throw new Error(`fixture database write failed: ${CONFIG.adminApiKey}`);
    await save(value);
  };
  const service = createMonitorService({ monitorStore: store });
  t.after(() => service.close());

  await assert.rejects(service.configure({ enabled: true, config: CONFIG }), (error) => (
    error.status === 503 && error.code === "sub2api_monitor_config_failed"
      && !error.message.includes(CONFIG.adminApiKey)
  ));
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
  assert.match(service.status().lastError, /已暂停/);
  assert.equal(service.status().lastError.includes(CONFIG.adminApiKey), false);
  await assert.rejects(service.check("manual"), (error) => error.status === 409);

  failSave = false;
  await service.configure({ enabled: true, config: CONFIG });
  assert.equal(service.status().enabled, true);
  assert.ok(service.status().nextCheckAt);
  assert.equal(service.status().lastError, null);
  assert.equal(store.value.enabled, true);
  assert.equal((await service.check("manual")).checked, 0);
});

test("Sub2API 更换配置先停止旧请求，持久化失败后不继续旧巡检", async (t) => {
  const store = createMemoryStore();
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  let signal;
  const service = createMonitorService({
    monitorStore: store,
    remote: async (_url, options) => {
      signal = options.signal;
      requestStarted();
      await abortPromise(signal);
      return envelope({ items: [], total: 0, page: 1, page_size: 100 });
    },
  });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  const configurationId = store.value.state.configurationId;
  const running = service.check("manual");
  await started;
  const save = store.save.bind(store);
  let failSave = true;
  store.save = async (value) => {
    if (failSave) throw new Error("fixture configuration write failed");
    await save(value);
  };

  await assert.rejects(service.configure({
    enabled: true, config: { ...CONFIG, groupIds: [8] },
  }), (error) => error.code === "sub2api_monitor_config_failed");
  assert.equal(signal.aborted, true);
  assert.equal((await running).stale, true);
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
  assert.match(service.status().lastError, /已暂停/);
  assert.equal(store.value.state.configurationId, configurationId);

  failSave = false;
  await service.configure({ enabled: true, config: { ...CONFIG, groupIds: [8] } });
  assert.notEqual(store.value.state.configurationId, configurationId);
  assert.deepEqual(service.status().groupIds, [8]);
});

test("Sub2API 巡检状态写入串行，旧轮次不会覆盖新配置代次", async (t) => {
  const store = createMemoryStore();
  const service = createMonitorService({ monitorStore: store });
  let release;
  t.after(async () => { release?.(); await service.close(); });
  await service.configure({ enabled: true, config: CONFIG });
  const originalId = store.value.state.configurationId;
  const save = store.save.bind(store);
  let writeStarted;
  const started = new Promise((resolve) => { writeStarted = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let writes = 0;
  store.save = async (value) => {
    writes += 1;
    if (writes === 1) {
      writeStarted();
      await blocked;
    }
    await save(value);
  };

  const checking = service.check("manual");
  await started;
  const configuring = service.configure({ enabled: true, config: { ...CONFIG, groupIds: [8] } });
  await delay(10);
  assert.equal(writes, 1, "配置写入必须等待已在途的旧状态写入");
  assert.equal(service.status().enabled, false, "持久化确认前不得显示已启用");
  release();
  await Promise.all([checking, configuring]);
  assert.equal(writes, 2);
  assert.notEqual(store.value.state.configurationId, originalId);
  assert.deepEqual(store.value.config.groupIds, [8]);
  assert.equal(service.status().enabled, true);
});

test("Sub2API 关闭状态写入失败后重新开启也创建新代次", async (t) => {
  const store = createMemoryStore();
  const job = baseJob();
  const service = createMonitorService({ job, monitorStore: store });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  const configurationId = store.value.state.configurationId;
  job.autoRepairOperation = { configurationId, backend: monitorBackendIdentity(CONFIG) };
  const save = store.save.bind(store);
  store.save = async () => { throw new Error("fixture disable write failed"); };
  await assert.rejects(service.configure({ enabled: false }), (error) => error.status === 503);
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
  store.save = save;
  await service.configure({ enabled: true, config: CONFIG });
  assert.notEqual(store.value.state.configurationId, configurationId);
  assert.equal(await service.finishSuccess(job), 0);
  assert.equal(job.autoRepairOperation, null);
});

test("Sub2API 状态提交结果未知时保持暂停，重试不复用未确认代次", async (t) => {
  const store = createMemoryStore();
  const save = store.save.bind(store);
  store.save = async (value) => {
    await save(value);
    throw new Error("fixture commit acknowledgement lost");
  };
  const service = createMonitorService({ monitorStore: store });
  t.after(() => service.close());
  await assert.rejects(service.configure({ enabled: true, config: CONFIG }), (error) => error.status === 503);
  const unconfirmedId = store.value.state.configurationId;
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
  store.save = save;
  await service.configure({ enabled: true, config: CONFIG });
  assert.notEqual(store.value.state.configurationId, unconfirmedId);
  const confirmedId = store.value.state.configurationId;
  await service.close();
  const restarted = createMonitorService({ monitorStore: store });
  t.after(() => restarted.close());
  await restarted.initialize();
  await restarted.configure({ enabled: true, config: CONFIG });
  assert.equal(store.value.state.configurationId, confirmedId);
  assert.equal(restarted.status().enabled, true);
});

test("Sub2API 连续配置按调用顺序提交，关闭期间不重新启动计时器", async (t) => {
  const store = createMemoryStore();
  let release;
  let started;
  const writing = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const save = store.save.bind(store);
  let writes = 0;
  let storeClosed = false;
  store.save = async (value) => {
    assert.equal(storeClosed, false);
    writes += 1;
    if (writes === 1) {
      started();
      await blocked;
    }
    await save(value);
  };
  store.close = async () => { storeClosed = true; };
  const service = createMonitorService({ monitorStore: store });
  t.after(async () => { release(); await service.close(); });
  const first = service.configure({ enabled: true, config: CONFIG });
  const second = service.configure({ enabled: true, config: { ...CONFIG, groupIds: [8] } });
  const firstResult = assert.rejects(first, (error) => error.status === 503);
  const secondResult = assert.rejects(second, (error) => error.status === 503);
  await writing;
  const closing = service.close();
  await delay(10);
  assert.equal(storeClosed, false, "关闭存储前必须等待在途配置写入");
  release();
  await Promise.all([firstResult, secondResult, closing]);
  assert.equal(writes, 1, "关闭后不得开始排队中的配置写入");
  assert.equal(storeClosed, true);
  assert.equal(service.status().enabled, false);
  assert.equal(service.status().nextCheckAt, null);
});

test("Sub2API 关闭后以相同配置重新开启也不接纳旧授权回调", async (t) => {
  const store = createMemoryStore();
  const job = baseJob();
  let remoteCalls = 0;
  const service = createMonitorService({
    job, monitorStore: store,
    remote: async () => { remoteCalls += 1; throw new Error("旧回调不应联网"); },
  });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  const configurationId = store.value.state.configurationId;
  job.autoRepairOperation = { configurationId, backend: monitorBackendIdentity(CONFIG) };
  await service.configure({ enabled: false });
  await service.configure({ enabled: true, config: CONFIG });
  assert.notEqual(store.value.state.configurationId, configurationId);
  assert.equal(await service.finishSuccess(job), 0);
  assert.equal(remoteCalls, 0);
  assert.equal(job.autoRepairOperation, null);
});

test("Sub2API 换 Key 后新巡检接管已清错账号的剩余阶段，不重放旧令牌", async (t) => {
  const store = createMemoryStore();
  const job = baseJob({
    operationId: "repair-current", resultOperationId: "repair-current",
    sub2apiBindings: [{
      backend: monitorBackendIdentity(CONFIG), accountId: 101, workspaceId: "workspace-a", userId: "user-a",
    }],
  });
  const calls = [];
  const service = createMonitorService({
    job, monitorStore: store,
    remote: async (url, options) => {
      assert.equal(options.headers["x-api-key"], "NEW_MONITOR_KEY");
      calls.push(`${options.method || "GET"} ${new URL(url).pathname}`);
      if (url.includes("/accounts?")) return envelope({ items: [], total: 0, page: 1, page_size: 100 });
      if (url.endsWith("/accounts/101")) return envelope({ ...remoteErrorAccount(101, [7]), status: "active" });
      if (url.endsWith("/clear-error") || url.endsWith("/schedulable")) return envelope({ id: 101 });
      throw new Error("不应重复 PUT 或刷新");
    },
  });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation = {
    id: "accepted-repair", configurationId: store.value.state.configurationId,
    backend: monitorBackendIdentity(CONFIG), workspaceId: "workspace-a", userId: "user-a",
    jobOperationId: job.operationId, phase: "writeback",
    targets: [{ accountId: 101, stage: "recover" }],
  };
  await service.configure({ enabled: false });
  await service.configure({ enabled: true, config: { ...CONFIG, adminApiKey: "NEW_MONITOR_KEY" } });
  assert.equal(await service.finishSuccess(job), 0, "旧回调只能暂停，不能自动采用新 Key");
  assert.deepEqual(calls, []);
  const summary = await service.check("manual");
  assert.equal(summary.updated, 1);
  assert.deepEqual(calls, [
    "GET /api/v1/admin/accounts/101",
    "POST /api/v1/admin/accounts/101/clear-error",
    "POST /api/v1/admin/accounts/101/schedulable",
    "GET /api/v1/admin/accounts",
  ]);
  assert.equal(job.autoRepairOperation, null);
});

test("安全验证未完成时巡检不再自动授权，提示人工处理且不计入冷却", async (t) => {
  const store = createMemoryStore();
  const backend = monitorBackendIdentity(CONFIG);
  const job = baseJob({
    status: "failed", verificationFailure: "security_verification_incomplete",
    workspaces: [{ id: "workspace-a" }],
    sub2apiBindings: [{ backend, accountId: 101, workspaceId: "workspace-a", userId: "user-a" }],
  });
  let starts = 0;
  const service = createMonitorService({
    job, monitorStore: store, autoRepairCooldownMs: 300_000,
    tasks: { async relogin() { starts += 1; } },
    remote: async () => envelope({ items: [remoteErrorAccount(101, [7])], total: 1, page: 1, page_size: 100 }),
  });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  job.autoRepairOperation = { configurationId: store.value.state.configurationId, backend };
  await service.finishFailure(job);
  assert.equal(job.autoRepairOperation, null);
  assert.match(job.logs, /已暂停此任务的自动授权.*官方登录页/);
  assert.doesNotMatch(job.logs, /分钟内/);
  const summary = await service.check("manual");
  assert.equal(summary.ineligible, 1);
  assert.equal(summary.cooldown, 0);
  assert.equal(starts, 0);
});

test("Sub2API 远端异常会脱敏管理密钥并拒绝不完整分页", async (t) => {
  const job = baseJob({ status: "completed", sub2apiBindings: [] });
  const service = createMonitorService({
    job,
    remote: async () => new Response(JSON.stringify({
      code: 0,
      data: { items: [], total: 0, page: 1, page_size: 0 },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  t.after(() => service.close());
  await service.configure({ enabled: true, config: CONFIG });
  const summary = await service.check("manual").catch((error) => error);
  assert.match(summary.message, /Sub2API 异常账号分页响应无效/);
  assert.equal(summary.message.includes(CONFIG.adminApiKey), false);
});

function createMonitorService({
  job = baseJob(),
  autoRepairCooldownMs = 0,
  tasks = {},
  outcomes = defaultOutcomes(job),
  remote = async () => envelope({ items: [], total: 0, page: 1, page_size: 100 }),
  monitorStore = createMemoryStore(),
  persistence = { async saveMetadata() {} },
} = {}) {
  const defaultTasks = {
    find: async (email) => email === job.email ? job : null,
    resolve: async () => [job],
    withLock: async (_email, fn) => fn(),
    relogin: async () => {},
    async *iterate() { yield job; },
    ...tasks,
  };
  const fetchImpl = async (url, options = {}) => {
    const response = await remote(String(url), options);
    if (response instanceof Response) return response;
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return createSub2ApiService({
    config: { monitorIntervalMs: 60_000, autoRepairCooldownMs },
    tasks: defaultTasks,
    persistence: { resultsCurrent: async () => true, ...persistence },
    monitorStore,
    outcomes,
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl,
  });
}

function baseJob(overrides = {}) {
  return {
    id: "job-monitor",
    email: "monitor@example.test",
    password: "PASSWORD",
    status: "completed",
    resultSaved: true,
    lastAuthAutomated: true,
    lastAuthRequirements: {},
    autoRepairBlocked: false,
    autoRepairOperation: null,
    autoRepairLastAttemptAt: null,
    sub2apiBindings: [],
    workspaces: [],
    ...overrides,
  };
}

function defaultOutcomes(job) {
  return {
    async buildUploadPayload() {
      return {
        accounts: [{
          name: `oauth---${job.email}`,
          credentials: {
            email: job.email,
            access_token: jwt({ email: job.email, chatgpt_account_id: "workspace-a" }),
            refresh_token: "REFRESH",
            id_token: jwt({ email: job.email, chatgpt_account_id: "workspace-a" }),
            chatgpt_account_id: "workspace-a",
            chatgpt_user_id: "user-a",
          },
          extra: { chatgpt_user_id: "user-a" },
        }],
      };
    },
  };
}

function remoteErrorAccount(id, groups) {
  return {
    id,
    platform: "openai",
    type: "oauth",
    status: "error",
    group_ids: groups,
    credentials: { model_mapping: { "gpt-5": "gpt-5" } },
  };
}

function envelope(data) {
  return { code: 0, data };
}

function jwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.signature`;
}

function createMemoryStore() {
  return {
    value: null,
    async load() { return this.value; },
    async save(value) { this.value = structuredClone(value); },
    async clear() { this.value = null; },
    async close() {},
  };
}

function abortPromise(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
