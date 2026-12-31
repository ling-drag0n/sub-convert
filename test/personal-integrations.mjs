import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createAdminFixture, createPersonalIntegrationFixture } from "./helpers/admin-fixture.mjs";

test("个人 Sub2API 配置按请求选择，不继承后台密钥，权限仍由 Key 模块控制", { timeout: 30_000 }, async (t) => {
  const calls = [];
  const fixture = await createPersonalIntegrationFixture({
    fetchImpl: async (url, options = {}) => {
      calls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
      });
      return sub2ApiResponse(url);
    },
    integrationFetchImpl: async (url, options = {}) => {
      calls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
      });
      return sub2ApiResponse(url);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const configured = await admin.request("/api/admin/settings", {
    integrations: {
      sub2api: {
        baseUrl: "http://default-sub2api.fixture",
        adminApiKey: "default-secret-key",
      },
    },
  }, { method: "PATCH" });
  assert.equal(configured.status, 200, JSON.stringify(configured.data));

  const keyResponse = await admin.request("/api/admin/keys", {
    name: "个人集成测试",
    modules: ["sub2api_upload"],
    maxConcurrency: 2,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));
  const limitedResponse = await admin.request("/api/admin/keys", {
    name: "无 Sub2API 权限",
    modules: ["authorization"],
    maxConcurrency: 2,
  });
  assert.equal(limitedResponse.status, 201, JSON.stringify(limitedResponse.data));

  const keyClient = fixture.client();
  assert.equal((await keyClient.key(keyResponse.data.secret)).status, 200);
  const limitedClient = fixture.client();
  assert.equal((await limitedClient.key(limitedResponse.data.secret)).status, 200);

  const adminDefaultOptions = await admin.request("/api/sub2api/options", {
    integrations: { sub2api: { source: "default" } },
  });
  assert.equal(adminDefaultOptions.status, 200, JSON.stringify(adminDefaultOptions.data));
  assert.equal(calls.at(-1).apiKey, "default-secret-key");
  assert.match(calls.at(-1).url, /^http:\/\/default-sub2api\.fixture\//);

  const defaultOptions = await keyClient.request("/api/sub2api/options", {
    integrations: { sub2api: { source: "default" } },
  });
  assert.equal(defaultOptions.status, 403, JSON.stringify(defaultOptions.data));

  const callsBeforeMissingSelection = calls.length;
  const missingSelection = await keyClient.request("/api/sub2api/options", {});
  assert.equal(missingSelection.status, 400, JSON.stringify(missingSelection.data));
  assert.equal(calls.length, callsBeforeMissingSelection, "Key 省略 Sub2API 配置不得回退管理员默认");

  const personalOptions = await keyClient.request("/api/sub2api/options", {
    integrations: {
      sub2api: {
        source: "personal",
        config: {
          baseUrl: "http://personal-sub2api.fixture",
          adminApiKey: "personal-secret-key",
        },
      },
    },
  });
  assert.equal(personalOptions.status, 200, JSON.stringify(personalOptions.data));
  assert.equal(calls.at(-1).apiKey, "personal-secret-key");
  assert.match(calls.at(-1).url, /^http:\/\/personal-sub2api\.fixture\//);

  const callsBeforeMissingSecret = calls.length;
  const missingSecret = await keyClient.request("/api/sub2api/options", {
    integrations: {
      sub2api: {
        source: "personal",
        config: { baseUrl: "http://personal-sub2api.fixture" },
      },
    },
  });
  assert.equal(missingSecret.status, 400, JSON.stringify(missingSecret.data));
  assert.equal(calls.length, callsBeforeMissingSecret, "个人配置缺密钥时不得回退后台密钥");

  const forbidden = await limitedClient.request("/api/sub2api/options", {
    integrations: {
      sub2api: {
        source: "personal",
        config: {
          baseUrl: "http://personal-sub2api.fixture",
          adminApiKey: "personal-secret-key",
        },
      },
    },
  });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.data));

  const settings = await admin.request("/api/admin/settings");
  assert.equal(settings.status, 200);
  assert.equal(settings.data.integrations.sub2api.adminApiKey.configured, true);
  assert.equal(JSON.stringify(settings.data).includes("personal-secret-key"), false);
});

