import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobExecution } from "../src/console/application/job-execution.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";
import {
  SIWC_AUTH_ORIGIN,
  SIWC_REQUIRED_SCOPES,
  SIWC_RESOURCE,
} from "../shared/siwc-contract.mjs";

test("SIWC callback metadata failure retains the candidate and restart recovers it", async (t) => {
  const fixture = await createDatabaseFixture(t);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-finalization-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const secrets = createSecretBox(fixture.masterKey);
  const records = createJobRecordStore({ database: fixture.database });
  const persisted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: records, secrets,
  });
  t.after(() => persisted.close());

  const job = makeJob(directory);
  await persisted.insert(job, { password: "fixture-password" });
  let failCompleted = true;
  const persistence = {
    async saveMetadata(value) {
      if (failCompleted && value.status === "completed") {
        failCompleted = false;
        throw new Error("fixture metadata unavailable");
      }
      return persisted.saveMetadata(value);
    },
  };
  const { execution, child } = createExecution(job, persistence);
  t.after(() => execution.close());

  await execution.prepare(job, "full", "queue-1");
  await writeCallback(job.runOutputPath, job.siwcSession);
  child.emit("close", 0, null);
  await waitForRunFinalization(execution, job);

  assert.equal(job.status, "finalizing", job.lastError || job.prompt);
  assert.equal(job.runOutputSaved, true);
  await fs.access(job.runOutputPath);

  // 关闭前重试元数据登记；真实重启只扫描这条已登记 run。
  await persistence.saveMetadata(job);
  await execution.close();
  const restarted = createDatabaseJobPersistence({
    jobs: new Map(), recordStore: createJobRecordStore({ database: fixture.database }),
    secrets: createSecretBox(fixture.masterKey),
  });
  t.after(() => restarted.close());
  assert.equal(await restarted.restore(), 1);
  const restored = await restarted.get(job.id, job.scope);
  assert.equal(restored.siwcStatus, "callback_ready");
  assert.equal(restored.status, "completed");
  await assert.rejects(fs.stat(job.runOutputPath), { code: "ENOENT" });
});

test("cancel/new operation discards a retained SIWC candidate", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-cancel-finalization-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const job = makeJob(directory);
  const { execution, child } = createExecution(job, { saveMetadata: async () => {} });
  t.after(() => execution.close());
  await execution.prepare(job, "full", "queue-1");
  await writeCallback(job.runOutputPath, job.siwcSession);
  const oldPath = job.runOutputPath;
  job.status = "finalizing";
  job.runOutputSaved = true;
  job.siwcStatus = "callback_ready";
  job.siwcCallbackOperationId = job.operationId;
  await execution.discardRunOutput(job);
  await assert.rejects(fs.stat(oldPath), { code: "ENOENT" });
});

