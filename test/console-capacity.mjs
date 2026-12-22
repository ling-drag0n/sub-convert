import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createConsoleApplication } from "../src/console/application.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";
import { createDatabaseFixture, seedAuthorizationProxy, seedPublicAccess } from "./helpers/database-fixture.mjs";

test("应用接入资源准入：零槽等待，恢复后启动，收缩不杀活跃任务，关机关闭采样", { timeout: 15_000 }, async (t) => {
  const database = await createDatabaseFixture(t, { driver: "sqlite", startDatabase: false });
  await seedPublicAccess(database.pool);
  await seedAuthorizationProxy(database.pool, database.masterKey);
  await database.releaseSetup();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-capacity-"));
  await fs.mkdir(path.join(directory, "web", "dist"), { recursive: true });
  await fs.writeFile(path.join(directory, "web", "dist", "index.html"), "<html>capacity fixture</html>");
  let limit = 0;
  let changed;
  let started = 0;
  let closed = 0;
  let spawned = 0;
  let terminated = 0;
  const capacity = {
    snapshot({ configuredLimit = 20, active = 0 } = {}) {
      return { limit: Math.min(configuredLimit, limit), availableSlots: Math.max(0, limit - active), active };
    },
    async start(onChange) { started += 1; changed = onChange; },
    async close() { closed += 1; },
  };
  const app = await createConsoleApplication({
    database: database.database, masterKey: database.masterKey,
    host: "127.0.0.1", port: 0, production: true, logStartup: false,
    outputRoot: path.join(directory, "jobs"),
    webRoot: path.join(directory, "web"),
    fingerprintCatalog: { async list() { return ["chrome146"]; } },
    protocolCapacity: capacity,
    spawnImpl() {
      spawned += 1;
      const child = new EventEmitter();
      child.stdin = { write() {} };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      return child;
    },
    async terminateProtocolProcess(child) {
      terminated += 1;
      child.signalCode = "SIGTERM";
      child.emit("exit", null, "SIGTERM");
      child.emit("close", null, "SIGTERM");
    },
  });
  t.after(async () => {
    await app.close();
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await fs.rm(directory, { recursive: true, force: true });
  });
  assert.equal(started, 0, "构造应用不启动容量采样");
  const address = await app.start();
  assert.equal(started, 1);
  const base = `http://127.0.0.1:${address.port}`;
  const client = createSessionClient(() => base);
  assert.equal((await client.guest()).status, 201);
  const created = await client.request("/api/jobs", {
    email: "capacity-fixture@example.test", password: "FIXTURE_PASSWORD",
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  await delay(30);
  assert.equal(spawned, 0);
  assert.equal(app.getState().protocolCapacity.limit, 0);
  limit = 1;
  changed();
  await waitUntil(() => spawned === 1);
  assert.equal(app.getState().protocolCapacity.active, 1);
  limit = 0;
  changed();
  await delay(20);
  assert.equal(terminated, 0, "资源收缩仅阻止新准入");
  await app.close();
  assert.equal(terminated, 1);
  assert.equal(closed, 1);
  assert.equal(app.getState().lifecycle, "closed");
});

async function waitUntil(predicate) {
  const deadline = Date.now() + 5_000;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate(), "fixture did not reach the expected state within 5 seconds");
}
