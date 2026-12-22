import assert from "node:assert/strict";
import test from "node:test";

import { createSub2ApiService } from "../src/console/application/sub2api-service.mjs";
import {
  buildCodexImportRequest,
  parseCodexImportResult,
} from "../src/console/infrastructure/sub2api-import.mjs";
import { createUploadReport } from "../web/src/authorization-console/model/upload-report.mjs";

const persistenceStub = { saveMetadata() {}, resultsCurrent: async () => true };

test("Codex 导入请求只提升受支持的 session 字段", () => {
  const request = buildCodexImportRequest([{
    name: "oauth---fixture@example.test",
    credentials: {
      email: "fixture@example.test",
      access_token: "ACCESS_TOKEN",
      refresh_token: "REFRESH_TOKEN",
      chatgpt_account_id: "acct-fixture",
    },
    extra: {
      chatgpt_user_id: "user-fixture",
      private_value: "must-not-forward",
    },
    proxy_key: "must-not-forward",
  }], {
    groupIds: [7, 11],
    modelWhitelist: ["gpt-5"],
    codexFingerprintMode: "session",
    proxyId: 3,
    concurrency: 4,
    loadFactor: 100,
    priority: 50,
  });

  assert.deepEqual(request.group_ids, [7, 11]);
  assert.equal(request.update_existing, true);
  assert.deepEqual(request.credential_extras, {
    model_mapping: { "gpt-5": "gpt-5" },
  });
  assert.deepEqual(request.extra, { codex_fingerprint_mode: "session" });
  assert.equal(request.proxy_id, 3);
  assert.equal(request.concurrency, 4);
  assert.equal(request.load_factor, 100);
  assert.equal(request.priority, 50);

  const session = JSON.parse(request.contents[0]);
  assert.deepEqual(session, {
    name: "oauth---fixture@example.test",
    access_token: "ACCESS_TOKEN",
    refresh_token: "REFRESH_TOKEN",
    email: "fixture@example.test",
    chatgpt_account_id: "acct-fixture",
    chatgpt_user_id: "user-fixture",
  });
});

test("Codex 导入解析器保留全失败结果，不伪造成功", () => {
  const result = parseCodexImportResult({
    code: 0,
    data: {
      total: 2,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 2,
      items: [
        { index: 1, action: "failed", message: "令牌无效" },
        { index: 2, action: "failed", message: "账号已停用" },
      ],
      warnings: [],
      errors: [
        { index: 1, message: "令牌无效" },
        { index: 2, message: "账号已停用" },
      ],
    },
  }, 2);

  assert.equal(result.total, 2);
  assert.equal(result.created, 0);
  assert.equal(result.updated, 0);
  assert.equal(result.failed, 2);
  assert.equal(result.items.length, 2);
});

test("Codex 导入解析器拒绝伪成功、缺项和动作计数不一致", () => {
  assert.throws(
    () => parseCodexImportResult({
      code: 0,
      data: {
        total: 2,
        created: 2,
        updated: 0,
        skipped: 0,
        failed: 0,
        items: [],
      },
    }, 2),
    { status: 502 },
  );
  assert.throws(
    () => parseCodexImportResult({
      code: 0,
      data: {
        total: 2,
        created: 1,
        updated: 0,
        skipped: 0,
        failed: 1,
        items: [
          { index: 1, action: "created", account_id: 17 },
          { index: 1, action: "failed", message: "重复索引" },
        ],
      },
    }, 2),
    { status: 502 },
  );
});

test("Codex 导入成功项必须可追溯到远端账号，错误包装和非法计数不算成功", () => {
  const response = {
    code: 0,
    data: {
      total: 2, created: 1, updated: 1, skipped: 0, failed: 0,
      items: [
        { index: 1, action: "created", account_id: 17 },
        { index: 2, action: "updated", account_id: 18 },
      ],
    },
  };
  for (const [name, change] of [
    ["非成功包装", (value) => { value.code = 1; }],
    ["新建项缺少账号ID", (value) => { delete value.data.items[0].account_id; }],
    ["更新项账号ID无效", (value) => { value.data.items[1].account_id = 0; }],
    ["动作与计数不一致", (value) => { value.data.items[1].action = "created"; }],
    ["非数字计数", (value) => { value.data.created = "1"; }],
    ["空计数", (value) => { value.data.created = null; }],
    ["索引越界", (value) => { value.data.items[1].index = 3; }],
    ["警告指向不存在的条目", (value) => { value.data.warnings = [{ index: 3, message: "非法索引" }]; }],
    ["错误缺少文本", (value) => { value.data.errors = [{ index: 1 }]; }],
  ]) {
    const invalid = structuredClone(response);
    change(invalid);
    assert.throws(() => parseCodexImportResult(invalid, 2), { status: 502 }, name);
  }
  assert.throws(() => parseCodexImportResult(response.data, 2), { status: 502 }, "缺少统一包装");
  assert.throws(() => parseCodexImportResult({ success: 2, failed: 0 }, 2), { status: 502 }, "旧批量格式");
  assert.throws(() => parseCodexImportResult(response, 3), { status: 502 }, "提交数量不符");
  assert.equal(parseCodexImportResult(response, 2).updated, 1);
});

