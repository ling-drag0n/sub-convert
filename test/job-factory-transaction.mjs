import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobFactory } from "../src/console/application/job-factory.mjs";

const email = "factory@example.test";
const principal = {
  kind: "key",
  id: "key-1",
  scope: "key:key-1",
  maxConcurrency: 2,
  modules: ["authorization"],
};
const newCredentials = {
  password: "new-password",
  totpSecret: "NEW-TOTP",
  proxyUrl: "http://new-proxy.test:8080",
  mailApiUrl: "http://mail.fixture.test/api/messages",
  mailRequestBody: '{"mailbox":"factory"}',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function fixture(t, {
  ensureJobDirectory = null,
  persistNewJob = null,
  scheduleQueuedJobs = null,
  removeJobDirectory = null,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-job-factory-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const jobs = new Map();
  const credentials = new Map();
  const savedCredentials = [];
  const removedDirectories = [];
  const repository = {
    async ensureJobDirectory(id) {
      await fs.mkdir(path.join(root, id), { recursive: true });
      if (ensureJobDirectory) await ensureJobDirectory(id, root);
    },
    async removeJobDirectory(id) {
      removedDirectories.push(id);
      if (removeJobDirectory) return removeJobDirectory(id, root);
      await fs.rm(path.join(root, id), { recursive: true, force: true });
    },
  };
  let closing = false;
  let scheduleCount = 0;
  let createdJob = null;
  let persistCount = 0;

  const persist = persistNewJob || (async (job, value) => {
    createdJob = job;
    credentials.set(`${job.scope}:${job.email}`, { ...value });
    savedCredentials.push({ ...value });
    return job;
  });

  const factory = createJobFactory({
    jobs,
    outputRoot: root,
    jobRepository: repository,
    fileNames: {
      loginCheckpoint: "login-checkpoint.json",
      totpSetupResult: "totp-setup-result.json",
      passwordAddResult: "password-add-result.json",
    },
    normalizeLoginCredentials: (value) => ({
      loginMode: "password",
      mailApiUrl: value.mailApiUrl || "",
      mailRequestBody: value.mailRequestBody || "",
      password: value.password || "",
      totpSecret: value.totpSecret || "",
    }),
    persistNewJob: async (job, value) => {
      persistCount += 1;
      createdJob ||= job;
      return persist(job, value);
    },
    newSmsState: () => ({}),
    beginAuthorizationAutomationAttempt: () => {},
    scheduleQueuedJobs: scheduleQueuedJobs || (() => { scheduleCount += 1; }),
    isClosing: () => closing,
    createId: () => "factory-job-id",
    now: () => "2026-12-05T00:00:00.000Z",
  });

  return {
    root,
    jobs,
    credentials,
    savedCredentials,
    removedDirectories,
    repository,
    factory,
    principal,
    setClosing(value) { closing = value; },
    get scheduleCount() { return scheduleCount; },
    get persistCount() { return persistCount; },
    get createdJob() { return createdJob; },
  };
}

test("持久化失败不会把半成品任务或凭据留在工作区", { timeout: 5_000 }, async (t) => {
  const fixtureState = await fixture(t, {
    persistNewJob: async () => {
      throw new Error("database transaction failed");
    },
  });

  await assert.rejects(
    fixtureState.factory.create(email, newCredentials, newCredentials.proxyUrl, fixtureState.principal),
    /database transaction failed/,
  );
  assert.equal(fixtureState.createdJob.deleted, true);
  assert.deepEqual(fixtureState.credentials, new Map());
  assert.deepEqual(fixtureState.removedDirectories, ["factory-job-id"]);
  assert.equal(fixtureState.jobs.size, 0);
  assert.equal(fixtureState.scheduleCount, 0);
});

test("目录准备失败不会调用持久化，也会执行目录补偿清理", { timeout: 5_000 }, async (t) => {
  const fixtureState = await fixture(t, {
    ensureJobDirectory: async () => {
      throw new Error("mkdir failed");
    },
  });

  await assert.rejects(
    fixtureState.factory.create(email, newCredentials, newCredentials.proxyUrl, fixtureState.principal),
    /mkdir failed/,
  );
  assert.equal(fixtureState.persistCount, 0);
  assert.deepEqual(fixtureState.credentials, new Map());
  assert.deepEqual(fixtureState.removedDirectories, ["factory-job-id"]);
  assert.equal(fixtureState.jobs.size, 0);
});

test("持久化成功后才加入内存任务并只调度一次", { timeout: 5_000 }, async (t) => {
  const gate = deferred();
  const enteredPersist = deferred();
  let persistedJob;
  const fixtureState = await fixture(t, {
    persistNewJob: async (job, value) => {
      persistedJob = { job, value };
      enteredPersist.resolve();
      await gate.promise;
      fixtureState.credentials.set(`${job.scope}:${job.email}`, { ...value });
    },
  });
  const creating = fixtureState.factory.create(
    email,
    newCredentials,
    newCredentials.proxyUrl,
    fixtureState.principal,
  );

  await enteredPersist.promise;
  assert.equal(persistedJob.job.pendingCreation, true);
  assert.equal(fixtureState.jobs.size, 0);
  assert.equal(fixtureState.scheduleCount, 0);

  gate.resolve();
  const job = await creating;
  assert.equal(job.pendingCreation, false);
  assert.equal(fixtureState.jobs.get(job.id), job);
  assert.equal(fixtureState.scheduleCount, 1);
  assert.deepEqual(fixtureState.credentials.get(`${principal.scope}:${email}`), newCredentials);
});

test("调度同步抛错不会回滚已提交任务和凭据", { timeout: 5_000 }, async (t) => {
  const fixtureState = await fixture(t, {
    scheduleQueuedJobs: () => {
      throw new Error("schedule failed");
    },
  });

  await assert.rejects(
    fixtureState.factory.create(email, newCredentials, newCredentials.proxyUrl, fixtureState.principal),
    /schedule failed/,
  );
  assert.equal(fixtureState.jobs.size, 1);
  assert.equal(fixtureState.createdJob.pendingCreation, false);
  assert.equal(fixtureState.createdJob.deleted, undefined);
  assert.deepEqual(fixtureState.credentials.get(`${principal.scope}:${email}`), newCredentials);
  assert.deepEqual(fixtureState.removedDirectories, []);
});

test("关闭发生在目录准备前会直接拒绝且不创建目录", { timeout: 5_000 }, async (t) => {
  const fixtureState = await fixture(t);
  fixtureState.setClosing(true);

  await assert.rejects(
    fixtureState.factory.create(email, newCredentials, newCredentials.proxyUrl, fixtureState.principal),
    (error) => error.status === 503,
  );
  assert.equal(fixtureState.persistCount, 0);
  assert.deepEqual(fixtureState.removedDirectories, []);
  assert.equal(fixtureState.jobs.size, 0);
});
