import assert from "node:assert/strict";
import test from "node:test";

import { createSecretBox, loadMasterKey } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

test("secret box encrypts values and authenticates AAD", () => {
  const box = createSecretBox(Buffer.alloc(32, 0x41));
  const sealed = box.seal({ password: "PASSWORD", totpSecret: "TOTP" }, "credential:key:a@example.com");
  assert.notEqual(JSON.stringify(sealed).includes("PASSWORD"), true);
  assert.deepEqual(box.open(sealed, "credential:key:a@example.com"), {
    password: "PASSWORD", totpSecret: "TOTP",
  });
  assert.throws(() => box.open(sealed, "credential:key:b@example.com"));
});

test("master key requires an explicit file or injected test key", async () => {
  assert.deepEqual(await loadMasterKey({ key: Buffer.alloc(32, 3) }), Buffer.alloc(32, 3));
  await assert.rejects(() => loadMasterKey({ env: {} }), /SUB_CONVERT_MASTER_KEY_FILE/);
});

test("database persistence inserts scoped encrypted job and credentials", async () => {
  const calls = [];
  const db = {
    async query(text, values) {
      calls.push({ text, values });
      if (String(text).startsWith("SELECT sealed FROM app_credentials")) return { rowCount: 0, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    async transaction(callback) {
      return callback({
        async query(text, values) {
          calls.push({ text, values });
          return { rowCount: 1, rows: [] };
        },
      });
    },
  };
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(),
    recordStore: createJobRecordStore({ database: db }),
    secrets: createSecretBox(Buffer.alloc(32, 7)),
    input: { normalizeTotpSecret: (value) => String(value).trim() },
  });
  const job = {
    id: "job-1", scope: "key:key-1", email: "A@example.com", status: "queued",
    createdAt: "2026-12-06T00:00:00.000Z", prompt: "queued",
    password: "PASSWORD", totpSecret: "TOTP", resultSaved: false,
  };
  await persistence.insert(job, { password: "PASSWORD", totpSecret: "TOTP" });
  assert.equal(calls.filter((call) => String(call.text).includes("INSERT INTO app_jobs")).length, 1);
  assert.equal(calls.filter((call) => String(call.text).includes("app_credentials")).length, 1);
  assert.equal(JSON.stringify(calls).includes("PASSWORD"), false);
  await assert.rejects(() => persistence.loadCredentials("a@example.com"), /scope is required/);
});

test("历史任务发出前按工作区一次核对已发布结果，拒绝删除、替换和跨区快照", async (t) => {
  const fixture = await createDatabaseFixture(t);
  const scope = "key:private";
  const jobs = new Map();
  const selected = ["a", "b"].map((id) => ({
    id, scope, email: `${id}@example.test`, workspaceId: "space", status: "completed",
    resultSaved: true, resultOperationId: `version-${id}`, outputPath: `result-${id}.json`,
  }));
  let reads = 0;
  const database = {
    async query(text, params) {
      if (/^\s*SELECT/i.test(text)) {
        reads += 1;
        assert.deepEqual(params, [scope, "a", "b"]);
      }
      return fixture.database.query(text, params);
    },
    transaction: fixture.database.transaction.bind(fixture.database),
  };
  const persistence = createDatabaseJobPersistence({
    jobs, secrets: createSecretBox(fixture.masterKey), recordStore: createJobRecordStore({ database }),
  });
  for (const job of [...selected].reverse()) await persistence.insert({ ...job });
  assert.equal(await persistence.resultsCurrent(selected), true);
  assert.equal(reads, 1);
  jobs.set("a", { ...selected[0], deleted: true });
  assert.equal(await persistence.resultsCurrent(selected), false);
  jobs.clear();
  for (const change of [{ resultSaved: false }, { resultOperationId: "new" },
    { outputPath: "other.json" }, { workspaceId: "other" }, { email: "other@example.test" }]) {
    await persistence.saveMetadata({ ...selected[0], ...change });
    assert.equal(await persistence.resultsCurrent(selected), false);
  }
  await persistence.saveMetadata({ ...selected[0] });
  assert.equal(await persistence.resultsCurrent(selected), true);
  await persistence.remove(["a"], scope);
  assert.equal(await persistence.resultsCurrent(selected), false);
  await persistence.insert({ ...selected[0], scope: "key:other" });
  assert.equal(await persistence.resultsCurrent(selected), false);
  const previous = reads;
  assert.equal(await persistence.resultsCurrent([selected[0], { ...selected[1], scope: "key:other" }]), false);
  assert.equal(reads, previous);
});

