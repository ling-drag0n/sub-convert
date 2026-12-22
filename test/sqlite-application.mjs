import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";

test("SQLite 真实 HTTP：管理员、设置、Key、任务取消和重启恢复", { timeout: 30_000 }, async (t) => {
  const children = new Map();
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    databaseDriver: "sqlite",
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
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const initialSettings = await admin.request("/api/admin/settings");
  assert.equal(initialSettings.status, 200);

  const saved = await admin.request("/api/admin/settings", {
    policies: { authorization: "public", probe: "off" },
    limits: { protocol: 3 },
  }, { method: "PATCH" });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const key = await admin.request("/api/admin/keys", {
    name: "SQLite fixture key",
    modules: ["authorization"],
    maxConcurrency: 1,
  });
  assert.equal(key.status, 201, JSON.stringify(key.data));

  const client = fixture.client();
  assert.equal((await client.key(key.data.secret)).status, 200);
  const created = await client.request("/api/jobs", { email: "sqlite-cancel@example.test" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const jobId = created.data.job.id;
  await waitFor(() => children.has("sqlite-cancel@example.test"));

  const canceled = await client.request(`/api/jobs/${jobId}/cancel`, {});
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  await waitFor(async () => {
    const response = await client.request("/api/jobs");
    return response.data.jobs[0]?.status === "canceled";
  });

  const stored = await fixture.database.query(
    "SELECT status, scope FROM app_jobs WHERE id = $1",
    [jobId],
  );
  assert.equal(stored.rows[0].status, "canceled");
  assert.equal(stored.rows[0].scope, `key:${key.data.id}`);

  await fixture.restart();
  const afterRestart = await client.request("/api/jobs");
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.data.jobs[0].id, jobId);
  assert.equal(afterRestart.data.jobs[0].status, "canceled");

  const persistedSettings = await admin.request("/api/admin/settings");
  assert.equal(persistedSettings.status, 200);
  assert.equal(persistedSettings.data.policies.authorization, "public");
  assert.equal(persistedSettings.data.limits.protocol, 3);
});

async function waitFor(check, timeout = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error("等待 SQLite 应用状态超时");
}
