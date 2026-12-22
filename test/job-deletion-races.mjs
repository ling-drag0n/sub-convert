import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDatabaseFixture } from "./helpers/database-fixture.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createJobRepository } from "../src/console/infrastructure/job-repository.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
const databaseSkip = connectionString
  ? false
  : "SUB_CONVERT_TEST_DATABASE_URL is not set";

const principal = {
  kind: "key",
  id: "key-deletion-race",
  scope: "key:key-deletion-race",
  modules: ["authorization", "token_refresh", "account_setup", "sms"],
  maxConcurrency: 4,
};

test("删除后拒绝旧历史对象操作，数据库、凭据和目录不复活", {
  timeout: 60_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createServiceFixture(t);
  const { persistence, service, repository, outputRoot, runner } = fixture;
  const job = makeJob("delete-race-job", "delete-race@example.test");
  await repository.ensureJobDirectory(job.id);
  await persistence.insert(job, {
    password: "PersistedPassword_123!",
    proxyUrl: "http://proxy.example.test:8080",
  });

  const old = await service.forPrincipal(principal).get(job.id);
  assert.ok(old);
  assert.equal(old.status, "completed");

  await service.forPrincipal(principal).remove([job.id]);
  await assert.rejects(
    () => service.forPrincipal(principal).operate(old, "relogin"),
    (error) => error.status === 404,
  );

  const row = await fixture.database.query(
    "SELECT id FROM app_jobs WHERE id=$1 AND scope=$2",
    [job.id, principal.scope],
  );
  const credentials = await fixture.database.query(
    "SELECT email FROM app_credentials WHERE scope=$1 AND email=$2",
    [principal.scope, job.email],
  );
  assert.equal(row.rowCount, 0);
  assert.equal(credentials.rowCount, 0);
  await assert.rejects(fs.access(path.join(outputRoot, job.id)), { code: "ENOENT" });
  assert.equal(runner.calls, 0);
});

test("并发前读取的旧对象不会覆盖同邮箱已经重新排队的权威任务", {
  timeout: 60_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createServiceFixture(t);
  const { persistence, service, repository } = fixture;
  const job = makeJob("stale-race-job", "stale-race@example.test");
  await repository.ensureJobDirectory(job.id);
  await persistence.insert(job, { password: "PersistedPassword_123!" });

  const principalService = service.forPrincipal(principal);
  const first = await principalService.get(job.id);
  const second = await principalService.get(job.id);
  assert.notEqual(first, second);

  const updated = await principalService.operate(first, "relogin");
  assert.notEqual(updated, first, "历史快照不能作为权威写入实体");
  await waitFor(async () => {
    const row = await fixture.database.query(
      "SELECT status, payload FROM app_jobs WHERE id=$1 AND scope=$2",
      [job.id, principal.scope],
    );
    return row.rowCount === 1 && row.rows[0].status === "queued";
  });

  const queued = await principalService.get(job.id);
  assert.equal(queued, updated);
  const queuedOperationId = queued.operationId;
  assert.equal(queued.status, "queued");

  await assert.rejects(
    () => principalService.operate(second, "retry"),
    (error) => error.status === 409,
  );

  const persisted = await fixture.database.query(
    "SELECT status, payload FROM app_jobs WHERE id=$1 AND scope=$2",
    [job.id, principal.scope],
  );
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].status, "queued");
  const snapshot = fixture.secrets.open(
    JSON.parse(persisted.rows[0].payload),
    `job:${principal.scope}:${job.id}`,
  );
  assert.equal(snapshot.operationId, queuedOperationId);
  assert.equal(snapshot.status, "queued");
});

test("已删除记录的 saveMetadata 返回 404 且不会重新插入", {
  timeout: 60_000,
  skip: databaseSkip,
}, async (t) => {
  const fixture = await createServiceFixture(t);
  const { persistence } = fixture;
  const job = makeJob("metadata-after-delete", "metadata-delete@example.test");
  await persistence.insert(job, { password: "PersistedPassword_123!" });
  await persistence.remove([job.id], principal.scope);

  await assert.rejects(
    () => persistence.saveMetadata(job),
    (error) => error.status === 404,
  );

  const row = await fixture.database.query(
    "SELECT id FROM app_jobs WHERE id=$1 AND scope=$2",
    [job.id, principal.scope],
  );
  assert.equal(row.rowCount, 0);
});