test("database pagination binds filters, limit and offset exactly once", async () => {
  const calls = [];
  const db = {
    async query(text, values) {
      calls.push({ text: String(text), values });
      if (String(text).includes("COUNT(*) AS total")) {
        return { rows: [{ total: 100, active: 0, queued: 0, completed: 0 }], rowCount: 1 };
      }
      if (String(text).includes("ORDER BY updated_at")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
    async transaction() { throw new Error("unused"); },
  };
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(),
    recordStore: createJobRecordStore({ database: db }),
    secrets: createSecretBox(Buffer.alloc(32, 9)),
  });
  await persistence.query("key:key-1", 3, ["A@example.com"]);
  const pageCall = calls.find((call) => call.text.includes("ORDER BY updated_at"));
  assert.deepEqual(pageCall.values, ["key:key-1", "a@example.com", 20, 40]);
  const summaryCall = calls.find((call) => call.text.includes("COUNT(*) AS total"));
  assert.deepEqual(summaryCall.values, ["key:key-1", "a@example.com"]);
  assert.equal(calls.filter((call) => call.text.includes("COUNT(*) AS total")).length, 1);
  assert.equal(calls.filter((call) => call.text.includes("ORDER BY updated_at")).length, 1);
  assert.equal(calls.some((call) => call.text.includes("COUNT(*) OVER")), false);
});

test("database pagination clamps an out-of-range page to the last page", async () => {
  let pageCalls = 0;
  let summaryCalls = 0;
  const db = {
    async query(text, values) {
      const sql = String(text);
      if (sql.includes("COUNT(*) AS total")) {
        summaryCalls += 1;
        assert.deepEqual(values, ["key:key-1"]);
        return { rows: [{ total: 1, active: 0, queued: 0, completed: 1 }], rowCount: 1 };
      }
      if (sql.includes("ORDER BY updated_at")) {
        pageCalls += 1;
        assert.deepEqual(values, ["key:key-1", 20, 0]);
        return {
          rows: [{
            id: "job-1",
            scope: "key:key-1",
            email: "a@example.com",
            status: "completed",
            created_at: "2026-12-06T00:00:00.000Z",
            updated_at: "2026-12-06T00:00:00.000Z",
            view: { resultSaved: true },
          }],
          rowCount: 1,
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    async transaction() { throw new Error("unused"); },
  };
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(),
    recordStore: createJobRecordStore({ database: db }),
    secrets: createSecretBox(Buffer.alloc(32, 9)),
  });
  const result = await persistence.query("key:key-1", 99);
  assert.equal(result.pagination.page, 1);
  assert.equal(result.jobs[0].id, "job-1");
  assert.equal(summaryCalls, 1);
  assert.equal(pageCalls, 1);
});

test("database reads do not recover auxiliary result files or write metadata", async () => {
  const fixture = createPersistenceFixture({
    job: {
      id: "job-read",
      scope: "key:key-1",
      email: "read@example.com",
      status: "running",
      operationId: "op-read",
      totpResultPath: "private/totp-read.json",
    },
    result: {
      version: 1,
      email: "read@example.com",
      scope: "key:key-1",
      operation_id: "op-read",
      activation_succeeded: true,
      secret: "JBSWY3DPEHPK3PXP",
    },
  });

  const first = await fixture.persistence.get("job-read", "key:key-1");
  const second = await fixture.persistence.get("job-read", "key:key-1");

  assert.equal(first.totpSecret, "");
  assert.equal(second.totpSecret, "");
  assert.equal(fixture.metadataWrites, 0);
  assert.deepEqual(fixture.removed, []);
});

test("restore ignores auxiliary results with wrong version, scope, or operation", async () => {
  for (const [name, result] of Object.entries({
    version: {
      version: 2,
      email: "mismatch@example.com",
      scope: "key:key-1",
      operation_id: "op-mismatch",
      activation_succeeded: true,
      secret: "JBSWY3DPEHPK3PXP",
    },
    scope: {
      version: 1,
      email: "mismatch@example.com",
      scope: "key:other",
      operation_id: "op-mismatch",
      activation_succeeded: true,
      secret: "JBSWY3DPEHPK3PXP",
    },
    operation: {
      version: 1,
      email: "mismatch@example.com",
      scope: "key:key-1",
      operation_id: "op-other",
      activation_succeeded: true,
      secret: "JBSWY3DPEHPK3PXP",
    },
  })) {
    const fixture = createPersistenceFixture({
      job: {
        id: `job-mismatch-${name}`,
        scope: "key:key-1",
        email: "mismatch@example.com",
        status: "queued",
        operationId: "op-mismatch",
        totpResultPath: `private/totp-${name}.json`,
      },
      result,
    });

    await fixture.persistence.restore();

    assert.equal(fixture.metadataWrites, 0, `${name} result must not write metadata`);
    assert.deepEqual(fixture.removed, [], `${name} result must remain for inspection`);
    assert.equal(fixture.jobs.size, 1);
  }
});

test("restore rejects a password result unless pendingNewPassword matches exactly", async () => {
  const fixture = createPersistenceFixture({
    job: {
      id: "job-password-mismatch",
      scope: "key:key-1",
      email: "password@example.com",
      status: "queued",
      operationId: "op-password",
      pendingNewPassword: "EXPECTED-password-123",
      passwordAddResultPath: "private/password.json",
    },
    result: {
      version: 1,
      email: "password@example.com",
      scope: "key:key-1",
      operation_id: "op-password",
      password: "WRONG-password-123",
    },
  });

  await fixture.persistence.restore();

  assert.equal(fixture.metadataWrites, 0);
  assert.deepEqual(fixture.removed, []);
  assert.equal(fixture.jobs.size, 1);
});

test("restore persists recovered account setup before clearing its private result", async () => {
  const fixture = createPersistenceFixture({
    job: {
      id: "job-recover",
      scope: "key:key-1",
      email: "recover@example.com",
      status: "running",
      operationId: "op-recover",
      totpResultPath: "private/totp-recover.json",
    },
    result: {
      version: 1,
      email: "recover@example.com",
      scope: "key:key-1",
      operation_id: "op-recover",
      activation_succeeded: true,
      secret: "JBSWY3DPEHPK3PXP",
    },
  });

  await fixture.persistence.restore();

  assert.equal(fixture.metadataWrites, 1);
  assert.deepEqual(fixture.removed, ["private/totp-recover.json"]);
  assert.equal(fixture.savedJob.status, "resume_available");
  assert.equal(fixture.savedJob.accountSetupResult.operationId, "op-recover");
  assert.equal(fixture.savedJob.accountSetupResult.totpSecret, "JBSWY3DPEHPK3PXP");
});

test("queued metadata writes do not reinsert a deleted job", async () => {
  let release;
  let queryStarted;
  let writes = 0;
  const started = new Promise((resolve) => { queryStarted = resolve; });
  const db = {
    async query(text) {
      if (!String(text).includes("UPDATE app_jobs")) return { rowCount: 0, rows: [] };
      writes += 1;
      queryStarted();
      await new Promise((resolve) => { release = resolve; });
      return { rowCount: 1, rows: [] };
    },
    async transaction() { throw new Error("unused"); },
  };
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(),
    recordStore: createJobRecordStore({ database: db }),
    secrets: createSecretBox(Buffer.alloc(32, 11)),
  });
  const job = {
    id: "job-deleted",
    scope: "key:key-1",
    email: "deleted@example.com",
    status: "queued",
    createdAt: "2026-12-06T00:00:00.000Z",
  };

  const first = persistence.saveMetadata(job);
  await started;
  const second = persistence.saveMetadata(job);
  job.deleted = true;
  release();
  await Promise.all([first, second]);
  assert.equal(job.deleted, true);
  assert.equal(writes, 1);
});

