import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";

const ADMIN_KEY = "fixture-sub2api-monitor-admin-key";
const EMAIL = "storage-monitor@example.test";
const ACCOUNT_ID = 91;
const WORKSPACE_ID = `test-account-${EMAIL}`;
const USER_ID = `test-user-${EMAIL}`;

test("SQLite HTTP 巡检失败后重启从已保存阶段续传", {
  timeout: 60_000,
}, async (t) => {
  const calls = [];
  const counts = { put: 0, refresh: 0, clear: 0, schedule: 0 };
  const remote = {
    id: ACCOUNT_ID,
    name: `oauth---${EMAIL}`,
    platform: "openai",
    type: "oauth",
    status: "error",
    group_ids: [7],
    error_message: "fixture account is unhealthy",
    extra: {
      chatgpt_user_id: USER_ID,
      workspace_id: WORKSPACE_ID,
      marker: "keep-remote-extra",
    },
    credentials: {
      email: EMAIL,
      access_token: "remote-old-access",
      id_token: "remote-old-id",
      refresh_token: "remote-old-refresh",
      model_mapping: { "gpt-5": "gpt-5" },
    },
  };
  const scopedAccount = () => ({
    id: remote.id, name: remote.name, platform: remote.platform, type: remote.type,
    status: remote.status, group_ids: remote.group_ids,
    credentials: { model_mapping: remote.credentials.model_mapping },
  });

  const fixture = await createAdminFixture({
    databaseDriver: "sqlite",
    authorizationProxy: true,
    env: { SUB2API_AUTO_REPAIR_COOLDOWN_MS: "0" },
    fingerprintCatalog: { list: async () => ["chrome146"] },
    fetchImpl: async (url, options = {}) => {
      const requestUrl = new URL(String(url));
      const method = String(options.method || "GET").toUpperCase();
      const path = requestUrl.pathname;
      const apiKey = options.headers?.["x-api-key"] || options.headers?.["X-API-Key"];
      assert.equal(apiKey, ADMIN_KEY, "Sub2API 请求必须使用后台管理 Key");
      calls.push({ method, path, search: requestUrl.search });

      const jsonBody = async () => {
        if (!options.body) return {};
        return JSON.parse(String(options.body));
      };
      const response = (body, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

      if (method === "POST" && path === "/api/v1/admin/accounts/import/codex-session") {
        const body = await jsonBody();
        assert.equal(body.contents?.length, 1);
        const account = JSON.parse(body.contents[0]);
        assert.equal(account.email, EMAIL);
        return response({
          code: 0,
          data: {
            total: 1,
            created: 1,
            updated: 0,
            skipped: 0,
            failed: 0,
            items: [{ index: 1, action: "created", account_id: ACCOUNT_ID, name: account.name }],
          },
        });
      }

      if (method === "GET" && path === "/api/v1/admin/accounts") {
        const items = requestUrl.searchParams.get("status") === "error" && remote.status === "error"
          ? [scopedAccount()]
          : [];
        return response({
          code: 0,
          data: { items, total: items.length, page: 1, page_size: 100 },
        });
      }

      const detail = new RegExp("^/api/v1/admin/accounts/(\\d+)$").exec(path);
      if (method === "GET" && detail) {
        assert.equal(Number(detail[1]), ACCOUNT_ID);
        return response({ code: 0, data: scopedAccount() });
      }

      if (method === "PUT" && detail) {
        assert.equal(Number(detail[1]), ACCOUNT_ID);
        const body = await jsonBody();
        assert.deepEqual(Object.keys(body), ["credentials"]);
        assert.deepEqual(
          Object.keys(body.credentials).sort(),
          ["access_token", "id_token", "refresh_token"],
        );
        counts.put += 1;
        remote.credentials = { ...remote.credentials, ...body.credentials };
        return response({ code: 0, data: { id: ACCOUNT_ID } });
      }

      const refresh = new RegExp("^/api/v1/admin/accounts/(\\d+)/refresh$").exec(path);
      if (method === "POST" && refresh) {
        assert.equal(Number(refresh[1]), ACCOUNT_ID);
        counts.refresh += 1;
        remote.credentials = {
          ...remote.credentials,
          refresh_token: `remote-rotated-refresh-${counts.refresh}`,
          expires_at: "1900000000",
        };
        return response({ code: 0, data: { id: ACCOUNT_ID } });
      }

      const clear = new RegExp("^/api/v1/admin/accounts/(\\d+)/clear-error$").exec(path);
      if (method === "POST" && clear) {
        assert.equal(Number(clear[1]), ACCOUNT_ID);
        counts.clear += 1;
        remote.status = "active";
        remote.error_message = "";
        if (counts.clear === 1) {
          return response({ message: "fixture cleanup failed after recovery" }, 500);
        }
        return response({ code: 0, data: { id: ACCOUNT_ID } });
      }

      const schedulable = new RegExp("^/api/v1/admin/accounts/(\\d+)/schedulable$").exec(path);
      if (method === "POST" && schedulable) {
        assert.equal(Number(schedulable[1]), ACCOUNT_ID);
        const body = await jsonBody();
        assert.deepEqual(body, { schedulable: true });
        counts.schedule += 1;
        return response({ code: 0, data: { id: ACCOUNT_ID, schedulable: true } });
      }

      throw new Error(`unexpected Sub2API fixture request: ${method} ${path}${requestUrl.search}`);
    },
  });
  t.after(() => fixture.close());

  let admin = fixture.client();
  assert.equal((await admin.login()).status, 200);

  const settings = {
    policies: { authorization: "public", sub2api_upload: "public" },
    integrations: {
      sub2api: {
        baseUrl: "https://sub2api.storage.fixture",
        adminApiKey: ADMIN_KEY,
        groupIds: [7],
        codexFingerprintMode: "session",
        monitorEnabled: false,
      },
    },
  };
  let response = await admin.request("/api/admin/settings", settings, { method: "PATCH" });
  assert.equal(response.status, 200, JSON.stringify(response.data));

  response = await admin.request("/api/jobs", { email: EMAIL, password: "fixture-password" });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  const jobId = response.data.job.id;

  await waitFor(async () => {
    const snapshot = await readJobSnapshot(fixture, jobId);
    return snapshot.status === "completed"
      && snapshot.resultSaved === true
      && snapshot.resultOperationId === snapshot.operationId;
  });
  const initial = await readJobSnapshot(fixture, jobId);
  assert.equal(initial.lastAuthAutomated, true);

  response = await admin.request("/api/sub2api/upload", { ids: [jobId] });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.uploaded, 1);
  assert.equal(calls.filter(({ path }) => path.endsWith("/import/codex-session")).length, 1);

  await waitFor(async () => {
    const snapshot = await readJobSnapshot(fixture, jobId);
    return snapshot.sub2apiBindings?.some((binding) => (
      binding.accountId === ACCOUNT_ID
      && binding.workspaceId === WORKSPACE_ID
      && binding.userId === USER_ID
    ));
  });

  const publicJob = await admin.request(`/api/jobs/${jobId}`);
  assert.equal(publicJob.status, 200);
  const publicText = JSON.stringify(publicJob.data);
  assert.equal(publicText.includes(ADMIN_KEY), false);
  assert.equal(publicText.includes("test-access-"), false);
  assert.equal(publicText.includes("test-refresh-"), false);

  response = await admin.request("/api/admin/settings", {
    integrations: { sub2api: { monitorEnabled: true } },
  }, { method: "PATCH" });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.status, 200);
  assert.equal(response.data.enabled, true);

  response = await admin.request("/api/sub2api/monitor/check", {});
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.result.started, 1);

  const interrupted = await waitForSnapshot(fixture, jobId, (snapshot) => (
    snapshot.status === "completed"
    && snapshot.resultSaved === true
    && snapshot.resultOperationId === snapshot.operationId
    && snapshot.autoRepairOperation?.targets?.[0]?.stage === "recover"
    && snapshot.autoRepairLastError
  ));
  assert.equal(counts.put, 1);
  assert.equal(counts.refresh, 1);
  assert.equal(counts.clear, 1);
  assert.equal(counts.schedule, 0);
  assert.equal(interrupted.autoRepairOperation.phase, "writeback");

  const rawBeforeRestart = JSON.stringify((await fixture.pool.query(
    "SELECT payload,view,selection FROM app_jobs WHERE id=$1",
    [jobId],
  )).rows);
  const monitorRawBeforeRestart = JSON.stringify((await fixture.pool.query(
    "SELECT sealed FROM app_integration_state WHERE name=$1",
    ["sub2api-monitor"],
  )).rows);
  assert.equal(rawBeforeRestart.includes(ADMIN_KEY), false);
  assert.equal(rawBeforeRestart.includes("test-access-"), false);
  assert.equal(rawBeforeRestart.includes("test-refresh-"), false);
  assert.equal(monitorRawBeforeRestart.includes(ADMIN_KEY), false);

  const box = createSecretBox(fixture.key);
  const monitorRow = (await fixture.pool.query(
    "SELECT sealed FROM app_integration_state WHERE name=$1",
    ["sub2api-monitor"],
  )).rows[0];
  const monitorState = box.open(JSON.parse(monitorRow.sealed), "sub2api-monitor");
  assert.equal(monitorState.state.lastResult.started, 1);
  assert.ok(monitorState.state.configurationId);
  const settingsRow = (await fixture.pool.query(
    "SELECT secret FROM app_settings WHERE id=1",
  )).rows[0];
  assert.equal(String(settingsRow.secret).includes(ADMIN_KEY), false);
  const settingsSecret = box.open(JSON.parse(settingsRow.secret), "app-settings");
  assert.equal(settingsSecret.integrations.sub2api.adminApiKey, ADMIN_KEY);

  const attemptBeforeRestart = interrupted.attempt;
  const operationBeforeRestart = interrupted.operationId;
  const stageBeforeRestart = interrupted.autoRepairOperation.targets[0].stage;
  assert.equal(stageBeforeRestart, "recover");

  await fixture.restart();
  admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.status, 200);
  assert.equal(response.data.enabled, true);

  const restored = await readJobSnapshot(fixture, jobId);
  assert.equal(restored.attempt, attemptBeforeRestart);
  assert.equal(restored.operationId, operationBeforeRestart);
  assert.equal(restored.resultOperationId, operationBeforeRestart);
  assert.equal(restored.autoRepairOperation.targets[0].stage, "recover");
  assert.equal(restored.sub2apiBindings[0].accountId, ACCOUNT_ID);

  response = await admin.request("/api/sub2api/monitor/check", {});
  assert.equal(response.status, 200, JSON.stringify(response.data));
  await waitForSnapshot(fixture, jobId, (snapshot) => (
    snapshot.status === "completed"
    && snapshot.autoRepairOperation === null
    && snapshot.autoRepairLastError === null
  ));

  assert.equal(counts.put, 1, "重启续传不得再次 PUT OAuth 三令牌");
  assert.equal(counts.refresh, 1, "重启续传不得再次 refresh");
  assert.equal(counts.clear, 2, "clear-error 应包含失败后重试");
  assert.equal(counts.schedule, 1);
  assert.equal(remote.status, "active");
  assert.equal(remote.credentials.refresh_token, "remote-rotated-refresh-1");
  assert.equal(remote.extra.marker, "keep-remote-extra");
  assert.deepEqual(remote.credentials.model_mapping, { "gpt-5": "gpt-5" });

  const final = await readJobSnapshot(fixture, jobId);
  assert.equal(final.attempt, attemptBeforeRestart);
  assert.equal(final.operationId, operationBeforeRestart);
  assert.equal(final.resultOperationId, operationBeforeRestart);
  assert.equal(final.autoRepairOperation, null);
  assert.equal(final.status, "completed");

  const rawAfterRestart = JSON.stringify((await fixture.pool.query(
    "SELECT payload,view,selection FROM app_jobs WHERE id=$1",
    [jobId],
  )).rows);
  assert.equal(rawAfterRestart.includes(ADMIN_KEY), false);
  assert.equal(rawAfterRestart.includes("test-access-"), false);
  assert.equal(rawAfterRestart.includes("test-refresh-"), false);
});

