import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createConsoleApplication } from "../src/console/application.mjs";
import { createDatabase } from "../src/console/infrastructure/database.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";
import { createDatabaseFixture, seedAuthorizationProxy, seedPublicAccess } from "./helpers/database-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-runtime-"));
  const databaseFixture = await createDatabaseFixture(t, {
    driver: process.env.SUB_CONVERT_TEST_DATABASE_URL ? "postgres" : "sqlite",
    startDatabase: false,
  });
  await seedPublicAccess(databaseFixture.pool);
  await seedAuthorizationProxy(databaseFixture.pool, databaseFixture.masterKey);
  await databaseFixture.releaseSetup();
  const webRoot = path.join(directory, "web");
  await fs.mkdir(path.join(webRoot, "dist"), { recursive: true });
  await fs.writeFile(path.join(webRoot, "index.html"), "<html><body>runtime development fixture</body></html>");
  await fs.writeFile(path.join(webRoot, "dist", "index.html"), "<html><body>runtime production fixture</body></html>");
  const applications = [];
  t.after(async () => {
    await Promise.allSettled(applications.map((app) => app.close()));
    const relative = path.relative(os.tmpdir(), directory);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const options = {
      host: "127.0.0.1", port: 0, production: true, webRoot,
      outputRoot: path.join(directory, "jobs"), logStartup: false,
      protocolScript: path.join(root, "test", "mock-protocol-login.mjs"),
      database: databaseFixture.database,
      masterKey: databaseFixture.masterKey,
  };
  return {
    directory, options, databaseFixture,
    async create(overrides = {}) {
      const app = await createConsoleApplication({ ...options, ...overrides });
      applications.push(app);
      return app;
    },
  };
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("创建与监听分离，关闭未启动实例不创建数据目录", { timeout: 10_000 }, async (t) => {
  const { options, create } = await fixture(t);
  const app = await create();
  assert.equal(app.server, null);
  assert.equal(app.handle, null);
  assert.equal(app.getState().lifecycle, "created");
  await assert.rejects(fs.access(options.outputRoot), { code: "ENOENT" });
  const closed = app.close();
  assert.equal(app.close(), closed);
  await closed;
  assert.equal(app.getState().lifecycle, "closed");
  await assert.rejects(app.start(), { code: "ERR_CONSOLE_LIFECYCLE" });
  await assert.rejects(fs.access(options.outputRoot), { code: "ENOENT" });
});

test("同一实例重复启动幂等，两个实例的令牌、任务与邮箱锁相互独立", { timeout: 20_000 }, async (t) => {
  const firstFixture = await fixture(t);
  const secondFixture = await fixture(t);
  const first = await firstFixture.create();
  const second = await secondFixture.create();
  const start = first.start();
  assert.equal(first.start(), start);
  const [firstAddress, secondAddress] = await Promise.all([start, second.start()]);
  assert.deepEqual(await first.start(), firstAddress);
  assert.notEqual(firstAddress.port, secondAddress.port);
  const firstBase = `http://127.0.0.1:${firstAddress.port}`;
  const secondBase = `http://127.0.0.1:${secondAddress.port}`;
  const firstClient = createSessionClient(() => firstBase);
  const secondClient = createSessionClient(() => secondBase);
  assert.equal((await firstClient.guest()).status, 201);
  assert.equal((await secondClient.guest()).status, 201);
  const created = await fetch(`${firstBase}/api/jobs`, {
    method: "POST",
    headers: {
      cookie: firstClient.cookie,
      "x-csrf-token": firstClient.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: "runtime-fixture@example.test" }),
  });
  assert.equal(created.status, 201, await created.text());
  const firstJobs = await firstClient.request("/api/jobs");
  const secondJobs = await secondClient.request("/api/jobs");
  assert.equal(firstJobs.data.pagination.total, 1);
  assert.equal(secondJobs.data.pagination.total, 0);
  const wrongSession = await fetch(`${secondBase}/api/jobs`, { headers: { cookie: firstClient.cookie } });
  assert.equal(wrongSession.status, 401);
  assert.equal(first.getState().jobCount, 1);
  assert.equal(second.getState().jobCount, 0);
});

test("监听失败清理开发服务和 HMR 端口，失败实例保持明确关闭状态", { timeout: 20_000 }, async (t) => {
  const { create } = await fixture(t);
  const occupied = net.createServer();
  const port = await listen(occupied);
  t.after(() => close(occupied));
  const candidate = net.createServer();
  const hmrPort = await listen(candidate);
  await close(candidate);
  const app = await create({ port, hmrPort, production: false, webRoot: path.join(root, "web") });
  await assert.rejects(app.start(), { code: "EADDRINUSE" });
  assert.equal(app.server, null);
  assert.equal(app.handle, null);
  assert.equal(app.getState().lifecycle, "closed");
  await assert.rejects(app.start(), { code: "ERR_CONSOLE_LIFECYCLE" });
  const released = net.createServer();
  await listen(released, hmrPort);
  await close(released);
});

test("启动与关闭竞争时只清理一次，关闭后不能恢复半初始化实例", { timeout: 10_000 }, async (t) => {
  const { create } = await fixture(t);
  const app = await create();
  const started = app.start();
  const stopped = app.close();
  assert.equal(app.close(), stopped);
  const result = await Promise.allSettled([started, stopped]);
  assert.equal(result[0].status, "rejected");
  assert.equal(result[0].reason.code, "ERR_CONSOLE_LIFECYCLE");
  assert.equal(result[1].status, "fulfilled");
  assert.equal(app.getState().lifecycle, "closed");
  assert.equal(app.server, null);
  await assert.rejects(app.start(), { code: "ERR_CONSOLE_LIFECYCLE" });
});

test("关机等待正在保存的创建命令，并阻止保存完成后的任务提交", { timeout: 10_000 }, async (t) => {
  let enteredSave;
  let releaseSave;
  const entered = new Promise((resolve) => { enteredSave = resolve; });
  const save = new Promise((resolve) => { releaseSave = resolve; });
  t.after(() => releaseSave());
  const { create, databaseFixture } = await fixture(t);
  const originalTransaction = databaseFixture.database.transaction;
  const delayedDatabase = {
    ...databaseFixture.database,
    transaction: async (...args) => {
      enteredSave();
      await save;
      return originalTransaction(...args);
    },
  };
  Object.defineProperties(delayedDatabase, {
    healthy: { get: () => databaseFixture.database.healthy },
    pool: { get: () => databaseFixture.database.pool },
  });
  const app = await create({
    database: delayedDatabase,
  });
  const address = await app.start();
  const base = `http://127.0.0.1:${address.port}`;
  const client = createSessionClient(() => base);
  assert.equal((await client.guest()).status, 201);
  const response = fetch(`http://127.0.0.1:${address.port}/api/jobs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: client.cookie,
      "x-csrf-token": client.csrf,
    },
    body: JSON.stringify({ email: "closing@example.test", password: "FIXTURE_PASSWORD" }),
  });
  await entered;
  let closed = false;
  const closing = app.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  releaseSave();
  assert.equal((await response).status, 503);
  await closing;
  assert.equal(app.getState().lifecycle, "closed");
  assert.equal(app.getState().jobCount, 0);
  const observer = databaseFixture.driver === "sqlite"
    ? createDatabase({ driver: "sqlite", filename: databaseFixture.filename })
    : databaseFixture.base;
  if (databaseFixture.driver === "sqlite") await observer.start({ acquireLock: false });
  const stored = await observer.query(
    databaseFixture.driver === "sqlite"
      ? "SELECT 1 FROM app_credentials WHERE email = $1"
      : `SELECT 1 FROM "${databaseFixture.schema}".app_credentials WHERE email = $1`,
    ["closing@example.test"],
  );
  if (databaseFixture.driver === "sqlite") await observer.close();
  assert.equal(stored.rowCount, 0);
});

test("删除任务先等待协议进程退出，再删除任务目录", { timeout: 10_000 }, async (t) => {
  let reportSpawn;
  let reportStop;
  const spawned = new Promise((resolve) => { reportSpawn = resolve; });
  const stopping = new Promise((resolve) => { reportStop = resolve; });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.kill = (signal) => { reportStop(signal); return true; };
  t.after(() => child.emit("close", null, "SIGTERM"));
  const { create, options } = await fixture(t);
  const app = await create({
    spawnImpl() {
      reportSpawn();
      return child;
    },
    terminateProtocolProcess(target, signal) {
      return target.kill(signal);
    },
  });
  const address = await app.start();
  const base = `http://127.0.0.1:${address.port}`;
  const client = createSessionClient(() => base);
  assert.equal((await client.guest()).status, 201);
  const headers = {
    "content-type": "application/json",
    cookie: client.cookie,
    "x-csrf-token": client.csrf,
  };
  const created = await fetch(`${base}/api/jobs`, {
    method: "POST", headers, body: JSON.stringify({ email: "delete-waits@example.test" }),
  });
  assert.equal(created.status, 201);
  const { job } = await created.json();
  await spawned;
  const directory = path.join(options.outputRoot, job.id);
  const remove = fs.rm;
  let releaseRemoval;
  let reportRemoval;
  const removalEntered = new Promise((resolve) => { reportRemoval = resolve; });
  const removalReleased = new Promise((resolve) => { releaseRemoval = resolve; });
  fs.rm = async (target, ...args) => {
    if (path.resolve(target) === directory) {
      reportRemoval();
      await removalReleased;
    }
    return remove.call(fs, target, ...args);
  };
  t.after(() => { fs.rm = remove; releaseRemoval(); });
  const deletion = fetch(`${base}/api/jobs/delete-batch`, {
    method: "POST", headers, body: JSON.stringify({ ids: [job.id] }),
  });
  assert.equal(await stopping, "SIGTERM");
  await fs.access(directory);
  child.emit("close", null, "SIGTERM");
  await removalEntered;
  // 越过持久化扫描节流，让查询确实读取仍在删除的任务目录。
  await delay(2_050);
  const duringDelete = await fetch(`${base}/api/jobs`, { headers });
  assert.equal((await duringDelete.json()).pagination.total, 0);
  releaseRemoval();
  assert.equal((await deletion).status, 200);
  await assert.rejects(fs.access(directory), { code: "ENOENT" });
  assert.equal(app.getState().jobCount, 0);
});
