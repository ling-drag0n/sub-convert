import assert from "node:assert/strict";
import test from "node:test";

import { normalizeAuthorizationProfile } from "../shared/authorization-profile.mjs";
import { createJobFactory } from "../src/console/application/job-factory.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

function createMemoryRecords(secrets) {
  const rows = [];
  const credentials = new Map();
  const key = (scope, email) => `${scope}:${email}`;
  return {
    rows,
    async insert(row) {
      rows.push({ ...row });
      if (row.credentials?.sealed) credentials.set(key(row.scope, row.email), row.credentials.sealed);
    },
    async findCandidates(scope, email) {
      return rows.filter((row) => row.scope === scope && row.email === email);
    },
    async find(scope, email) {
      return rows.find((row) => row.scope === scope && row.email === email) || null;
    },
    async get(id, scope) {
      return rows.find((row) => row.id === id && (scope === "*" || row.scope === scope)) || null;
    },
    async loadCredentials(scope, email) { return credentials.get(key(scope, email)) || null; },
    async saveCredentials(scope, email, sealed) { credentials.set(key(scope, email), sealed); },
    async deleteCredentials(scope, email) { credentials.delete(key(scope, email)); },
    async saveMetadata() { return { rowCount: 1 }; },
    async restore() { return []; },
    async snapshots() { return []; },
    async remove() { return 0; },
    async query() { return { rows: [], pagination: {}, stats: {}, promotionOptions: {} }; },
    async selection() { return { rows: [], nextCursor: null }; },
    scanIds() { return []; },
    secrets,
  };
}

function job(id, authorizationProfile) {
  return {
    id,
    scope: "key:fixture",
    email: "same@example.test",
    authorizationProfile,
    authorizationMode: "oauth",
    status: "queued",
    createdAt: "2026-12-24T00:00:00.000Z",
    resultSaved: false,
  };
}

test("授权 profile 归一化默认 Codex 并拒绝未知值", () => {
  assert.equal(normalizeAuthorizationProfile(), "codex");
  assert.equal(normalizeAuthorizationProfile(" SIWC "), "siwc");
  assert.throws(() => normalizeAuthorizationProfile("other"), {
    code: "invalid_authorization_profile",
  });
});

test("任务工厂默认 Codex 并接受显式 SIWC profile", async () => {
  const persisted = [];
  let nextId = 0;
  const factory = createJobFactory({
    jobs: new Map(), outputRoot: "tmp/profile-isolation", jobRepository: {
      ensureJobDirectory: async () => {}, removeJobDirectory: async () => {},
    },
    fileNames: {
      loginCheckpoint: "login-checkpoint.json", totpSetupResult: "totp.json",
      passwordAddResult: "password.json",
    },
    normalizeLoginCredentials: () => ({
      loginMode: "manual", mailApiUrl: "", mailRequestBody: "", password: "", totpSecret: "",
    }),
    persistNewJob: async (job) => persisted.push(job),
    newSmsState: () => ({}), beginAuthorizationAutomationAttempt: () => {},
    scheduleQueuedJobs: () => {}, createId: () => `factory-${nextId++}`,
  });
  const principal = { scope: "key:fixture", kind: "key" };
  const codex = await factory.create("codex@example.test", {}, null, principal);
  const siwc = await factory.create("siwc@example.test", {}, null, principal, undefined, {
    authorizationProfile: "siwc",
  });
  assert.equal(codex.authorizationProfile, "codex");
  assert.equal(siwc.authorizationProfile, "siwc");
  assert.deepEqual(persisted.map((item) => item.authorizationProfile), ["codex", "siwc"]);
});

test("任务快照和查询按 authorizationProfile 隔离", async () => {
  const secrets = createSecretBox(Buffer.alloc(32, 0x44));
  const records = createMemoryRecords(secrets);
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: records, secrets,
  });
  await persistence.insert(job("codex", "codex"));
  await persistence.insert(job("siwc", "siwc"));
  assert.equal(records.rows[0].view.authorizationProfile, "codex");
  assert.equal(records.rows[1].selection.authorizationProfile, "siwc");
  assert.equal((await persistence.find("same@example.test", "key:fixture", "codex")).id, "codex");
  assert.equal((await persistence.find("same@example.test", "key:fixture", "siwc")).id, "siwc");
  await persistence.close();
});