test("SQLite 巡检配置应用失败返回 503 并暂停，同值重试后恢复", { timeout: 30_000 }, async (t) => {
  const calls = [];
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite",
    env: { SUB2API_MONITOR_INTERVAL_MS: "1000" },
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({
        code: 0, data: { items: [], total: 0, page: 1, page_size: 100 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => fixture.close());
  const failMonitorWrites = () => fixture.pool.query(
    `CREATE TRIGGER fixture_monitor_state_failure
       BEFORE INSERT ON app_integration_state
       BEGIN SELECT RAISE(ABORT, 'fixture monitor state write failed: ${ADMIN_KEY}'); END`,
  );
  const restoreMonitorWrites = () => fixture.pool.query("DROP TRIGGER fixture_monitor_state_failure");
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const settings = {
    policies: { sub2api_upload: "public" },
    integrations: {
      sub2api: {
        baseUrl: "https://sub2api-monitor.fixture",
        adminApiKey: ADMIN_KEY,
        monitorEnabled: true,
      },
    },
  };

  await failMonitorWrites();
  let response = await admin.request("/api/admin/settings", settings, { method: "PATCH" });
  assert.equal(response.status, 503, JSON.stringify(response.data));
  assert.equal(response.data.code, "settings_apply_failed");
  assert.match(response.data.error, /设置已保存.*应用失败/);
  assert.equal(JSON.stringify(response.data).includes(ADMIN_KEY), false);
  response = await admin.request("/api/admin/settings");
  assert.equal(response.data.integrations.sub2api.monitorEnabled, true, "数据库仍是目标配置的权威");
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.data.enabled, false);
  assert.equal(response.data.nextCheckAt, null);
  assert.match(response.data.lastError, /已暂停/);
  assert.equal(JSON.stringify(response.data).includes(ADMIN_KEY), false);
  await fixture.restart();
  assert.equal((await admin.login()).status, 200, "巡检状态故障重启后仍保留管理员入口");
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.data.enabled, false);
  assert.equal(response.data.nextCheckAt, null);
  assert.match(response.data.lastError, /已暂停/);
  assert.equal(JSON.stringify(response.data).includes(ADMIN_KEY), false);
  await delay(1_100);
  assert.equal(calls.length, 0);
  assert.equal((await admin.request("/api/sub2api/monitor/check", {})).status, 409);

  await restoreMonitorWrites();
  response = await admin.request("/api/admin/settings", settings, { method: "PATCH" });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.data.enabled, true);
  assert.ok(response.data.nextCheckAt);
  assert.equal(response.data.lastError, null);
  await waitFor(() => calls.length > 0);

  await failMonitorWrites();
  response = await admin.request("/api/sub2api/monitor", { enabled: false });
  assert.equal(response.status, 503, JSON.stringify(response.data));
  response = await admin.request("/api/sub2api/monitor");
  assert.equal(response.data.enabled, false, "关闭时即使状态写库失败也必须先停下旧巡检");
  assert.equal(response.data.nextCheckAt, null);
  assert.equal(JSON.stringify(response.data).includes(ADMIN_KEY), false);
  const stoppedAt = calls.length;
  await delay(1_100);
  assert.equal(calls.length, stoppedAt);
  await restoreMonitorWrites();
  response = await admin.request("/api/sub2api/monitor", { enabled: true });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.enabled, true, "失败关闭后恢复原配置必须重新应用，旧成功缓存不代表当前仍在运行");
  assert.ok(response.data.nextCheckAt);
  assert.equal((await admin.request("/api/sub2api/monitor", { enabled: false })).status, 200);
  await fixture.restart();
  const restartedAdmin = fixture.client();
  assert.equal((await restartedAdmin.login()).status, 200);
  response = await restartedAdmin.request("/api/sub2api/monitor");
  assert.equal(response.data.enabled, false);
  assert.equal(response.data.nextCheckAt, null);
});

