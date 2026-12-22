import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

test("管理员任务 CRUD：跨工作区查看、更新资料、清空日志并删除", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyResponse = await admin.request("/api/admin/keys", {
    name: "任务 CRUD 测试",
    modules: ["authorization"],
    maxConcurrency: 2,
  });
  assert.equal(keyResponse.status, 201, JSON.stringify(keyResponse.data));

  const owner = fixture.client();
  const foreign = fixture.client();
  assert.equal((await owner.key(keyResponse.data.secret)).status, 200);
  const created = await owner.request("/api/jobs", {
    email: "admin-crud@example.test",
    password: "fixture-original-password",
    totpSecret: "NB2W45DFOIZAQWER",
    proxyUrl: "http://fixture-user:fixture-pass@proxy.example.test:8080",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.job.id;

  await waitFor(async () => {
    const response = await owner.request("/api/jobs");
    return response.data?.jobs?.[0]?.status === "completed";
  });

  const detail = await admin.request(`/api/jobs/${id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assert.equal(detail.data.job.id, id);
  assert.equal(detail.data.job.scope, `key:${keyResponse.data.id}`);
  assert.equal("password" in detail.data.job, false);
  assert.equal("totpSecret" in detail.data.job, false);
  assert.equal("proxyUrl" in detail.data.job, false);

  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).status, 200);
  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).data.logs.length > 0, true);

  assert.ok([200, 201].includes((await foreign.guest()).status));
  assert.equal((await foreign.request(`/api/jobs/${id}`)).status, 404);
  assert.equal((await foreign.request(`/api/jobs/${id}/logs`)).status, 404);
  assert.equal((await owner.request(`/api/jobs/${id}/logs`, {}, {
    method: "DELETE",
  })).status, 403);
  assert.equal((await owner.request(`/api/jobs/${id}`, { password: "not-admin" }, {
    method: "PATCH",
  })).status, 403);

  const noCsrf = await admin.request(`/api/jobs/${id}`, {
    password: "missing-csrf",
  }, { method: "PATCH", omitCsrf: true });
  assert.equal(noCsrf.status, 403);

  const invalidFilter = await admin.request(
    "/api/admin/jobs?email=not-an-email",
  );
  assert.equal(invalidFilter.status, 400);

  for (const body of [
    {},
    { email: "changed@example.test" },
    { scope: "scope:changed" },
    { status: "completed" },
    { logs: "changed" },
    { password: 1234 },
    { unknownField: "changed" },
  ]) {
    const invalid = await admin.request(`/api/jobs/${id}`, body, { method: "PATCH" });
    assert.equal(invalid.status, 400, `${JSON.stringify(body)}: ${JSON.stringify(invalid.data)}`);
  }

  const updated = await admin.request(`/api/jobs/${id}`, {
    password: "fixture-updated-password",
  }, { method: "PATCH" });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal("password" in updated.data.job, false);

  const credentials = await fixture.pool.query(
    "SELECT sealed FROM app_credentials WHERE scope = $1 AND email = $2",
    [`key:${keyResponse.data.id}`, "admin-crud@example.test"],
  );
  assert.equal(credentials.rows.length, 1);
  const box = createSecretBox(fixture.key);
  const stored = box.open(
    JSON.parse(credentials.rows[0].sealed),
    `credential:key:${keyResponse.data.id}:admin-crud@example.test`,
  );
  assert.equal(stored.password, "fixture-updated-password");
  assert.equal(stored.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal(stored.proxyUrl, "http://fixture-user:fixture-pass@proxy.example.test:8080/");

  const proxyUpdated = await admin.request(`/api/jobs/${id}`, {
    proxyUrl: "http://proxy-two.example.test:8080",
  }, { method: "PATCH" });
  assert.equal(proxyUpdated.status, 200, JSON.stringify(proxyUpdated.data));
  const proxyCredentials = await fixture.pool.query(
    "SELECT sealed FROM app_credentials WHERE scope = $1 AND email = $2",
    [`key:${keyResponse.data.id}`, "admin-crud@example.test"],
  );
  const proxyStored = box.open(
    JSON.parse(proxyCredentials.rows[0].sealed),
    `credential:key:${keyResponse.data.id}:admin-crud@example.test`,
  );
  assert.equal(proxyStored.password, "fixture-updated-password");
  assert.equal(proxyStored.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal(proxyStored.proxyUrl, "http://proxy-two.example.test:8080/");

  const proxyCleared = await admin.request(`/api/jobs/${id}`, {
    proxyUrl: null,
  }, { method: "PATCH" });
  assert.equal(proxyCleared.status, 200, JSON.stringify(proxyCleared.data));
  const proxyClearedCredentials = await fixture.pool.query(
    "SELECT sealed FROM app_credentials WHERE scope = $1 AND email = $2",
    [`key:${keyResponse.data.id}`, "admin-crud@example.test"],
  );
  const proxyClearedStored = box.open(
    JSON.parse(proxyClearedCredentials.rows[0].sealed),
    `credential:key:${keyResponse.data.id}:admin-crud@example.test`,
  );
  assert.equal(proxyClearedStored.password, "fixture-updated-password");
  assert.equal(proxyClearedStored.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal(proxyClearedStored.proxyUrl, null);

  const cleared = await admin.request(`/api/jobs/${id}`, {
    password: null,
    totpSecret: null,
  }, { method: "PATCH" });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  const clearedCredentials = await fixture.pool.query(
    "SELECT sealed FROM app_credentials WHERE scope = $1 AND email = $2",
    [`key:${keyResponse.data.id}`, "admin-crud@example.test"],
  );
  assert.equal(clearedCredentials.rows.length, 0);

  const filtered = await admin.request(
    `/api/admin/jobs?email=${encodeURIComponent("admin-crud@example.test")}`,
  );
  assert.equal(filtered.status, 200, JSON.stringify(filtered.data));
  assert.equal(filtered.data.pagination.total, 1);
  assert.equal(filtered.data.jobs[0].id, id);

  const clearedLogs = await admin.request(`/api/jobs/${id}/logs`, {}, {
    method: "DELETE",
  });
  assert.equal(clearedLogs.status, 200, JSON.stringify(clearedLogs.data));
  assert.equal(clearedLogs.data.logs, "");
  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).data.logs, "");

  const downloadBeforeRestart = await admin.request(`/api/jobs/${id}/download`);
  assert.equal(downloadBeforeRestart.status, 200);
  await fixture.restart();
  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).data.logs, "");
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).status, 200);

  assert.equal((await admin.request("/api/jobs/delete-batch", { ids: [id] })).status, 200);
  assert.equal((await admin.request(`/api/jobs/${id}`)).status, 404);
  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).status, 404);
});

test("管理员不能编辑运行中的任务", {
  timeout: 60_000,
}, async (t) => {
  let child;
  let killCount = 0;
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    spawnImpl() {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      let exited = false;
      child.kill = (signal) => {
        if (!exited) {
          exited = true;
          killCount += 1;
          setImmediate(() => child.emit("close", null, signal));
        }
        return true;
      };
      return child;
    },
    terminateProtocolProcess(process, signal) {
      return process.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = (await admin.request("/api/admin/keys", {
    name: "活动编辑测试",
    modules: ["authorization"],
    maxConcurrency: 1,
  })).data;
  const owner = fixture.client();
  await owner.key(key.secret);
  const created = await owner.request("/api/jobs", {
    email: "admin-active-edit@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.job.id;
  await waitFor(async () => {
    const response = await owner.request(`/api/jobs/${id}`);
    return Boolean(child) && ["starting", "working"].includes(response.data?.job?.status);
  });

  const globalJobs = await admin.request("/api/admin/jobs");
  assert.equal(globalJobs.status, 200, JSON.stringify(globalJobs.data));
  const globalJob = globalJobs.data.jobs.find((item) => item.id === id);
  assert.equal(globalJob?.scope, `key:${key.id}`);
  const globalDetail = await admin.request(`/api/jobs/${id}`);
  assert.equal(globalDetail.status, 200, JSON.stringify(globalDetail.data));
  assert.equal(globalDetail.data.job.scope, `key:${key.id}`);

  child.stdout.emit("data", Buffer.from("before-clear\n"));
  await waitFor(async () => {
    const response = await admin.request(`/api/jobs/${id}/logs`);
    return response.data?.logs?.includes("before-clear");
  });
  const cleared = await admin.request(`/api/jobs/${id}/logs`, {}, { method: "DELETE" });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.logs, "");
  assert.equal(killCount, 0, "清空日志不能停止运行中的协议进程");

  child.stdout.emit("data", Buffer.from("after-clear\n"));
  await waitFor(async () => {
    const response = await admin.request(`/api/jobs/${id}/logs`);
    return response.data?.logs?.includes("after-clear");
  });
  const afterClear = await admin.request(`/api/jobs/${id}/logs`);
  assert.equal(afterClear.data.logs.includes("before-clear"), false);
  assert.equal(afterClear.data.logs.includes("after-clear"), true);

  const update = await admin.request(`/api/jobs/${id}`, {
    password: "should-be-rejected",
  }, { method: "PATCH" });
  assert.equal(update.status, 409, JSON.stringify(update.data));
  assert.ok(child);

  const canceled = await admin.request(`/api/jobs/${id}/cancel`, {}, { method: "POST" });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  await waitFor(async () => (await admin.request(`/api/jobs/${id}`)).data?.job?.status === "canceled");
  await fixture.restart();
  const afterRestart = await admin.request(`/api/jobs/${id}/logs`);
  assert.equal(afterRestart.status, 200, JSON.stringify(afterRestart.data));
  assert.equal(afterRestart.data.logs.includes("before-clear"), false);
  assert.equal(afterRestart.data.logs.includes("after-clear"), true);
});

test("管理员并发清空同一任务日志不会复活任务或丢失结果", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const key = (await admin.request("/api/admin/keys", {
    name: "日志并发测试",
    modules: ["authorization"],
    maxConcurrency: 4,
  })).data;
  const owner = fixture.client();
  assert.equal((await owner.key(key.secret)).status, 200);
  const created = await owner.request("/api/jobs", {
    email: "admin-log-concurrency@example.test",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.job.id;
  await waitFor(async () => (await owner.request(`/api/jobs/${id}`)).data?.job?.status === "completed");

  const before = await admin.request(`/api/jobs/${id}/logs`);
  assert.ok(before.data.logs);
  const responses = await Promise.all(Array.from({ length: 20 }, () =>
    admin.request(`/api/jobs/${id}/logs`, {}, { method: "DELETE" })));
  assert.ok(responses.every((response) => response.status === 200));

  const after = await admin.request(`/api/jobs/${id}/logs`);
  assert.equal(after.status, 200);
  assert.equal(after.data.logs, "");
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).status, 200);
  await fixture.restart();
  assert.equal((await admin.request(`/api/jobs/${id}/logs`)).data.logs, "");
  assert.equal((await admin.request(`/api/jobs/${id}/download`)).status, 200);
});

test("管理员更新收码资料：清除个人 URL，保留其他凭据并严格校验输入", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ authorizationProxy: true });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const settings = await admin.request("/api/admin/settings", {
    integrations: {
      mail: {
        method: "POST",
        url: "https://default-mail.fixture/inbox",
        headers: { authorization: "Bearer fixture-mail-secret" },
      },
    },
  }, { method: "PATCH" });
  assert.equal(settings.status, 200, JSON.stringify(settings.data));

  const key = (await admin.request("/api/admin/keys", {
    name: "收码资料测试",
    modules: ["authorization"],
    maxConcurrency: 2,
  })).data;
  const owner = fixture.client();
  assert.equal((await owner.key(key.secret)).status, 200);
  const created = await owner.request("/api/jobs", {
    email: "admin-mail-update@example.test",
    password: "mail-original-password",
    totpSecret: "NB2W45DFOIZAQWER",
    mailRequestBody: "{\"email\":\"admin-mail-update@example.test\"}",
    proxyUrl: "http://mail-user:mail-pass@proxy.example.test:8080",
    integrations: {
      mail: {
        source: "personal",
        config: {
          method: "POST",
          url: "https://personal-mail.fixture/inbox",
          headers: { authorization: "Bearer fixture-personal-mail-secret" },
        },
      },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.job.id;
  await waitFor(async () => (await owner.request(`/api/jobs/${id}`)).data?.job?.status === "completed");

  const initial = await admin.request(`/api/jobs/${id}`);
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.equal(initial.data.job.autoEmailOtp, true);

  const passwordPatch = await admin.request(`/api/jobs/${id}`, {
    password: "mail-updated-password",
  }, { method: "PATCH" });
  assert.equal(passwordPatch.status, 200, JSON.stringify(passwordPatch.data));

  const invalidUrl = await admin.request(`/api/jobs/${id}`, {
    mailApiUrl: "ftp://invalid.example.test/inbox",
  }, { method: "PATCH" });
  assert.equal(invalidUrl.status, 400);
  const invalidText = await admin.request(`/api/jobs/${id}`, {
    mailApiUrl: "not-a-url",
  }, { method: "PATCH" });
  assert.equal(invalidText.status, 400);
  const oversizedBody = await admin.request(`/api/jobs/${id}`, {
    mailRequestBody: "x".repeat(64 * 1024 + 1),
  }, { method: "PATCH" });
  assert.equal(oversizedBody.status, 400);

  const clearedUrl = await admin.request(`/api/jobs/${id}`, {
    mailApiUrl: null,
  }, { method: "PATCH" });
  assert.equal(clearedUrl.status, 200, JSON.stringify(clearedUrl.data));
  assert.equal(clearedUrl.data.job.autoEmailOtp, false);
  assert.equal(clearedUrl.data.job.hasTotpKey, true);

  const credentials = await fixture.pool.query(
    "SELECT sealed FROM app_credentials WHERE scope = $1 AND email = $2",
    [`key:${key.id}`, "admin-mail-update@example.test"],
  );
  assert.equal(credentials.rows.length, 1);
  const box = createSecretBox(fixture.key);
  const stored = box.open(
    JSON.parse(credentials.rows[0].sealed),
    `credential:key:${key.id}:admin-mail-update@example.test`,
  );
  assert.equal(stored.password, "mail-updated-password");
  assert.equal(stored.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal(stored.proxyUrl, "http://mail-user:mail-pass@proxy.example.test:8080/");
  assert.equal(stored.mailApiUrl, "");
  assert.equal(stored.mailRequestBody, "{\"email\":\"admin-mail-update@example.test\"}");
});

async function waitFor(check, timeout = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error("等待应用状态超时");
}