function createPersistenceFixture({ job, result }) {
  const secrets = createSecretBox(Buffer.alloc(32, 0x4d));
  const jobs = new Map();
  const removed = [];
  let metadataWrites = 0;
  let savedJob = null;
  const row = {
    id: job.id,
    scope: job.scope,
    email: job.email,
    status: job.status,
    created_at: job.createdAt || "2026-12-06T00:00:00.000Z",
    updated_at: job.createdAt || "2026-12-06T00:00:00.000Z",
    payload: JSON.stringify(secrets.seal(job, `job:${job.scope}:${job.id}`)),
    view: {},
    selection: {},
  };
  const repository = {
    async readJson(filePath) {
      return filePath === job.totpResultPath || filePath === job.passwordAddResultPath
        ? result : null;
    },
    async removeFile(filePath) {
      removed.push(filePath);
    },
  };
  const database = {
    async query(text, values = []) {
      const sql = String(text);
      if (sql.startsWith("SELECT * FROM app_jobs")) return { rowCount: 1, rows: [row] };
      if (sql.startsWith("SELECT sealed FROM app_credentials")) return { rowCount: 0, rows: [] };
      if (sql.startsWith("INSERT INTO app_credentials")) return { rowCount: 1, rows: [] };
      if (sql.startsWith("UPDATE app_jobs")) {
        metadataWrites += 1;
        const sealed = JSON.parse(values[6]);
        savedJob = secrets.open(sealed, `job:${values[1]}:${values[0]}`);
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    async transaction() {
      throw new Error("unused");
    },
  };
  return {
    persistence: createDatabaseJobPersistence({
      jobs, recordStore: createJobRecordStore({ database }), secrets, repository,
    }),
    jobs,
    removed,
    get metadataWrites() { return metadataWrites; },
    get savedJob() { return savedJob; },
  };
}