test("SQLite 巡检 ID 扫描不受并发更新时间影响，并隔离工作区", { timeout: 60_000 }, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const store = createJobRecordStore({ database: fixture.pool });
  const scope = "admin:scan-fixture";
  const createdAt = "2026-12-11T00:00:00.000Z";
  const box = createSecretBox(fixture.key);
  await fixture.pool.transaction(async ({ query }) => {
    for (let index = 0; index < 205; index += 1) {
      const id = `scan-${String(index).padStart(4, "0")}`;
      const email = `${id}@example.test`;
      await query(
        `INSERT INTO app_jobs(id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, scope, email, "completed", createdAt, createdAt,
          JSON.stringify(box.seal({ id, scope, email }, `job:${scope}:${id}`)), "{}", "{}"],
      );
    }
    await query(
      `INSERT INTO app_jobs(id,scope,email,status,created_at,updated_at,payload,view,selection)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      ["other-scope-id", "key:other", "other@example.test", "completed", createdAt, createdAt, "{}", "{}", "{}"],
    );
  });
  const first = await store.scanIds(scope);
  assert.equal(first.length, 200);
  await fixture.pool.query(
    "UPDATE app_jobs SET updated_at=$1 WHERE id=$2",
    ["2026-12-12T00:00:00.000Z", "scan-0201"],
  );
  const second = await store.scanIds(scope, first.at(-1).id);
  assert.equal(second.length, 5);
  const ids = [...first, ...second].map((row) => row.id);
  assert.equal(new Set(ids).size, 205);
  assert.ok(ids.includes("scan-0201"));
  assert.equal(ids.includes("other-scope-id"), false);
  assert.deepEqual(await store.scanIds(scope, second.at(-1).id), []);
});

async function readJobSnapshot(fixture, id) {
  const result = await fixture.pool.query(
    "SELECT id,scope,payload FROM app_jobs WHERE id=$1",
    [id],
  );
  assert.equal(result.rows.length, 1, `任务 ${id} 不存在`);
  const row = result.rows[0];
  const box = createSecretBox(fixture.key);
  return box.open(
    typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
    `job:${row.scope}:${row.id}`,
  );
}

async function waitForSnapshot(fixture, id, predicate, timeoutMs = 20_000) {
  return waitFor(async () => {
    const snapshot = await readJobSnapshot(fixture, id);
    return predicate(snapshot) ? snapshot : false;
  }, timeoutMs);
}

async function waitFor(predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(50);
  }
  throw new Error(`等待 SQLite Sub2API 巡检 fixture 超时（${timeoutMs}ms）`);
}
