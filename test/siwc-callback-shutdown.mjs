import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobExecution } from "../src/console/application/job-execution.mjs";
import {
  SIWC_AUTH_ORIGIN, SIWC_REQUIRED_SCOPES, SIWC_RESOURCE,
} from "../shared/siwc-contract.mjs";

test("服务关闭发生在 callback 读取后，仍持久化 callback_ready", async () => {
  const fixture = await createFixture();
  try {
    await fixture.start();
    await fixture.writeCallback();
    fixture.child.emit("close", 0, null);
    fixture.closing = true;
    await fixture.done();
    assert.equal(fixture.durable?.siwcStatus, "callback_ready");
    assert.equal(fixture.durable?.siwcCallbackResult?.session_id, fixture.job.siwcSession.session_id);
  } finally { await fixture.cleanup(); }
});

test("服务关闭发生在 metadata 提交等待期间，保留已持久化 callback", async () => {
  const fixture = await createFixture({ gateCompleted: true });
  try {
    await fixture.start();
    await fixture.writeCallback();
    fixture.child.emit("close", 0, null);
    await fixture.gateReached;
    fixture.closing = true;
    fixture.releaseGate();
    await fixture.done();
    assert.equal(fixture.durable?.siwcStatus, "callback_ready");
    assert.equal(await fixture.candidateExists(), false);
  } finally { await fixture.cleanup(); }
});

test("服务关闭期间 metadata 失败，保留合法 callback candidate", async () => {
  const fixture = await createFixture({ failCompleted: true });
  try {
    await fixture.start();
    await fixture.writeCallback();
    fixture.child.emit("close", 0, null);
    fixture.closing = true;
    await fixture.done();
    assert.equal(fixture.job.status, "finalizing");
    assert.equal(fixture.job.siwcStatus, "callback_ready");
    assert.equal(await fixture.candidateExists(), true);
  } finally { await fixture.cleanup(); }
});

test("显式取消与 callback 收尾并发时，operation fence 丢弃旧 callback", async () => {
  const fixture = await createFixture({ gateCompleted: true });
  try {
    await fixture.start();
    await fixture.writeCallback();
    fixture.child.emit("close", 0, null);
    await fixture.gateReached;
    fixture.job.runId = "new-operation-run";
    fixture.job.queueRunId = null;
    fixture.job.operationId = "new-operation";
    fixture.job.status = "canceled";
    fixture.closing = true;
    fixture.releaseGate();
    await fixture.done();
    assert.equal(await fixture.candidateExists(), false);
    assert.notEqual(fixture.durable?.siwcStatus, "callback_ready");
  } finally { await fixture.cleanup(); }
});

async function createFixture({ gateCompleted = false, failCompleted = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-shutdown-"));
  const session = makeSession();
  const job = {
    id: "siwc-shutdown-job", scope: "key:siwc-shutdown", email: "fixture@example.test",
    status: "starting", prompt: "starting", authorizationProfile: "siwc", authorizationMode: "oauth",
    resultMode: "callback", siwcSession: session, siwcCallbackResult: null, siwcCallbackOperationId: null,
    queueRunId: "queue-1", operationId: "operation-1", runId: null, runMode: null, queuedMode: "full", child: null,
    outputPath: path.join(root, "result.json"), runOutputPath: null, runOutputSaved: false,
    runOutputSeedHash: null, resultSaved: false, checkpointPath: path.join(root, "checkpoint.json"),
    mailApiUrl: "", mailRequestBody: "", password: "fixture-password", totpSecret: "",
    proxyUrl: "http://proxy.example:8080", environmentAttemptId: null, environmentProfileId: null,
    environmentProxyTemplate: null, logs: "", parserTail: "", securityCheckRequired: false,
    verificationFailure: null, restartRequired: false, lastError: null, deleted: false,
  };
  const snapshots = [];
  let durable = null;
  let releaseGate;
  let gateReached;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const reached = new Promise((resolve) => { gateReached = resolve; });
  const persistence = {
    async saveMetadata(value) {
      const snapshot = structuredClone(value);
      snapshots.push(snapshot);
      if (snapshot.siwcStatus === "callback_ready" && snapshot.status === "completed") {
        if (failCompleted) throw new Error("fixture metadata unavailable");
        if (gateCompleted) { gateReached(); await gate; }
      }
      durable = snapshot;
    },
  };
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = { write() {} };
  child.kill = (signal) => { if (signal === "SIGTERM") queueMicrotask(() => child.emit("close", null, signal)); return true; };
  const noop = async () => {};
  const execution = createJobExecution({
    config: { protocolScript: path.join(root, "protocol-login.mjs"), workspaceRoot: root },
    persistence, isClosing: () => fixture.closing,
    runner: { start: () => child, terminate: (target, signal) => target.kill(signal), waitForCleanup: noop },
    withLock: async (_email, fn) => fn(), enqueue: noop, schedule: noop,
    selectFingerprintProfile: async () => "chrome146",
    mail: { baseline: noop, stop: noop, poll: noop },
    sms: { release: noop, stop: noop, poll: noop, complete: noop },
    auxiliary: { loadTotp: noop, finishTotp: noop, finishPassword: noop, restoreTotp: noop, restorePassword: noop },
    commands: { fallback: noop, submitLocked: noop, requestCancel: noop, cancel: noop },
  });
  const fixture = {
    root, job, child, execution, snapshots, get durable() { return durable; },
    closing: false, gateReached: reached, releaseGate, writeCallback, candidateExists, start, done, cleanup,
  };
  async function start() { await execution.prepare(job, "full", "queue-1"); }
  async function done() {
    await new Promise((resolve) => setImmediate(resolve));
    await execution.close();
  }
  async function writeCallback() {
    const callback = new URL(session.redirect_uri);
    callback.searchParams.set("code", "SHUTDOWN_CODE");
    callback.searchParams.set("state", new URL(session.authorization_url).searchParams.get("state"));
    callback.searchParams.set("client_id", "fixture-issued-client");
    await fs.writeFile(job.runOutputPath, JSON.stringify({
      type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
      session_id: session.session_id, callback_url: callback.href,
    }));
  }
  function candidateExists() { return fs.stat(job.runOutputPath).then(() => true, () => false); }
  async function cleanup() { await execution.close().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); }
  return fixture;
}

function makeSession() {
  const redirect = "http://127.0.0.1:1455/auth/callback";
  const query = new URLSearchParams({
    response_type: "code", client_id: "dynamic_agent_client", resource: SIWC_RESOURCE,
    redirect_uri: redirect, scope: SIWC_REQUIRED_SCOPES.join(" "), state: "state-shutdown-0123456789",
    nonce: "nonce-shutdown-0123456789", code_challenge: "A".repeat(43), code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000", agent_name_hint: "fixture-agent",
  });
  return { session_id: "siwc-shutdown-session", authorization_url: `${SIWC_AUTH_ORIGIN}/api/accounts/authorize?${query}`, redirect_uri: redirect };
}
