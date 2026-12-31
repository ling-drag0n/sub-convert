import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import test from "node:test";

import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";

test("访客拥有公开模块时也只能使用个人 Sub2API/SMS，邮件省略配置保持私有空态", {
  timeout: 30_000,
}, async (t) => {
  const sub2ApiCalls = [];
  const smsRequests = [];
  const smsServer = await startSmsProviderServer(smsRequests);
  t.after(() => closeServer(smsServer.server));

  const fixture = await createPersonalIntegrationFixture({
    env: { SMSBOWER_API_BASE: `${smsServer.baseUrl}/handler_api.php` },
    fetchImpl: async (url, options = {}) => {
      sub2ApiCalls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
      });
      return sub2ApiResponse(url);
    },
    integrationFetchImpl: async (url, options = {}) => {
      sub2ApiCalls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
      });
      return sub2ApiResponse(url);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const settings = await admin.request("/api/admin/settings", {
    policies: {
      authorization: "public",
      sms: "public",
      sub2api_upload: "public",
    },
    integrations: {
      mail: {
        method: "GET",
        url: "http://default-mail.fixture/inbox",
        headers: { authorization: "Bearer default-mail-secret" },
      },
      sms: {
        providerId: "smsbower",
        config: { apiKey: "default-sms-secret", service: "dr", country: "1001", maxPrice: "0.42" },
      },
      sub2api: {
        baseUrl: "http://default-sub2api.fixture",
        adminApiKey: "default-sub-secret",
      },
    },
  }, { method: "PATCH" });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));

  const adminBootstrap = await admin.request("/api/bootstrap");
  assert.equal(adminBootstrap.status, 200);
  assert.equal(adminBootstrap.data.features.mailConfigured, true);
  assert.equal(adminBootstrap.data.features.sub2apiConfigured, true);
  assert.equal(adminBootstrap.data.features.smsConfigured, true);

  const guest = fixture.client();
  assert.equal((await guest.guest()).status, 201);
  const guestBootstrap = await guest.request("/api/bootstrap");
  assert.equal(guestBootstrap.status, 200);
  assert.equal(guestBootstrap.data.features.mailConfigured, false);
  assert.equal(guestBootstrap.data.features.sub2apiConfigured, false);
  assert.equal(guestBootstrap.data.features.smsConfigured, false);
  assert.equal(guestBootstrap.data.features.smsProviderId, null);

  for (const [endpoint, body] of [
    ["/api/jobs", { email: "guest-default-rejected@example.test" }],
    ["/api/jobs/batch", { text: "guest-default-rejected@example.test" }],
  ]) {
    const rejected = await guest.request(endpoint, {
      ...body, integrations: { mail: { source: "default" } },
    });
    assert.equal(rejected.status, 403, JSON.stringify(rejected.data));
    assert.equal(rejected.data.code, "private_integration_forbidden");
  }

  const sub2ApiDefault = await guest.request("/api/sub2api/options", {
    integrations: { sub2api: { source: "default" } },
  });
  assert.equal(sub2ApiDefault.status, 403, JSON.stringify(sub2ApiDefault.data));
  assert.equal(sub2ApiCalls.length, 0);

  const sub2ApiPersonal = await guest.request("/api/sub2api/options", {
    integrations: {
      sub2api: {
        source: "personal",
        config: {
          baseUrl: "http://personal-sub2api.fixture",
          adminApiKey: "personal-sub-secret",
        },
      },
    },
  });
  assert.equal(sub2ApiPersonal.status, 200, JSON.stringify(sub2ApiPersonal.data));
  assert.ok(sub2ApiCalls.length > 0);
  assert.ok(sub2ApiCalls.every(({ apiKey }) => apiKey === "personal-sub-secret"));

  const sub2ApiMissing = await guest.request("/api/sub2api/options", {});
  assert.equal(sub2ApiMissing.status, 400, JSON.stringify(sub2ApiMissing.data));
  assert.ok(sub2ApiCalls.every(({ apiKey }) => apiKey === "personal-sub-secret"));
  const sub2ApiCallsBeforeGroups = sub2ApiCalls.length;
  const defaultGroups = await guest.request("/api/sub2api/groups", {
    integrations: { sub2api: { source: "default" } },
  });
  assert.equal(defaultGroups.status, 403, JSON.stringify(defaultGroups.data));
  assert.equal(sub2ApiCalls.length, sub2ApiCallsBeforeGroups);

  const smsDefault = await guest.request("/api/sms-providers/smsbower/options", {
    integrations: {
      sms: { source: "default" },
    },
  });
  assert.equal(smsDefault.status, 403, JSON.stringify(smsDefault.data));
  assert.equal(smsRequests.length, 0);

  const smsPersonal = await guest.request("/api/sms-providers/smsbower/options", {
    integrations: {
      sms: {
        source: "personal",
        config: {
          providerId: "smsbower",
          config: { apiKey: "personal-sms-secret", service: "dr", country: "1001", maxPrice: "0.42" },
        },
      },
    },
  });
  assert.equal(smsPersonal.status, 200, JSON.stringify(smsPersonal.data));
  assert.ok(smsRequests.length > 0);
  assert.ok(smsRequests.every(({ apiKey }) => apiKey === "personal-sms-secret"));

  const smsMissing = await guest.request("/api/sms-providers/smsbower/options", {});
  assert.equal(smsMissing.status, 409, JSON.stringify(smsMissing.data));
  assert.ok(smsRequests.every(({ apiKey }) => apiKey === "personal-sms-secret"));

  const created = await guest.request("/api/jobs", {
    email: "guest-private-mail@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const row = await fixture.database.query(
    "SELECT scope,payload FROM app_jobs WHERE id = $1",
    [created.data.job.id],
  );
  assert.equal(row.rowCount, 1);
  const snapshot = createSecretBox(fixture.key).open(
    JSON.parse(row.rows[0].payload),
    `job:${row.rows[0].scope}:${created.data.job.id}`,
  );
  assert.deepEqual(snapshot.mailIntegration, {
    source: "personal",
    config: { method: "GET", url: null, headers: {} },
  });
  assert.equal(JSON.stringify(snapshot).includes("default-mail-secret"), false);
  assert.equal(JSON.stringify(snapshot).includes("default-sub-secret"), false);
  assert.equal(JSON.stringify(snapshot).includes("default-sms-secret"), false);

  const sub2ApiCallsBeforeUpload = sub2ApiCalls.length;
  const defaultUpload = await guest.request("/api/sub2api/upload", {
    ids: [created.data.job.id],
    integrations: { sub2api: { source: "default" } },
  });
  assert.equal(defaultUpload.status, 403, JSON.stringify(defaultUpload.data));
  assert.equal(sub2ApiCalls.length, sub2ApiCallsBeforeUpload);
  const smsRequestsBeforeAcquire = smsRequests.length;
  const defaultNumber = await guest.request(`/api/jobs/${created.data.job.id}/sms-number`, {
    integrations: { sms: { source: "default" } },
  });
  assert.equal(defaultNumber.status, 403, JSON.stringify(defaultNumber.data));
  assert.equal(smsRequests.length, smsRequestsBeforeAcquire);
});