test("Studio returns a fixed non-retryable recovery error for SIWC finalizing", async (t) => {
  let cancelled = 0;
  const compat = createStudioCompat({
    readJson: async (req) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      return JSON.parse(text);
    },
    sendJson: (res, status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    },
    withEmailJobLock: (_email, fn) => fn(),
    access: { require() {} },
    startStudio: async () => ({
      id: "siwc-finalizing-job", operationId: "operation-1", scope: "fixture-scope",
      email: "fixture@example.test", status: "finalizing", siwcStatus: "callback_ready",
      authorizationProfile: "siwc", authorizationMode: "oauth", runOutputSaved: true,
    }),
    cancelJob: async () => { cancelled += 1; return "canceled"; },
    publicJob: (job) => job,
    network: { capabilities: () => ({}) },
    pollIntervalMs: 1,
    maxWaitMs: 100,
  });
  t.after(() => compat.close());
  const server = await new Promise((resolve) => {
    const value = http.createServer((req, res) => {
      void compat.handle(req, res, new URL(req.url, "http://127.0.0.1"), { scope: "fixture-scope" });
    });
    value.listen(0, "127.0.0.1", () => resolve(value));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/relogin`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-studio-client": "siwc-finalizing-client" },
    body: JSON.stringify({
      action: "start", email: "fixture@example.test", auth_mode: "password",
      password: "fixture-password", oauth_profile: "siwc", result_mode: "callback",
      oauth_session: makeSession(),
    }),
  });
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(response.status, 200);
  assert.equal(lines.at(-1).payload.error.code, "siwc_callback_recovery_required");
  assert.equal(lines.at(-1).payload.error.retryable, false);
  assert.equal(cancelled, 0);
});

function createExecution(job, persistence) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.kill = (signal) => {
    if (signal === "SIGTERM") queueMicrotask(() => child.emit("close", null, signal));
    return true;
  };
  const execution = createJobExecution({
    config: { protocolScript: "fixture-protocol.mjs", workspaceRoot: path.dirname(job.outputPath) },
    persistence,
    mail: { baseline: async () => {}, stop() {}, poll: async () => {} },
    sms: { release() {}, stop() {}, poll: async () => {}, complete() {} },
    auxiliary: {
      loadTotp: async () => {}, finishTotp: async () => {}, finishPassword: async () => {},
      restoreTotp() {}, restorePassword() {},
    },
    runner: {
      start() { return child; }, terminate(target, signal) { return target.kill(signal); },
      waitForCleanup: async () => {},
    },
    commands: { fallback: async () => {}, submitLocked: async () => {}, requestCancel() {}, cancel: async () => {} },
    withLock: async (_email, fn) => fn(),
    enqueue() {}, schedule() {},
    selectFingerprintProfile: async () => "chrome146",
  });
  return { execution, child };
}

function makeJob(directory) {
  return {
    id: `siwc-${crypto.randomUUID()}`, scope: "key:siwc-finalization",
    email: "fixture@example.test", status: "starting", prompt: "starting",
    authorizationProfile: "siwc", authorizationMode: "oauth", resultMode: "callback",
    siwcSession: makeSession(), siwcCallbackResult: null, siwcCallbackOperationId: null,
    outputPath: path.join(directory, "result.json"), runOutputPath: null, runOutputSaved: false,
    queueRunId: "queue-1", operationId: "operation-1", runId: null, runMode: null,
    queuedMode: "full", mailApiUrl: "", proxyUrl: "http://proxy.example:8080",
    logs: "", lastError: null, resultSaved: false, completedAt: null,
    environmentAttemptId: null, environmentProfileId: null, environmentProxyTemplate: null,
    loginCheckpointAvailable: false, child: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    lastOperationAt: new Date().toISOString(), lastOperationType: "initial_authorization",
    mailSeenCandidateKeys: new Set(), mailCandidateCounts: new Map(),
  };
}

function makeSession() {
  const redirect = "http://127.0.0.1:1455/auth/callback";
  const query = new URLSearchParams({
    response_type: "code", client_id: "dynamic_agent_client", resource: SIWC_RESOURCE,
    redirect_uri: redirect, scope: SIWC_REQUIRED_SCOPES.join(" "), state: "state-0123456789abcdef",
    nonce: "nonce-0123456789abcdef", code_challenge: "A".repeat(43),
    code_challenge_method: "S256", ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    agent_name_hint: "fixture-agent",
  });
  return {
    session_id: "fixture-siwc-finalization-session",
    authorization_url: `${SIWC_AUTH_ORIGIN}/api/accounts/authorize?${query}`,
    redirect_uri: redirect,
  };
}

async function writeCallback(filePath, session) {
  const callback = new URL(session.redirect_uri);
  callback.searchParams.set("code", "FIXTURE_CODE");
  callback.searchParams.set("state", new URL(session.authorization_url).searchParams.get("state"));
  callback.searchParams.set("client_id", "fixture-issued-client");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: session.session_id, callback_url: callback.href,
  }));
}

async function waitForRunFinalization(execution, job, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (execution.hasRun(job)) {
    if (Date.now() >= deadline) throw new Error("run finalization timeout");
    await new Promise((resolve) => setImmediate(resolve));
  }
}