async function createServiceFixture(t) {
  const databaseFixture = await createDatabaseFixture(null, {
    connectionString,
    poolMax: 8,
  });
  let service;
  let persistence;
  let outputRoot;
  t.after(async () => {
    try {
      await service?.close();
      await persistence?.close();
    } finally {
      await databaseFixture.close();
      if (outputRoot) {
        const relative = path.relative(os.tmpdir(), outputRoot);
        assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
        await fs.rm(outputRoot, { recursive: true, force: true });
      }
    }
  });
  outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-delete-race-"));

  const secrets = createSecretBox(databaseFixture.masterKey);
  const repository = createJobRepository({ outputRoot });
  const jobs = new Map();
  persistence = createDatabaseJobPersistence({
    jobs,
    repository,
    recordStore: createJobRecordStore({ database: databaseFixture.database }),
    secrets,
  });
  const locks = createJobLocks();
  const runner = {
    calls: 0,
    start() {
      runner.calls += 1;
      throw new Error("runner must not start while service is paused");
    },
    terminate() {},
  };
  const mail = {
    baseline: async () => {},
    stop() {},
    poll: async () => {},
    getConfig: () => ({}),
    close: async () => {},
  };
  const sms = {
    stop() {},
    release() {},
    poll: async () => {},
    complete() {},
    acquire: async () => {},
    close: async () => {},
  };
  const access = {
    getSettings: () => ({
      limits: { protocol: 4, network: 4, queue: 100, keyQueue: 100, guestQueue: 100 },
      // 测试服务始终暂停，不发网络请求；满足重新排队所需的代理前置条件。
      integrations: { proxyEnabled: true, proxyUrl: "http://127.0.0.1:1", sms: {} },
    }),
    require() {},
    requireAdmin() {},
    assertFingerprintConfiguration: async () => {},
    checkScope: async () => principal,
  };
  const input = {
    normalizeTotpSecret: (value) => String(value || "").trim(),
    normalizeLoginCredentials: (value = {}) => ({
      password: String(value.password || ""),
      totpSecret: String(value.totpSecret || ""),
      mailApiUrl: value.mailApiUrl || "",
      mailRequestBody: value.mailRequestBody || "",
    }),
  };
  service = createJobService({
    jobs,
    locks,
    config: {
      outputRoot,
      workspaceRoot: outputRoot,
      protocolScript: path.join(outputRoot, "protocol-fixture.mjs"),
      closeGraceMs: 50,
    },
    repository,
    persistence,
    input,
    mail,
    sms,
    runner,
    access,
    fingerprints: {
      select: async () => "chrome146",
    },
    isClosing: () => false,
    onSuccess: async () => {},
    onFailure: async () => {},
  });
  return {
    ...databaseFixture,
    outputRoot,
    secrets,
    repository,
    persistence,
    service,
    runner,
  };
}

function makeJob(id, email) {
  return {
    id,
    scope: principal.scope,
    email,
    status: "completed",
    resultSaved: true,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    prompt: "授权完成",
    operationId: `operation-${id}`,
    runId: null,
    queueRunId: null,
    runMode: null,
    queuedMode: null,
    queuedStartPrompt: null,
    runOutputPath: null,
    runOutputSaved: false,
    runOutputSeedHash: null,
    checkpointPath: null,
    loginCheckpointAvailable: false,
    totpResultPath: null,
    passwordAddResultPath: null,
    child: null,
    currentPhone: null,
    phoneError: null,
    lastError: null,
    parserTail: "",
    securityCheckRequired: false,
    restartRequired: false,
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    proxyRiskRestarting: false,
    proxyAttemptParserTail: "",
    proxySessionAttemptIds: new Set(),
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailPollToken: null,
    mailPollRunning: false,
    smsClient: null,
    smsOrderId: null,
    smsNumber: null,
    smsStatus: "idle",
    smsError: null,
    smsLastSubmittedCode: null,
    password: "",
    hasPasswordCredential: true,
    totpSecret: "",
    hasTotpCredential: false,
    totpKnownEnabled: false,
    loginMode: "password",
    mailApiUrl: "",
    mailRequestBody: "",
    proxyUrl: null,
    fallbackInProgress: false,
    autoRepairPendingAccountIds: [],
    autoRepairPendingBackend: null,
    autoRepairOperation: null,
    authAutomationAttempt: null,
    logs: "",
    attempt: 1,
  };
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待数据库状态更新超时");
}