test("账号登录资料维持共享旧 AAD，授权任务独立且旧快照缺省为 Codex", async () => {
  const secrets = createSecretBox(Buffer.alloc(32, 0x45));
  const records = createMemoryRecords(secrets);
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: records, secrets,
  });
  await persistence.saveCredentials("same@example.test", { password: "codex-password" }, "key:fixture", "codex");
  assert.equal((await persistence.loadCredentials("same@example.test", "key:fixture", "siwc")).password, "codex-password");
  await persistence.insert(job("siwc", "siwc"), { password: "same-account-password" });
  assert.equal((await persistence.loadCredentials("same@example.test", "key:fixture", "codex")).password, "same-account-password");
  assert.equal((await persistence.get("siwc", "key:fixture")).authorizationProfile, "siwc");
  const legacy = job("legacy", undefined);
  const sealed = secrets.seal({ ...legacy }, "job:key:fixture:legacy");
  records.rows.push({
    id: legacy.id, scope: legacy.scope, email: legacy.email, status: legacy.status,
    payload: JSON.stringify(sealed), view: {}, selection: {},
  });
  const restored = persistence.hydrate(records.rows.at(-1));
  assert.equal(restored.authorizationProfile, "codex");
  await persistence.close();
});

test("SIWC 重启后保留取件地址，显式新地址优先于共享资料", async () => {
  const secrets = createSecretBox(Buffer.alloc(32, 0x47));
  const records = createMemoryRecords(secrets);
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: records, secrets,
  });
  const base = {
    ...job("siwc-mail", "siwc"),
    mailIntegration: { source: "personal", config: { method: "GET", url: null, headers: {} } },
    mailApiUrl: "https://mail.fixture.test/inbox",
    mailRequestBody: "",
    proxyUrl: "http://proxy.fixture.test:8080",
  };
  await persistence.insert(base, {
    mailApiUrl: base.mailApiUrl,
    mailRequestBody: base.mailRequestBody,
    proxyUrl: base.proxyUrl,
  });
  const restored = await persistence.get(base.id, base.scope);
  assert.equal(restored.mailApiUrl, base.mailApiUrl);
  assert.equal(restored.proxyUrl, base.proxyUrl);

  Object.assign(base, {
    password: "updated-password",
    mailApiUrl: "https://mail.new.fixture.test/inbox",
  });
  const updatedSnapshot = persistence.serialize(base);
  assert.equal(updatedSnapshot.mailApiUrl, "https://mail.new.fixture.test/inbox");
  assert.equal(updatedSnapshot.proxyUrl, base.proxyUrl);
  await persistence.close();
});

test("真实 SQLite 同邮箱双 profile 可重启恢复，删除一个任务保留另一个的登录资料", async (t) => {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite" });
  const secrets = createSecretBox(fixture.masterKey);
  const records = createJobRecordStore({ database: fixture.database });
  const persistence = createDatabaseJobPersistence({ jobs: new Map(), recordStore: records, secrets });
  await persistence.insert(job("db-codex", "codex"), { password: "account-password" });
  await persistence.insert(job("db-siwc", "siwc"), { password: "account-password" });
  const restarted = createDatabaseJobPersistence({ jobs: new Map(), recordStore: records, secrets });
  assert.equal((await restarted.find("same@example.test", "key:fixture", "codex")).id, "db-codex");
  assert.equal((await restarted.find("same@example.test", "key:fixture", "siwc")).id, "db-siwc");
  await restarted.remove(["db-siwc"], "key:fixture");
  assert.equal((await restarted.loadCredentials("same@example.test", "key:fixture")).password, "account-password");
  await restarted.remove(["db-codex"], "key:fixture");
  assert.equal((await restarted.loadCredentials("same@example.test", "key:fixture")).password, "");
  await restarted.close();
  await persistence.close();
});

test("损坏的持久化 profile 不回退 Codex", async () => {
  const secrets = createSecretBox(Buffer.alloc(32, 0x46));
  const records = createMemoryRecords(secrets);
  const persistence = createDatabaseJobPersistence({ jobs: new Map(), recordStore: records, secrets });
  const malformed = job("invalid-profile", "unknown");
  records.rows.push({
    id: malformed.id, scope: malformed.scope, email: malformed.email, status: malformed.status,
    payload: JSON.stringify(secrets.seal(malformed, "job:key:fixture:invalid-profile")),
    view: { authorizationProfile: "unknown" }, selection: {},
  });
  assert.throws(() => persistence.hydrate(records.rows[0]), { code: "ERR_JOB_SNAPSHOT" });
  await assert.rejects(persistence.find("same@example.test", "key:fixture", "codex"), {
    code: "ERR_JOB_SNAPSHOT",
  });
  await persistence.close();
});