test("Sub2API 导入收到新接口 403 时直接失败，不重试旧接口", async (t) => {
  const calls = [];
  const job = {
    id: "forbidden-upload",
    email: "forbidden@example.test",
    status: "completed",
    resultSaved: true,
  };
  const service = createSub2ApiService({
    tasks: { resolve: () => [job], find() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: {
      async buildUploadPayload() {
        return {
          accounts: [{
            name: "oauth---forbidden@example.test",
            credentials: { email: job.email, access_token: "FORBIDDEN_ACCESS" },
          }],
        };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ message: "管理密钥未获此操作权限" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    },
  });
  t.after(() => service.close());

  await assert.rejects(
    service.upload([job], {
      baseUrl: "https://sub2api.fixture",
      adminApiKey: "KEY",
    }),
    (error) => error.status === 502 && error.remoteStatus === 403 && error.code === "sub2api_rejected",
  );
  assert.deepEqual(calls, [
    "https://sub2api.fixture/api/v1/admin/accounts/import/codex-session",
  ]);
  await service.close();
});

test("Sub2API 全部失败时上传数为零，远端跳过数单独计入", async (t) => {
  const jobs = ["one", "two", "three"].map((name) => ({
    id: `failed-${name}`,
    email: `${name}@example.test`,
    status: "completed",
    resultSaved: true,
  }));
  const service = createSub2ApiService({
    tasks: { resolve: () => jobs, find() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: {
      async buildUploadPayload(selected) {
        return {
          accounts: selected.map((job) => ({
            name: `oauth---${job.email}`,
            credentials: { email: job.email, access_token: `ACCESS_${job.id}` },
          })),
        };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async () => new Response(JSON.stringify({
      code: 0,
      data: {
        total: 3,
        created: 0,
        updated: 0,
        skipped: 2,
        failed: 1,
        items: [
          { index: 1, action: "skipped", message: "已存在" },
          { index: 2, action: "skipped", message: "已存在" },
          { index: 3, action: "failed", message: "令牌无效" },
        ],
        warnings: [],
        errors: [{ index: 3, message: "令牌无效" }],
      },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  t.after(() => service.close());

  const result = await service.upload(jobs, {
    baseUrl: "https://sub2api.fixture",
    adminApiKey: "KEY",
  });
  assert.equal(result.uploaded, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.result.failed, 1);
  assert.equal(result.result.skipped, 2);
  await service.close();
});

test("Sub2API 在任何远端请求之前拒绝多账号、邮箱或空间不匹配的任务结果", async (t) => {
  const job = { id: "one", email: "one@example.test", workspaceId: "workspace", resultSaved: true };
  const own = { credentials: { email: job.email, chatgpt_account_id: job.workspaceId } };
  const other = { credentials: { email: "other@example.test", chatgpt_account_id: job.workspaceId } };
  let accounts;
  let calls = 0;
  const service = createSub2ApiService({
    tasks: { resolve: () => [job], find() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: { buildUploadPayload: async () => ({ accounts }) },
    runBackgroundNetwork: (operation) => operation(),
    fetchImpl: async () => { calls += 1; },
  });
  t.after(() => service.close());
  for (accounts of [[], [own, own], [own, other], [other], [{ credentials: { email: job.email } }]]) {
    await assert.rejects(service.upload([job], {
      baseUrl: "https://sub2api.fixture", adminApiKey: "KEY",
    }), { status: 409 });
  }
  assert.equal(calls, 0);
});

test("Sub2API 任务与回执逐条对应，未完成任务和上游跳过分别计数，错误脱敏", async (t) => {
  const jobs = ["a", "b", "c"].map((id) => ({ id, email: `${id}@example.test`, resultSaved: true }));
  const unfinished = { id: "unfinished-task", resultSaved: false };
  const selected = [jobs[0], unfinished, jobs[1], jobs[2]];
  const ids = selected.map((job) => job.id);
  const diagnostic = "KEY 不应回显，也不应回显 ACCESS_A REFRESH_B ID_C";
  let status = 200;
  const service = createSub2ApiService({
    tasks: { resolve: () => selected, find() {}, withLock() {}, relogin() {}, async *iterate() {} },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: {
      async buildUploadPayload([job]) {
        const suffix = job.id.toUpperCase();
        return { accounts: [{ credentials: {
          email: job.email, access_token: `ACCESS_${suffix}`, refresh_token: `REFRESH_${suffix}`, id_token: `ID_${suffix}`,
        } }] };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async (_url, options) => {
      assert.equal(JSON.parse(options.body).contents.length, 3);
      assert.ok(options.headers["Idempotency-Key"]);
      assert.equal("sensitiveValues" in options, false);
      if (status !== 200) return Response.json({ message: diagnostic }, { status });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          total: 3, created: 1, updated: 0, skipped: 1, failed: 1,
          items: [
            { index: 3, action: "failed", message: diagnostic, name: "PRIVATE_NAME", jobId: "a" },
            { index: 2, action: "skipped", message: "重复项" },
            { index: 1, action: "created", account_id: 90 },
          ],
          warnings: [{ index: 2, message: diagnostic }],
          errors: [{ index: 3, message: diagnostic }],
        },
      }), { headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => service.close());
  const upload = () => service.upload(selected, {
    baseUrl: "https://sub2api.fixture", adminApiKey: "KEY",
  });
  const result = await upload();
  assert.equal(result.selected, 4);
  assert.equal(result.uploaded, 1);
  assert.equal(result.skipped, 1, "只计本地未完成任务");
  assert.equal(result.result.skipped, 1, "上游重复账号单独计数");
  assert.equal(result.result.failed, 1);
  assert.equal(result.result.total, 3);
  assert.deepEqual(result.result.items.map((item) => item.jobId), ["c", "b", "a"]);
  const secrets = /KEY|ACCESS_A|REFRESH_B|ID_C|PRIVATE_NAME/;
  assert.doesNotMatch(JSON.stringify(result), secrets);
  const report = createUploadReport(4, 4);
  report.record(ids, result);
  assert.deepEqual(report.completedIds, ["a"]);
  assert.match(report.feedback().message, /已上传 1 条.*失败 1 条.*跳过未完成任务 1 条.*上游跳过 1 条.*警告 2 条/);
  assert.match(report.feedback().message, /未建立后台巡检绑定.*不应回显/);
  assert.equal(report.feedback().tone, "warning");
  status = 403;
  await assert.rejects(upload(), (error) => error.remoteStatus === 403 && !secrets.test(error.message));
});

test("上传反馈区分已确认、已拒绝、结果未知和未发出，出错后保留此前确认的数量", () => {
  const ids = Array.from({ length: 401 }, (_, index) => `job-${index}`);
  const report = createUploadReport(401, 401);
  for (const [start, failed] of [[0, 0], [200, 1]]) {
    const batch = ids.slice(start, start + 200);
    report.record(batch, {
      selected: 200, uploaded: 200 - failed, skipped: 0,
      result: {
        total: 200, created: 200 - failed, updated: 0, skipped: 0, failed,
        items: batch.map((jobId, index) => index < failed
          ? { jobId, index: index + 1, action: "failed", message: "模拟拒绝" }
          : { jobId, index: index + 1, action: "created", account_id: start + index + 1 }),
      },
    });
  }
  assert.equal(report.completedIds.length, 399);
  assert.ok(!report.completedIds.includes(ids[200]));
  const interrupted = report.feedback(new Error("网络中断"), 1);
  assert.equal(interrupted.tone, "danger");
  assert.match(interrupted.message, /已上传 399 条.*失败 1 条.*结果未确认 1 条.*网络中断/);
  assert.doesNotMatch(interrupted.message, /尚未提交|201 条失败/);
  const rejected = createUploadReport(401, 401).feedback({
    status: 502, code: "sub2api_rejected", message: "HTTP 403",
  }, 200);
  assert.match(rejected.message, /请求被拒绝 200 条.*HTTP 403.*尚未提交 201 条/);
  assert.doesNotMatch(rejected.message, /未确认/);
});

test("上传回执有未知或重复任务、错位索引或计数冲突时整批不修改选择", () => {
  const ids = ["one", "two"];
  const receipt = {
    selected: 2, uploaded: 2, skipped: 0,
    result: {
      total: 2, created: 2, updated: 0, skipped: 0, failed: 0,
      items: ids.map((jobId, index) => ({ jobId, index: index + 1, action: "created", account_id: index + 1 })),
    },
  };
  const report = createUploadReport(2, 2);
  for (const change of [
    (value) => { value.result.items[1].jobId = "outside"; },
    (value) => { value.result.items[1].jobId = "one"; },
    (value) => { [value.result.items[0].jobId, value.result.items[1].jobId] = ["two", "one"]; },
    (value) => { value.result.items[1].index = 1; },
    (value) => { value.result.total = 3; },
    (value) => { value.selected = 3; },
    (value) => { value.uploaded = 1; },
    (value) => { value.skipped = 1; },
  ]) {
    const invalid = structuredClone(receipt);
    change(invalid);
    assert.throws(() => report.record(ids, invalid), /上传响应格式无效/);
    assert.deepEqual(report.completedIds, []);
  }
  report.record(ids, receipt);
  assert.deepEqual(report.completedIds, ids);
  assert.equal(report.feedback().tone, "ok");
});

test("Sub2API 导入个人配置只使用个人客户端，管理密钥不串用", async (t) => {
  const calls = [];
  const job = {
    id: "personal-upload",
    email: "personal@example.test",
    status: "completed",
    resultSaved: true,
  };
  const service = createSub2ApiService({
    tasks: {
      resolve: () => [job],
      find() {},
      withLock() {},
      relogin() {},
      async *iterate() {},
    },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: {
      async buildUploadPayload() {
        return {
          accounts: [{
            name: "oauth---personal@example.test",
            credentials: {
              email: "personal@example.test",
              access_token: "PERSONAL_ACCESS",
            },
            extra: { chatgpt_user_id: "personal-user" },
          }],
        };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async () => {
      throw new Error("default client was used");
    },
    personalFetchImpl: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      return new Response(JSON.stringify({
        code: 0,
        data: {
          total: 1,
          created: 0,
          updated: 1,
          skipped: 0,
          failed: 0,
          items: [{ index: 1, action: "updated", account_id: 77 }],
          warnings: [],
          errors: [],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => service.close());

  const result = await service.upload([job], {
    baseUrl: "https://personal-sub2api.fixture",
    adminApiKey: "PERSONAL_KEY",
    groupIds: [],
  }, undefined, "personal");
  assert.equal(result.uploaded, 1);
  assert.equal(result.result.updated, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers["x-api-key"], "PERSONAL_KEY");
  assert.match(calls[0].url, /personal-sub2api\.fixture/);
  await service.close();
});

test("Sub2API 导入遵守取消信号", async (t) => {
  let fetchStarted;
  const fetchReady = new Promise((resolve) => { fetchStarted = resolve; });
  const job = {
    id: "cancel-upload",
    email: "cancel@example.test",
    status: "completed",
    resultSaved: true,
  };
  const service = createSub2ApiService({
    tasks: {
      resolve: () => [job],
      find() {},
      withLock() {},
      relogin() {},
      async *iterate() {},
    },
    persistence: persistenceStub,
    monitorStore: createMonitorStore(),
    outcomes: {
      async buildUploadPayload() {
        return {
          accounts: [{
            name: "oauth---cancel@example.test",
            credentials: { email: "cancel@example.test", access_token: "CANCEL_ACCESS" },
          }],
        };
      },
    },
    runBackgroundNetwork: (operation) => operation(new AbortController().signal),
    fetchImpl: async (_url, options = {}) => new Promise((_resolve, reject) => {
      fetchStarted();
      if (options.signal.aborted) {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        return;
      }
      options.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    }),
  });
  t.after(() => service.close());

  const controller = new AbortController();
  const pending = service.upload([job], {
    baseUrl: "https://sub2api.fixture",
    adminApiKey: "KEY",
  }, controller.signal);
  await fetchReady;
  controller.abort();
  await assert.rejects(pending, { status: 504 });
  await service.close();
});

function createMonitorStore() {
  return {
    async load() { return null; },
    async save() {},
    async clear() {},
    async close() {},
  };
}