test("Key 省略邮件集成时使用个人空配置，仍可提交普通授权任务", { timeout: 30_000 }, async (t) => {
  const fixture = await createPersonalIntegrationFixture();
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  await admin.request("/api/admin/settings", {
    integrations: {
      mail: {
        method: "GET",
        url: "http://default-mail.fixture/inbox",
        headers: { authorization: "Bearer default-mail-secret" },
      },
    },
  }, { method: "PATCH" });
  const key = await createKey(admin, "省略邮件配置", ["authorization"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const created = await client.request("/api/jobs", {
    email: "mail-omitted@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));

  const row = await fixture.database.query(
    "SELECT payload FROM app_jobs WHERE id = $1",
    [created.data.job.id],
  );
  assert.equal(row.rowCount, 1);
  const box = createSecretBox(fixture.key);
  const snapshot = box.open(
    JSON.parse(row.rows[0].payload),
    `job:key:${key.id}:${created.data.job.id}`,
  );
  assert.deepEqual(snapshot.mailIntegration, {
    source: "personal",
    config: { method: "GET", url: null, headers: {} },
  });
  assert.equal(JSON.stringify(snapshot).includes("default-mail-secret"), false);
});

test("Sub2API 上传只接受本工作区任务，其他 Key 和管理员全局视图都不能跨区上传", { timeout: 30_000 }, async (t) => {
  const children = new Map();
  const fixture = await createPersonalIntegrationFixture({
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      child.kill = (signal) => {
        setImmediate(() => child.emit("close", null, signal));
        return true;
      };
      children.set(args[args.indexOf("--email") + 1], child);
      return child;
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyA = await createKey(admin, "上传工作区 A", ["authorization", "sub2api_upload"]);
  const keyB = await createKey(admin, "上传工作区 B", ["authorization", "sub2api_upload"]);
  const clientA = fixture.client();
  const clientB = fixture.client();
  assert.equal((await clientA.key(keyA.secret)).status, 200);
  assert.equal((await clientB.key(keyB.secret)).status, 200);

  const created = await clientA.request("/api/jobs", { email: "workspace-a@example.test" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;

  const payload = {
    ids: [jobId],
    integrations: {
      sub2api: {
        source: "personal",
        config: {
          baseUrl: "http://personal-sub2api.fixture",
          adminApiKey: "personal-secret-key",
        },
      },
    },
  };
  for (const client of [clientB, admin]) {
    const crossWorkspace = await client.request("/api/sub2api/upload", payload);
    assert.equal(crossWorkspace.status, 404, JSON.stringify(crossWorkspace.data));
  }
});

test("个人邮件集成写入加密任务快照且不进入公开任务视图", { timeout: 30_000 }, async (t) => {
  const fixture = await createPersonalIntegrationFixture({
    spawnImpl(_file, args) {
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
  const key = await createKey(admin, "邮件快照测试", ["authorization"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const personalMail = {
    source: "personal",
    config: {
      method: "POST",
      url: "http://personal-mail.fixture/inbox",
      headers: { authorization: "Bearer personal-mail-secret" },
    },
  };
  const created = await client.request("/api/jobs", {
    email: "personal-mail@example.test",
    mailApiUrl: personalMail.config.url,
    mailRequestBody: "email=personal-mail%40example.test",
    integrations: { mail: personalMail },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;

  const publicJobs = await client.request("/api/jobs");
  assert.equal(publicJobs.status, 200);
  const publicJson = JSON.stringify(publicJobs.data);
  assert.equal(publicJson.includes("personal-mail-secret"), false);
  assert.equal(publicJson.includes("personalMail"), false);
  assert.equal(publicJson.includes("mailIntegration"), false);

  const row = await fixture.database.query(
    "SELECT payload FROM app_jobs WHERE id = $1",
    [jobId],
  );
  assert.equal(row.rowCount, 1);
  const box = createSecretBox(fixture.key);
  const snapshot = box.open(JSON.parse(row.rows[0].payload), `job:key:${key.id}:${jobId}`);
  assert.deepEqual(snapshot.mailIntegration, personalMail);
  assert.equal(snapshot.mailIntegration.config.headers.authorization, "Bearer personal-mail-secret");

  const raw = JSON.stringify(row.rows[0]);
  assert.equal(raw.includes("personal-mail-secret"), false, "密钥必须以密文形式持久化");
});

test("Key 不能通过个人配置修改管理员全局设置", { timeout: 30_000 }, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = await createKey(admin, "设置边界测试", ["authorization", "sub2api_upload"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const response = await client.request("/api/admin/settings", {
    integrations: {
      sub2api: {
        baseUrl: "http://personal-sub2api.fixture",
        adminApiKey: "personal-secret-key",
      },
    },
  }, { method: "PATCH" });
  assert.equal(response.status, 403, JSON.stringify(response.data));
});

test("短信选项允许有 sms 权限的 Key 使用个人配置，不要求管理员身份", { timeout: 30_000 }, async (t) => {
  const smsRequests = [];
  const smsServer = await startSmsProviderServer(smsRequests);
  t.after(() => closeServer(smsServer.server));
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite",
    env: { SMSBOWER_API_BASE: `${smsServer.baseUrl}/handler_api.php` },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const configured = await admin.request("/api/admin/settings", {
    integrations: {
      sms: {
        providerId: "smsbower",
        config: { apiKey: "default-sms-key", service: "dr", country: "1001", maxPrice: "0.42" },
      },
    },
  }, { method: "PATCH" });
  assert.equal(configured.status, 200, JSON.stringify(configured.data));

  const key = await createKey(admin, "短信个人配置", ["sms"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const personal = await client.request("/api/sms-providers/smsbower/options", {
    integrations: {
      sms: {
        source: "personal",
        config: {
          providerId: "smsbower",
          config: { apiKey: "personal-sms-key", service: "dr", country: "1001", maxPrice: "0.42" },
        },
      },
    },
  });
  assert.equal(personal.status, 200, JSON.stringify(personal.data));
  assert.ok(smsRequests.length >= 2);
  assert.ok(smsRequests.every(({ apiKey }) => apiKey === "personal-sms-key"));

  const beforeMissing = smsRequests.length;
  const missingApiKey = await client.request("/api/sms-providers/smsbower/options", {
    integrations: {
      sms: {
        source: "personal",
        config: {
          providerId: "smsbower",
          config: { service: "dr", country: "1001" },
        },
      },
    },
  });
  assert.equal(missingApiKey.status, 400, JSON.stringify(missingApiKey.data));
  assert.equal(smsRequests.length, beforeMissing, "个人短信配置缺少密钥时不得继承后台密钥");

  const mismatch = await client.request("/api/sms-providers/luban/options", {
    integrations: {
      sms: {
        source: "personal",
        config: { providerId: "smsbower", config: { apiKey: "personal-sms-key" } },
      },
    },
  });
  assert.equal(mismatch.status, 400, JSON.stringify(mismatch.data));
});

test("Key 不能读取或修改 Sub2API 后台巡检", { timeout: 30_000 }, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = await createKey(admin, "巡检边界", ["sub2api_upload"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const getStatus = await client.request("/api/sub2api/monitor", undefined, { method: "GET" });
  const enable = await client.request("/api/sub2api/monitor", { enabled: true });
  const check = await client.request("/api/sub2api/monitor/check", {});
  assert.equal(getStatus.status, 403, JSON.stringify(getStatus.data));
  assert.equal(enable.status, 403, JSON.stringify(enable.data));
  assert.equal(check.status, 403, JSON.stringify(check.data));
});

test("两个 Key 的个人 Sub2API 请求并发执行时请求头不串用", { timeout: 30_000 }, async (t) => {
  const calls = [];
  const fixture = await createAdminFixture({
    databaseDriver: "sqlite",
    integrationFetchImpl: async (url, options = {}) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
      });
      return sub2ApiResponse(url);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyA = await createKey(admin, "并发集成 A", ["sub2api_upload"]);
  const keyB = await createKey(admin, "并发集成 B", ["sub2api_upload"]);
  const clientA = fixture.client();
  const clientB = fixture.client();
  assert.equal((await clientA.key(keyA.secret)).status, 200);
  assert.equal((await clientB.key(keyB.secret)).status, 200);

  const [resultA, resultB] = await Promise.all([
    clientA.request("/api/sub2api/options", {
      integrations: {
        sub2api: {
          source: "personal",
          config: { baseUrl: "http://personal-a.fixture", adminApiKey: "personal-a-key" },
        },
      },
    }),
    clientB.request("/api/sub2api/options", {
      integrations: {
        sub2api: {
          source: "personal",
          config: { baseUrl: "http://personal-b.fixture", adminApiKey: "personal-b-key" },
        },
      },
    }),
  ]);
  assert.equal(resultA.status, 200, JSON.stringify(resultA.data));
  assert.equal(resultB.status, 200, JSON.stringify(resultB.data));
  assert.ok(calls.length >= 4);
  const callsA = calls.filter(({ url }) => url.startsWith("http://personal-a.fixture/"));
  const callsB = calls.filter(({ url }) => url.startsWith("http://personal-b.fixture/"));
  assert.ok(callsA.length >= 2);
  assert.ok(callsB.length >= 2);
  assert.ok(callsA.every(({ apiKey }) => apiKey === "personal-a-key"));
  assert.ok(callsB.every(({ apiKey }) => apiKey === "personal-b-key"));
});

test("真实完成授权后使用个人 Sub2API 配置上传，后台默认配置保持不变", { timeout: 30_000 }, async (t) => {
  const calls = [];
  const fixture = await createPersonalIntegrationFixture({
    integrationFetchImpl: async (url, options = {}) => {
      calls.push({
        url: String(url),
        apiKey: options.headers?.["x-api-key"] || options.headers?.["X-API-Key"] || "",
        method: options.method || "GET",
        body: options.body ? JSON.parse(options.body) : null,
      });
      return sub2ApiResponse(url);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const configured = await admin.request("/api/admin/settings", {
    integrations: {
      sub2api: {
        baseUrl: "http://default-sub2api.fixture",
        adminApiKey: "default-secret-key",
        groupIds: [99],
      },
    },
  }, { method: "PATCH" });
  assert.equal(configured.status, 200, JSON.stringify(configured.data));
  const defaultBefore = (await admin.request("/api/admin/settings")).data.integrations.sub2api;

  const key = await createKey(admin, "真实授权上传", ["authorization", "sub2api_upload"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const created = await client.request("/api/jobs", {
    email: "upload-success@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;

  const completed = await waitFor(async () => {
    const jobs = await client.request("/api/jobs");
    assert.equal(jobs.status, 200, JSON.stringify(jobs.data));
    return jobs.data.jobs.find((job) => job.id === jobId && job.status === "completed");
  });
  assert.equal(completed.canDownload, true, JSON.stringify(completed));

  const personalConfig = {
    baseUrl: "http://personal-upload-sub2api.fixture",
    adminApiKey: "personal-upload-secret",
    groupIds: [7, 11],
  };
  const uploaded = await client.request("/api/sub2api/upload", {
    ids: [jobId],
    integrations: {
      sub2api: {
        source: "personal",
        config: personalConfig,
      },
    },
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.groupIds.join(","), "7,11", JSON.stringify(uploaded.data));

  const uploadCall = [...calls].reverse()
    .find((call) => call.url.endsWith("/api/v1/admin/accounts/import/codex-session"));
  assert.ok(uploadCall, JSON.stringify(calls));
  assert.equal(uploadCall.method, "POST");
  assert.equal(uploadCall.apiKey, "personal-upload-secret");
  assert.match(uploadCall.url, /^http:\/\/personal-upload-sub2api\.fixture\//);
  assert.deepEqual(uploadCall.body.group_ids, [7, 11]);
  assert.equal(uploadCall.body.update_existing, true);
  assert.equal(uploadCall.body.contents.length, 1);
  const imported = JSON.parse(uploadCall.body.contents[0]);
  assert.equal(imported.email, "upload-success@example.test");
  assert.equal("credentials" in imported, false);
  assert.equal("extra" in imported, false);

  const defaultAfter = (await admin.request("/api/admin/settings")).data.integrations.sub2api;
  assert.deepEqual(defaultAfter, defaultBefore);
  assert.equal(JSON.stringify(defaultAfter).includes("personal-upload-secret"), false);
});

test("重启后个人邮件集成仍从任务加密快照恢复，不读取新的后台默认值", { timeout: 30_000 }, async (t) => {
  const fixture = await createPersonalIntegrationFixture({
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = await createKey(admin, "重启邮件快照", ["authorization"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const personalMail = {
    source: "personal",
    config: {
      method: "POST",
      url: "http://personal-mail-restart.fixture/inbox",
      headers: { authorization: "Bearer restart-mail-secret" },
    },
  };
  const created = await client.request("/api/jobs", {
    email: "restart-mail@example.test",
    mailApiUrl: personalMail.config.url,
    mailRequestBody: "email=restart-mail%40example.test",
    integrations: { mail: personalMail },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;

  const readSnapshot = async () => {
    const row = await fixture.database.query(
      "SELECT payload FROM app_jobs WHERE id = $1",
      [jobId],
    );
    assert.equal(row.rowCount, 1);
    const box = createSecretBox(fixture.key);
    return box.open(JSON.parse(row.rows[0].payload), `job:key:${key.id}:${jobId}`);
  };
  const beforeRestart = await readSnapshot();
  assert.deepEqual(beforeRestart.mailIntegration, personalMail);

  const changed = await admin.request("/api/admin/settings", {
    integrations: {
      mail: {
        method: "GET",
        url: "http://changed-default-mail.fixture/inbox",
        headers: { authorization: "Bearer changed-default-secret" },
      },
    },
  }, { method: "PATCH" });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));

  await fixture.restart();

  const afterRestart = await readSnapshot();
  assert.deepEqual(afterRestart.mailIntegration, personalMail);
  assert.notDeepEqual(afterRestart.mailIntegration, changed.data.integrations.mail);
});

test("Session Studio 重登请求的个人邮件配置写入任务快照", { timeout: 30_000 }, async (t) => {
  const fixture = await createPersonalIntegrationFixture({
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = await createKey(admin, "Studio 邮件配置", ["authorization"]);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const personalMail = {
    source: "personal",
    config: {
      method: "GET",
      url: "http://studio-mail.fixture/inbox",
      headers: { authorization: "Bearer studio-mail-secret" },
    },
  };
  const response = await client.request("/api/v1/relogin", {
    action: "start",
    auth_mode: "email_otp",
    email: "studio-personal@example.test",
    inbox_url: personalMail.config.url,
    integrations: { mail: personalMail },
  }, {
    method: "POST",
    headers: { "x-session-studio-client": "fixture-studio-client-123" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  const streamEvents = String(response.data).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const resultEvent = streamEvents.find((event) => event.type === "result");
  assert.ok(resultEvent, String(response.data));
  assert.equal(JSON.stringify(resultEvent).includes("studio-mail-secret"), false);

  const jobId = resultEvent.payload.job_id;
  assert.equal(typeof jobId, "string", JSON.stringify(response.data));
  const row = await fixture.database.query("SELECT payload FROM app_jobs WHERE id = $1", [jobId]);
  assert.equal(row.rowCount, 1);
  const box = createSecretBox(fixture.key);
  const snapshot = box.open(JSON.parse(row.rows[0].payload), `job:key:${key.id}:${jobId}`);
  assert.deepEqual(snapshot.mailIntegration, personalMail);
});

async function createKey(admin, name, modules) {
  const response = await admin.request("/api/admin/keys", {
    name,
    modules,
    maxConcurrency: 2,
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data;
}

function sub2ApiResponse(url) {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith("/groups/all")) {
    return jsonResponse([{ id: 7, name: "测试号池", status: "active" }]);
  }
  if (pathname.endsWith("/proxies/all")) {
    return jsonResponse([{ id: 3, name: "测试代理", protocol: "http", host: "proxy.fixture", port: 8080 }]);
  }
  if (pathname.endsWith("/accounts/import/codex-session")) {
    return jsonResponse({
      code: 0,
      data: {
        total: 1,
        created: 1,
        updated: 0,
        skipped: 0,
        failed: 0,
        items: [{ index: 1, action: "created", account_id: 301 }],
      },
    });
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
      url: url.toString(),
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
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(intervalMs);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}
