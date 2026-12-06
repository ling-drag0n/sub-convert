import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRunOutputPath, publishRunOutput } from "../src/job-output.mjs";
import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";
import { createAccessService } from "../src/access/service.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

const drivers = process.env.SUB_CONVERT_TEST_DRIVER === "sqlite" ? ["sqlite"] : ["postgres", "sqlite"];
const timestamp = "2026-12-06T00:00:00.000Z";

for (const driver of drivers) {
  test(`${driver} 共同存储合同`, { timeout: 60_000 }, async (t) => {
    const fixture = await createDatabaseFixture(t, { driver });
    const database = fixture.database;
    const secrets = createSecretBox(fixture.masterKey);
    const records = createJobRecordStore({ database });
    const persistence = createDatabaseJobPersistence({
      jobs: new Map(), recordStore: records, secrets,
    });
    t.after(() => persistence.close());

    await t.test("权限、JSON/布尔/时间归一、访客过期统一时钟", async () => {
      let clock = Date.parse(timestamp);
      const store = createAccessStore({ database, now: () => clock });
      const access = createAccessService({ store, secrets, now: () => clock, env: {} });
      try {
        await access.initialize();
        const key = await access.createKey({ name: "fixture-key", modules: ["authorization"] });
        const row = await store.key(key.id);
        assert.equal(row.enabled, true);
        assert.equal(row.revoked, false);
        assert.deepEqual(row.modules, ["authorization"]);
        assert.equal((await store.listKeys()).find((item) => item.id === key.id).created_at, timestamp);
        assert.equal(typeof row.expires_at, "string");
        const session = await access.createKeySession(key.secret);
        assert.equal((await access.checkScope(session.principal.scope, "authorization")).id, key.id);
        await assert.rejects(access.checkScope(session.principal.scope, "sms"), { status: 403 });
        const guest = await access.createGuestSession();
        await assert.rejects(access.checkScope(guest.principal.scope, "authorization"), { status: 403 });
        await access.saveSettings({ policies: { authorization: "public" } });
        assert.equal((await store.settings()).data.policies.authorization, "public");
        assert.equal((await access.checkScope(guest.principal.scope, "authorization")).kind, "guest");
        clock += 24 * 60 * 60 * 1000 + 1;
        await assert.rejects(access.checkScope(guest.principal.scope, "authorization"), { status: 401 });
        assert.equal(await store.guestSession(guest.principal.id), null);
      } finally { await access.close(); }
    });

    await t.test("工作区与凭据隔离、纯读无副作用、唯一冲突不污染健康", async () => {
      const first = job("first", "key:first", "same@example.test");
      const second = job("second", "key:second", "same@example.test");
      await persistence.insert(first, { password: "fixture-password-first" });
      await persistence.insert(second, { password: "fixture-password-second" });
      assert.equal((await persistence.get(first.id, first.scope)).password, "fixture-password-first");
      assert.equal((await persistence.get(second.id, second.scope)).password, "fixture-password-second");
      assert.equal(await persistence.get(first.id, second.scope), null);
      assert.equal((await persistence.find(first.email, first.scope)).id, first.id);
      let reads = 0;
      const pureReader = createDatabaseJobPersistence({
        jobs: new Map(), recordStore: records, secrets,
        repository: { readJson: async () => { reads += 1; throw new Error("read must not recover"); } },
      });
      await pureReader.get(first.id, first.scope);
      assert.equal(reads, 0);
      await pureReader.close();
      const competing = await Promise.allSettled(Array.from({ length: 5 }, (_, i) =>
        persistence.insert(job(`unique-${i}`, "key:unique", "unique@example.test"))));
      assert.equal(competing.filter((result) => result.status === "fulfilled").length, 1);
      assert.equal(competing.filter((result) =>
        result.status === "rejected" && result.reason.code === "ERR_DATABASE_UNIQUE").length, 4);
      assert.equal(database.healthy, true);
      assert.equal(database.started, true);
    });

    await t.test("凭据清空不从任务快照复活，部分更新严格读取最新凭据", async () => {
      const value = {
        ...job("credential-snapshot", "key:credential-snapshot", "credential-snapshot@example.test"),
        password: "snapshot-password",
        totpSecret: "SNAPSHOT-TOTP",
        proxyUrl: "http://snapshot.proxy.example",
        mailApiUrl: "https://snapshot.mail.example/api",
        mailRequestBody: "snapshot-body",
        hasPasswordCredential: true,
        hasTotpCredential: true,
        pendingNewPassword: "pending-password",
        totpSetupSecret: "setup-secret",
      };
      const originalCredentials = {
        password: value.password,
        totpSecret: value.totpSecret,
        proxyUrl: value.proxyUrl,
        mailApiUrl: value.mailApiUrl,
        mailRequestBody: value.mailRequestBody,
      };
      await persistence.insert(value, originalCredentials);

      const raw = await database.query(
        "SELECT payload FROM app_jobs WHERE id=$1 AND scope=$2",
        [value.id, value.scope],
      );
      const snapshot = secrets.open(
        JSON.parse(raw.rows[0].payload),
        `job:${value.scope}:${value.id}`,
      );
      for (const field of [
        "password", "totpSecret", "proxyUrl", "mailApiUrl", "mailRequestBody",
      ]) {
        assert.equal(snapshot[field], undefined, `任务快照不应持久化 ${field}`);
      }
      assert.equal(snapshot.pendingNewPassword, value.pendingNewPassword);
      assert.equal(snapshot.totpSetupSecret, value.totpSetupSecret);
      // 模拟已有快照尚未更新、凭据表先提交的崩溃窗口。
      await records.saveMetadata({
        ...value,
        payload: JSON.stringify(secrets.seal(
          { ...snapshot, ...originalCredentials },
          `job:${value.scope}:${value.id}`,
        )),
        view: {},
        selection: {},
      });

      const partial = createDatabaseJobPersistence({
        jobs: new Map(), recordStore: records, secrets,
      });
      await partial.saveCredentials(value.email, {
        password: "",
        totpSecret: "LATEST-TOTP",
        proxyUrl: null,
        mailApiUrl: "https://latest.mail.example/api",
        mailRequestBody: "latest-body",
      }, value.scope);
      const partiallyLoaded = await partial.get(value.id, value.scope);
      assert.equal(partiallyLoaded.password, "");
      assert.equal(partiallyLoaded.totpSecret, "LATEST-TOTP");
      assert.equal(partiallyLoaded.proxyUrl, null);
      assert.equal(partiallyLoaded.mailApiUrl, "https://latest.mail.example/api");
      assert.equal(partiallyLoaded.mailRequestBody, "latest-body");
      assert.equal(partiallyLoaded.hasPasswordCredential, false);
      assert.equal(partiallyLoaded.hasTotpCredential, true);
      await partial.close();

      const cleared = createDatabaseJobPersistence({
        jobs: new Map(), recordStore: records, secrets,
      });
      await cleared.saveCredentials(value.email, {}, value.scope);
      const clearedJob = await cleared.get(value.id, value.scope);
      assert.equal(clearedJob.password, "");
      assert.equal(clearedJob.totpSecret, "");
      assert.equal(clearedJob.proxyUrl, null);
      assert.equal(clearedJob.mailApiUrl, "");
      assert.equal(clearedJob.mailRequestBody, "");
      assert.equal(clearedJob.hasPasswordCredential, false);
      assert.equal(clearedJob.hasTotpCredential, false);
      await cleared.close();
    });

    await t.test("任务与凭据同事务、删除后迟到 metadata 不复活", async () => {
      const failing = createDatabaseJobPersistence({
        jobs: new Map(), secrets,
        recordStore: createJobRecordStore({ database: {
          kind: database.kind,
          query: database.query,
          transaction: (operation) => database.transaction((tx) => operation({
            ...tx,
            query: (sql, values) => {
              if (sql.startsWith("INSERT INTO app_credentials")) throw new Error("fixture credential failure");
              return tx.query(sql, values);
            },
          })),
        } }),
      });
      const value = job("rollback", "key:rollback", "rollback@example.test");
      await assert.rejects(failing.insert(value, { password: "fixture-password" }), /credential failure/);
      assert.equal(await records.get(value.id, value.scope), null);
      assert.equal(await records.loadCredentials(value.scope, value.email), null);
      await failing.close();
      const first = job("first", "key:first", "same@example.test");
      assert.equal(await persistence.remove([first.id], first.scope), 1);
      assert.equal(await records.loadCredentials(first.scope, first.email), null);
      await assert.rejects(persistence.saveMetadata(first), { code: "ERR_JOB_NOT_FOUND", status: 404 });
      assert.equal(await records.get(first.id, first.scope), null);
      assert.equal((await records.get("second", "key:second")).id, "second");
    });

    await t.test("分页窗口统计、参数化邮箱筛选与 200 条选择游标", async () => {
      for (let i = 0; i < 245; i += 1) {
        await persistence.insert(job(`bulk-${String(i).padStart(3, "0")}`,
          "key:bulk", `bulk-${i}@example.test`));
      }
      const page = await persistence.query("key:bulk", 999);
      assert.equal(page.pagination.page, 13);
      assert.equal(page.pagination.total, 245);
      assert.equal(page.jobs.length, 5);
      assert.equal(page.stats.completed, 245);
      const filtered = await persistence.query("key:bulk", 1, ["bulk-0@example.test", "bulk-7@example.test"]);
      assert.equal(filtered.pagination.total, 2);
      assert.equal(filtered.filter.matched, 2);
      assert.equal((await persistence.query("key:second")).pagination.total, 1);
      const first = await persistence.selection("key:bulk");
      assert.equal(first.selection.length, 200);
      assert.ok(first.nextCursor);
      const second = await persistence.selection("key:bulk", first.nextCursor);
      assert.equal(second.selection.length, 45);
      assert.equal(second.nextCursor, null);
      assert.equal(new Set([...first.selection, ...second.selection].map((item) => item.id)).size, 245);
      assert.equal(await persistence.remove(second.selection.map((item) => item.id), "key:bulk"), 45);
      assert.equal((await persistence.query("key:bulk")).pagination.total, 200);
    });

    await t.test("queued 重启恢复，非终态中断收尾，历史不全量水合", async () => {
      await persistence.insert({ ...job("queued", "key:recovery", "queued@example.test"), status: "queued" });
      await persistence.insert({ ...job("running", "key:recovery", "running@example.test"), status: "running" });
      const jobs = new Map();
      const restored = createDatabaseJobPersistence({ jobs, recordStore: records, secrets });
      assert.equal(await restored.restore(), 2);
      assert.equal(jobs.size, 1);
      assert.equal(jobs.get("queued").status, "queued");
      assert.equal((await restored.get("running", "key:recovery")).status, "failed");
      await restored.close();
    });

    await t.test("只恢复已登记 run 的发布结果，不扫描未知版本", async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-pending-output-"));
      try {
        const pending = {
          ...job("pending", "key:pending", "pending@example.test"),
          status: "finalizing", runMode: "full", runId: crypto.randomUUID(),
          outputPath: path.join(directory, "sub2api-import-oauth.json"),
        };
        pending.runOutputPath = createRunOutputPath(pending.outputPath, pending.runId);
        await persistence.insert(pending);
        await fs.writeFile(pending.runOutputPath, JSON.stringify({
          type: "sub2api-data", accounts: [{ credentials: {
            email: pending.email, access_token: "fixture-access",
            refresh_token: "fixture-refresh", id_token: "fixture-id",
          } }],
        }));
        const published = await publishRunOutput({
          tempPath: pending.runOutputPath, outputPath: pending.outputPath,
          runId: pending.runId, expectedEmail: pending.email, isCurrent: () => true,
        });
        const unregistered = {
          ...job("unregistered", "key:unregistered", pending.email),
          status: "finalizing", runMode: "full", runId: crypto.randomUUID(),
          outputPath: path.join(directory, "unregistered.json"),
        };
        unregistered.runOutputPath = createRunOutputPath(unregistered.outputPath, unregistered.runId);
        await persistence.insert(unregistered);
        await fs.copyFile(published.outputPath, unregistered.runOutputPath);
        await publishRunOutput({
          tempPath: unregistered.runOutputPath, outputPath: unregistered.outputPath,
          runId: crypto.randomUUID(), expectedEmail: unregistered.email, isCurrent: () => true,
        });
        const recovering = createDatabaseJobPersistence({ jobs: new Map(), recordStore: records, secrets });
        await recovering.restore();
        const recovered = await recovering.get(pending.id, pending.scope);
        assert.equal(recovered.status, "completed");
        assert.equal(recovered.resultSaved, true);
        assert.equal(recovered.outputPath, published.outputPath);
        assert.equal(recovered.runId, null);
        assert.equal(recovered.runMode, null);
        const rejected = await recovering.get(unregistered.id, unregistered.scope);
        assert.equal(rejected.status, "failed");
        assert.equal(rejected.resultSaved, false);
        assert.equal(rejected.outputPath, unregistered.outputPath);
        await recovering.close();
      } finally {
        const relative = path.relative(os.tmpdir(), directory);
        assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  });

  test(`${driver} 实例锁拒绝第二实例，关闭后释放`, { timeout: 15_000 }, async (t) => {
    const fixture = await createDatabaseFixture(t, { driver, startDatabase: false });
    await fixture.releaseSetup();
    await fixture.database.start();
    const contender = createDatabase(readDatabaseConfig({}, fixture.env));
    try {
      await assert.rejects(contender.start(), { code: "ERR_DATABASE_INSTANCE_LOCK" });
    } finally { await contender.close(); }
    await fixture.database.close();
    const successor = createDatabase(readDatabaseConfig({}, fixture.env));
    try { await successor.start(); assert.equal(successor.healthy, true); }
    finally { await successor.close(); }
  });
}

test("SQLite 锁等待不阻塞主线程，事务期间其他请求不穿插", { timeout: 10_000 }, async (t) => {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite", startDatabase: false });
  await fixture.releaseSetup();
  await fixture.database.start({ acquireLock: false });
  const contender = createDatabase({ driver: "sqlite", filename: fixture.filename, busyTimeoutMs: 150 });
  await contender.start({ acquireLock: false });
  let enter;
  let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const holding = fixture.database.transaction(async ({ query }) => {
    await query("INSERT INTO app_settings(id,data) VALUES ($1,$2)", [1, "{}"]);
    enter();
    await gate;
  });
  try {
    await entered;
    let queried = false;
    const queuedQuery = fixture.database.query("SELECT id FROM app_settings")
      .then((result) => { queried = true; return result; });
    let timerRan = false;
    const timer = setTimeout(() => { timerRan = true; }, 20);
    await assert.rejects(contender.query("INSERT INTO app_settings(id,data) VALUES ($1,$2)", [1, "{}"]),
      { code: "ERR_DATABASE_BUSY", status: 503 });
    clearTimeout(timer);
    assert.equal(timerRan, true);
    assert.equal(queried, false);
    assert.equal(contender.healthy, true);
    release();
    await holding;
    assert.equal((await queuedQuery).rows[0].id, 1);
  } finally {
    release();
    await holding;
    await contender.close();
  }
});

function job(id, scope, email) {
  return { id, scope, email, status: "completed", createdAt: timestamp, updatedAt: timestamp,
    operationId: `operation-${id}`, loginCheckpointAvailable: false, resultSaved: false };
}
