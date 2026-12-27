import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRunOutputPath } from "../src/job-output.mjs";
import { publicJob } from "../src/console/domain/job-view.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";
import { SIWC_AUTH_ORIGIN, SIWC_REQUIRED_SCOPES, SIWC_RESOURCE } from "../shared/siwc-contract.mjs";

const SCOPE = "key:siwc-persistence";
const EMAIL = "siwc-persistence@example.test";

test("SIWC 共享登录资料只更新密码/TOTP，自身代理和邮箱从加密任务快照恢复", async (t) => {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite" });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-persistence-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const secrets = createSecretBox(fixture.masterKey);
  const records = createJobRecordStore({ database: fixture.database });
  const persistence = createDatabaseJobPersistence({ jobs: new Map(), recordStore: records, secrets });
  t.after(() => persistence.close());

  const codex = makeJob(directory, { id: "codex-credentials", authorizationProfile: "codex" });
  const siwc = makeJob(directory, {
    id: "siwc-credentials", authorizationProfile: "siwc", siwcSession: makeSession(),
    proxyUrl: "http://siwc-proxy.fixture:8080", mailApiUrl: "https://siwc-mail.fixture/inbox",
    mailRequestBody: "siwc-mail-body",
  });
  await persistence.insert(codex, {
    password: "codex-password", totpSecret: "CODEX-TOTP", proxyUrl: "http://codex-proxy.fixture:8080",
    mailApiUrl: "https://codex-mail.fixture/inbox", mailRequestBody: "codex-mail-body", operationId: "codex-op",
  });
  await persistence.insert(siwc, {
    password: "siwc-password", totpSecret: "SIWC-TOTP", proxyUrl: siwc.proxyUrl,
    mailApiUrl: siwc.mailApiUrl, mailRequestBody: siwc.mailRequestBody, operationId: "siwc-op",
  });

  await persistence.saveCredentials(EMAIL, {
    password: "siwc-password-2", totpSecret: "SIWC-TOTP-2",
    proxyUrl: "http://attacker-proxy.invalid:8080", mailApiUrl: "https://attacker-mail.invalid",
    mailRequestBody: "attacker-body", operationId: "attacker-op",
  }, SCOPE, "siwc");

  const shared = await persistence.loadCredentials(EMAIL, SCOPE, "codex");
  assert.equal(shared.password, "siwc-password-2");
  assert.equal(shared.totpSecret, "SIWC-TOTP-2");
  assert.equal(shared.proxyUrl, "http://codex-proxy.fixture:8080");
  assert.equal(shared.mailApiUrl, "https://codex-mail.fixture/inbox");
  assert.equal(shared.mailRequestBody, "codex-mail-body");
  assert.equal(shared.operationId, "codex-op");

  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: records, secrets,
  });
  t.after(() => restarted.close());
  const restoredSIWC = await restarted.get(siwc.id, SCOPE);
  assert.equal(restoredSIWC.password, "siwc-password-2");
  assert.equal(restoredSIWC.totpSecret, "SIWC-TOTP-2");
  assert.equal(restoredSIWC.proxyUrl, siwc.proxyUrl);
  assert.equal(restoredSIWC.mailApiUrl, siwc.mailApiUrl);
  assert.equal(restoredSIWC.mailRequestBody, siwc.mailRequestBody);
  assert.equal(restoredSIWC.credentialOperationId, undefined);
});

test("已登记的 SIWC callback 候选可恢复为 callback_ready，并在成功落库后删除候选", async (t) => {
  const { fixture, persistence, directory } = await setupPersistence(t);
  const job = makeJob(directory, {
    id: "siwc-callback-recovery", authorizationProfile: "siwc", siwcSession: makeSession(),
    status: "starting", runId: "run-registered", runMode: "full",
  });
  job.runOutputPath = createRunOutputPath(job.outputPath, job.runId);
  await persistence.insert(job, { password: "fixture-password" });
  await persistence.saveMetadata(job);
  await writeCallback(job.runOutputPath, job.siwcSession);

  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => restarted.close());
  assert.equal(await restarted.restore(), 1);
  const restored = await restarted.get(job.id, SCOPE);
  assert.equal(restored.status, "completed");
  assert.equal(restored.siwcStatus, "callback_ready");
  assert.equal(restored.runId, null);
  assert.equal(restored.siwcCallbackResult.callback_url.includes("FIXTURE_CODE"), true);
  await assert.rejects(fs.stat(job.runOutputPath), { code: "ENOENT" });

  const projected = JSON.stringify((await restarted.query(SCOPE)).jobs);
  assert.equal(projected.includes("FIXTURE_CODE"), false);
  assert.equal(projected.includes("auth/callback"), false);
  const ordinary = publicJob(restored);
  assert.equal(JSON.stringify(ordinary).includes("FIXTURE_CODE"), false);
});

test("runOutputPath 与登记 run 不匹配时不读取也不删除外部 callback 文件", async (t) => {
  const { fixture, persistence, directory } = await setupPersistence(t);
  const job = makeJob(directory, {
    id: "siwc-mismatched-run", authorizationProfile: "siwc", siwcSession: makeSession(),
    status: "starting", runId: "run-current", runMode: "full",
  });
  const externalPath = path.join(directory, "external-callback.json");
  job.runOutputPath = externalPath;
  await persistence.insert(job, { password: "fixture-password" });
  await persistence.saveMetadata(job);
  await writeCallback(externalPath, job.siwcSession);

  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => restarted.close());
  assert.equal(await restarted.restore(), 1);
  const restored = await restarted.get(job.id, SCOPE);
  assert.equal(restored.status, "failed");
  assert.equal(restored.siwcStatus, "interaction_required");
  await fs.access(externalPath);
});