test("Key 任务旧的后台邮件快照缺配置时拒绝 retry，personal retry 开启新一轮", {
  timeout: 30_000,
}, async (t) => {
  let spawnCount = 0;
  let fetchCount = 0;
  const fixture = await createPersonalIntegrationFixture({
    fetchImpl: async () => {
      fetchCount += 1;
      return jsonResponse({});
    },
    spawnImpl(_file, _args) {
      spawnCount += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = (signal) => {
        setImmediate(() => child.emit("close", null, signal));
        return true;
      };
      return child;
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyResponse = await admin.request("/api/admin/keys", {
    name: "旧快照边界",
    modules: ["authorization"],
    maxConcurrency: 1,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));

  const client = fixture.client();
  assert.equal((await client.key(keyResponse.data.secret)).status, 200);
  const created = await client.request("/api/jobs", {
    email: "stale-default-mail@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;

  const canceled = await client.request(`/api/jobs/${jobId}/cancel`, {});
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  await waitFor(async () => {
    const response = await client.request(`/api/jobs/${jobId}`);
    return response.data?.job?.status === "canceled";
  });

  const stored = await fixture.database.query(
    "SELECT id,scope,payload FROM app_jobs WHERE id = $1",
    [jobId],
  );
  assert.equal(stored.rowCount, 1);
  const row = stored.rows[0];
  const box = createSecretBox(fixture.key);
  const snapshot = box.open(
    JSON.parse(row.payload),
    `job:${row.scope}:${row.id}`,
  );
  snapshot.status = "failed";
  snapshot.mailIntegration = {
    source: "default",
    config: {
      method: "GET",
      url: "http://default-mail.fixture/inbox",
      headers: { authorization: "Bearer default-mail-secret" },
    },
  };
  snapshot.resultSaved = false;
  snapshot.loginCheckpointAvailable = false;
  snapshot.environmentAttemptId = null;
  snapshot.environmentProfileId = null;
  snapshot.environmentProxyTemplate = null;
  await fixture.database.query(
    "UPDATE app_jobs SET status = $1, payload = $2 WHERE id = $3",
    ["failed", JSON.stringify(box.seal(snapshot, `job:${row.scope}:${row.id}`)), jobId],
  );

  await fixture.restart();
  const spawnBeforeRetry = spawnCount;
  const fetchBeforeRetry = fetchCount;
  const rejected = await client.request(`/api/jobs/${jobId}/retry`, {});
  assert.equal(rejected.status, 403, JSON.stringify(rejected.data));
  assert.equal(rejected.data?.code, "private_integration_forbidden");
  assert.equal(spawnCount, spawnBeforeRetry);
  assert.equal(fetchCount, fetchBeforeRetry);

  const personalRetry = await client.request(`/api/jobs/${jobId}/retry`, {
    integrations: {
      mail: {
        source: "personal",
        config: { method: "GET", url: null, headers: {} },
      },
    },
  });
  assert.equal(personalRetry.status, 200, JSON.stringify(personalRetry.data));
  await waitFor(() => spawnCount > spawnBeforeRetry);
  assert.equal(fetchCount, fetchBeforeRetry);
});

test("Key 任务恢复时未知邮件来源快照直接拒绝，不回退后台默认", {
  timeout: 30_000,
}, async (t) => {
  let spawnCount = 0;
  const fixture = await createPersonalIntegrationFixture({
    spawnImpl(_file, _args) {
      spawnCount += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = (signal) => {
        setImmediate(() => child.emit("close", null, signal));
        return true;
      };
      return child;
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyResponse = await admin.request("/api/admin/keys", {
    name: "未知来源快照",
    modules: ["authorization"],
    maxConcurrency: 1,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));

  const client = fixture.client();
  const key = keyResponse.data;
  assert.equal((await client.key(key.secret)).status, 200);
  const created = await client.request("/api/jobs", {
    email: "unknown-mail-source@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;
  assert.equal((await client.request(`/api/jobs/${jobId}/cancel`, {})).status, 200);
  await waitFor(async () => {
    const response = await client.request(`/api/jobs/${jobId}`);
    return response.data?.job?.status === "canceled";
  });

  const stored = await fixture.database.query(
    "SELECT id,scope,payload FROM app_jobs WHERE id = $1",
    [jobId],
  );
  assert.equal(stored.rowCount, 1);
  const row = stored.rows[0];
  const box = createSecretBox(fixture.key);
  const snapshot = box.open(
    JSON.parse(row.payload),
    `job:${row.scope}:${row.id}`,
  );
  snapshot.status = "failed";
  snapshot.mailIntegration = { source: "legacy", config: {} };
  snapshot.resultSaved = false;
  snapshot.loginCheckpointAvailable = false;
  snapshot.environmentAttemptId = null;
  snapshot.environmentProfileId = null;
  snapshot.environmentProxyTemplate = null;
  await fixture.database.query(
    "UPDATE app_jobs SET status = $1, payload = $2 WHERE id = $3",
    ["failed", JSON.stringify(box.seal(snapshot, `job:${row.scope}:${row.id}`)), jobId],
  );

  await fixture.restart();
  const spawnBeforeRetry = spawnCount;
  const rejected = await client.request(`/api/jobs/${jobId}/retry`, {});
  assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
  assert.equal(rejected.data?.code, "invalid_integration_source");
  assert.equal(spawnCount, spawnBeforeRetry);
});

function sub2ApiResponse(url) {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith("/groups/all")) {
    return jsonResponse([{ id: 7, name: "个人号池", status: "active" }]);
  }
  if (pathname.endsWith("/proxies/all")) {
    return jsonResponse([{ id: 3, name: "个人代理", protocol: "http", host: "proxy.fixture", port: 8080 }]);
  }
  return jsonResponse({});
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function startSmsProviderServer(requests) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const action = url.searchParams.get("action");
    requests.push({
      action,
      apiKey: url.searchParams.get("api_key") || "",
    });
    const body = action === "getPrices"
      ? JSON.stringify({ 1001: { dr: { cost: 0.42, count: 12 } } })
      : action === "getCountries"
        ? JSON.stringify({ data: [{ id: 1001, eng: "Japan", chn: "日本" }] })
        : "BAD_ACTION";
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function waitFor(check, timeout = 5_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待测试状态超时");
}
