import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDatabaseFixture } from "./helpers/database-fixture.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createJobRepository } from "../src/console/infrastructure/job-repository.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
const databaseSkip = connectionString
  ? false
  : "SUB_CONVERT_TEST_DATABASE_URL is not set";

test("restore 只加载数据库登记的 queued/非终态任务，不扫描未知目录", {
  timeout: 30_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createDatabaseFixture(t, { connectionString });
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-persistence-"));
  t.after(() => fs.rm(outputRoot, { recursive: true, force: true }));
  const persistence = createPersistence(fixture, outputRoot);
  const jobs = persistence.jobs;

  await persistence.store({
    id: "queued-job",
    scope: "scope:queue",
    email: "queued@example.test",
    status: "queued",
    queuedAt: "2026-12-06T00:00:00.000Z",
  });
  await persistence.store({
    id: "checkpoint-job",
    scope: "scope:queue",
    email: "checkpoint@example.test",
    status: "email_otp",
    loginCheckpointAvailable: true,
    loginCheckpointPath: path.join(outputRoot, "checkpoint-job", "login-checkpoint.json"),
  });
  await persistence.store({
    id: "completed-job",
    scope: "scope:queue",
    email: "completed@example.test",
    status: "completed",
    resultSaved: true,
  });
  await fs.mkdir(path.join(outputRoot, "unknown-directory"), { recursive: true });
  await fs.writeFile(
    path.join(outputRoot, "unknown-directory", "job-meta.json"),
    JSON.stringify({ email: "unknown@example.test", status: "queued" }),
  );

  assert.equal(await persistence.persistence.restore(), 2);
  assert.equal(jobs.has("queued-job"), true);
  assert.equal(jobs.has("checkpoint-job"), false);
  assert.equal(jobs.has("completed-job"), false);
  assert.equal(jobs.has("unknown-directory"), false);

  const checkpoint = await persistence.persistence.get("checkpoint-job", "scope:queue");
  assert.equal(checkpoint.status, "resume_available");
  assert.equal(checkpoint.loginCheckpointAvailable, true);

  const page = await persistence.persistence.query("scope:queue", 1);
  assert.deepEqual(
    page.jobs.map((job) => job.id).sort(),
    ["checkpoint-job", "completed-job", "queued-job"],
  );
});

test("restore 严格匹配 scope/operation，恢复密码和 TOTP 到加密凭据并清理结果文件", {
  timeout: 30_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createDatabaseFixture(t, { connectionString });
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-persistence-"));
  t.after(() => fs.rm(outputRoot, { recursive: true, force: true }));
  const persistence = createPersistence(fixture, outputRoot);
  const jobDirectory = await persistence.repository.ensureJobDirectory("recover-job");
  const passwordResultPath = path.join(jobDirectory, "password-add-result.json");
  const totpResultPath = path.join(jobDirectory, "totp-setup-result.json");
  await fs.writeFile(passwordResultPath, JSON.stringify({
    version: 1,
    email: "recover@example.test",
    scope: "scope:recover",
    operation_id: "operation-recover",
    password: "RecoveredPassword_123!",
    added_at: "2026-12-06T00:00:00.000Z",
  }));
  await fs.writeFile(totpResultPath, JSON.stringify({
    version: 1,
    email: "recover@example.test",
    scope: "scope:recover",
    operation_id: "operation-recover",
    activation_succeeded: true,
    secret: "NB2W45DFOIZAQWER",
  }));
  await persistence.store({
    id: "recover-job",
    scope: "scope:recover",
    email: "recover@example.test",
    status: "password_add_starting",
    operationId: "operation-recover",
    pendingNewPassword: "RecoveredPassword_123!",
    passwordAddResultPath: passwordResultPath,
    totpResultPath,
  });

  await persistence.persistence.restore();
  const job = await persistence.persistence.get("recover-job", "scope:recover");
  const credentials = await persistence.persistence.loadCredentials("recover@example.test", "scope:recover");

  assert.equal(job.status, "resume_available");
  assert.equal(job.accountSetupResult.operationId, "operation-recover");
  assert.equal(job.accountSetupResult.password, "RecoveredPassword_123!");
  assert.equal(job.accountSetupResult.totpSecret, "NB2W45DFOIZAQWER");
  assert.equal(credentials.password, "RecoveredPassword_123!");
  assert.equal(credentials.totpSecret, "NB2W45DFOIZAQWER");
  await assert.rejects(fs.access(passwordResultPath), { code: "ENOENT" });
  await assert.rejects(fs.access(totpResultPath), { code: "ENOENT" });
});

test("metadata 写入串行化，close 等待最后一次数据库写入", {
  timeout: 30_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createDatabaseFixture(t, { connectionString });
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-persistence-"));
  t.after(() => fs.rm(outputRoot, { recursive: true, force: true }));
  const secrets = createSecretBox(fixture.masterKey);
  const repository = createJobRepository({ outputRoot });
  const jobs = new Map();
  const writes = [];
  let release;
  let firstWriteStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { firstWriteStarted = resolve; });
  const database = {
    async query(text, values = []) {
      if (String(text).includes("UPDATE app_jobs")) {
        writes.push(secrets.open(
          JSON.parse(values[6]),
          `job:${values[1]}:${values[0]}`,
        ).prompt);
        firstWriteStarted();
        await gate;
      }
      return fixture.database.query(text, values);
    },
    transaction: fixture.database.transaction.bind(fixture.database),
  };
  const persistence = createDatabaseJobPersistence({
    jobs,
    repository,
    recordStore: createJobRecordStore({ database }),
    secrets,
  });
  const job = {
    id: "write-job",
    scope: "scope:write",
    email: "write@example.test",
    status: "queued",
    prompt: "first",
    createdAt: "2026-12-06T00:00:00.000Z",
  };
  await persistence.insert(job);

  const first = persistence.saveMetadata(job);
  await started;
  job.prompt = "second";
  const second = persistence.saveMetadata(job);
  const closing = persistence.close();
  release();
  await Promise.all([first, second, closing]);

  assert.deepEqual(writes, ["first", "second"]);
  const saved = await persistence.get("write-job", "scope:write");
  assert.equal(saved.prompt, "second");
});

function createPersistence(fixture, outputRoot) {
  const jobs = new Map();
  const secrets = createSecretBox(fixture.masterKey);
  const repository = createJobRepository({ outputRoot });
  const persistence = createDatabaseJobPersistence({
    jobs,
    repository,
    recordStore: createJobRecordStore({ database: fixture.database }),
    secrets,
  });
  return {
    jobs,
    repository,
    persistence,
    async store(job) {
      await persistence.insert(job);
    },
  };
}