test("SIWC 恢复保存失败时保留已登记 callback 候选文件", async (t) => {
  const { fixture, persistence, directory } = await setupPersistence(t);
  const job = makeJob(directory, {
    id: "siwc-save-failure", authorizationProfile: "siwc", siwcSession: makeSession(),
    status: "starting", runId: "run-save-failure", runMode: "full",
  });
  job.runOutputPath = createRunOutputPath(job.outputPath, job.runId);
  await persistence.insert(job, { password: "fixture-password" });
  await persistence.saveMetadata(job);
  await writeCallback(job.runOutputPath, job.siwcSession);

  const records = createJobRecordStore({ database: fixture.database });
  const failingRecords = {
    ...records,
    async saveMetadata() { throw new Error("fixture persistence unavailable"); },
  };
  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: failingRecords, secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => restarted.close());
  await assert.rejects(restarted.restore(), /fixture persistence unavailable/);
  await fs.access(job.runOutputPath);
});

test("没有合法 callback 的 SIWC 任务重启后进入 interaction_required，不自动重跑登录", async (t) => {
  const { fixture, persistence, directory } = await setupPersistence(t);
  const job = makeJob(directory, {
    id: "siwc-no-callback", authorizationProfile: "siwc", siwcSession: makeSession(),
    status: "starting", runId: "run-no-callback", runMode: "full",
  });
  job.runOutputPath = createRunOutputPath(job.outputPath, job.runId);
  await persistence.insert(job, { password: "fixture-password" });
  await persistence.saveMetadata(job);

  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => restarted.close());
  assert.equal(await restarted.restore(), 1);
  const restored = await restarted.get(job.id, SCOPE);
  assert.equal(restored.status, "failed");
  assert.equal(restored.siwcStatus, "interaction_required");
  assert.equal(restored.lastError, "SIWC_INTERACTION_REQUIRED");
  assert.equal(restored.runId, null);
  assert.equal(restored.runMode, null);
  assert.equal(restored.siwcCallbackResult, null);
});

async function setupPersistence(t) {
  const fixture = await createDatabaseFixture(t, { driver: "sqlite" });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-persistence-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const persistence = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => persistence.close());
  return { fixture, persistence, directory };
}

function makeJob(directory, overrides = {}) {
  const now = "2026-12-25T00:00:00.000Z";
  return {
    id: overrides.id || "siwc-job", scope: SCOPE, email: EMAIL,
    authorizationProfile: "siwc", authorizationMode: "oauth", resultAuthorizationMode: null,
    resultOutputPath: null, status: "queued", prompt: "等待测试", pendingCreation: false,
    createdAt: now, updatedAt: now, lastProgressAt: now, lastOperationAt: now,
    lastOperationType: "initial_authorization", completedAt: null,
    outputPath: path.join(directory, `${overrides.id || "siwc-job"}.json`),
    checkpointPath: path.join(directory, "checkpoint.json"),
    totpResultPath: path.join(directory, "totp.json"), passwordAddResultPath: path.join(directory, "password.json"),
    logs: "", lastError: null, parserTail: "", resultSaved: false, resultOperationId: null,
    runId: null, runMode: null, runOutputPath: null, runOutputSaved: false, runOutputSeedHash: null,
    queuedMode: "full", operationId: overrides.operationId || `${overrides.id || "siwc-job"}-operation`,
    environmentAttemptId: null, environmentProfileId: null, environmentProxyTemplate: null,
    password: "", totpSecret: "", hasPasswordCredential: false, hasTotpCredential: false,
    proxyUrl: null, mailApiUrl: "", mailRequestBody: "", mailStatus: "manual", mailApiError: null,
    mailIntegration: { source: "personal", config: { method: "GET", url: null, headers: {} } },
    loginMode: "manual", autoEmailOtp: false, requestedWorkspaceId: null, workspaceId: null, workspaces: [],
    currentPhone: null, phoneError: null, securityCheckRequired: false, verificationFailure: null,
    loginCheckpointAvailable: false, attempt: 1, proxyRiskRetryCount: 0, proxyConnectionFailureCount: 0,
    proxyRiskRestarting: false, queueRunId: null, lastAuthAutomated: false,
    lastAuthAutomationReason: "fixture", lastAuthAutomatedAt: null, lastAuthRequirements: null,
    sub2apiBindings: [], smsStatus: "idle", smsError: null, autoRepairBlocked: false,
    autoRepairBlockedReason: null, ...overrides,
  };
}

function makeSession() {
  const redirect = "http://127.0.0.1:1455/auth/callback";
  const query = new URLSearchParams({
    response_type: "code", client_id: "dynamic_agent_client", resource: SIWC_RESOURCE,
    redirect_uri: redirect, scope: SIWC_REQUIRED_SCOPES.join(" "), state: "state-0123456789abcdef",
    nonce: "nonce-0123456789abcdef", code_challenge: "A".repeat(43), code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000", agent_name_hint: "fixture-agent",
  });
  return { session_id: "fixture-siwc-persistence-session", authorization_url: `${SIWC_AUTH_ORIGIN}/api/accounts/authorize?${query}`, redirect_uri: redirect };
}

async function writeCallback(filePath, session) {
  const callback = new URL(session.redirect_uri);
  callback.searchParams.set("code", "FIXTURE_CODE");
  callback.searchParams.set("state", new URL(session.authorization_url).searchParams.get("state"));
  callback.searchParams.set("client_id", "fixture-issued-client");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: session.session_id, callback_url: callback.href,
  })}\n`, { mode: 0o600 });
}
