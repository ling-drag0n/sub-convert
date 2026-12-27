import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import {
  SIWC_AUTH_ORIGIN,
  SIWC_REQUIRED_SCOPES,
  SIWC_RESOURCE,
} from "../shared/siwc-contract.mjs";

const STUDIO_CLIENT = "siwc-integration-client-0001";
const EMAIL = "siwc-integration@example.test";
const PASSWORD = "fixture-password";

test("SIWC machine key start reaches callback_ready without leaking callback data", {
  timeout: 30_000,
}, async (t) => {
  const children = [];
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    spawnImpl(_file, args, options) {
      const child = createMockChild();
      children.push({ child, args, options });
      queueMicrotask(async () => {
        const outputPath = args[args.indexOf("--sub2api-out") + 1];
        await writeCallback(outputPath, JSON.parse(options.env.SUB_CONVERT_SIWC_SESSION));
        child.emit("close", 0, null);
      });
      return child;
    },
    terminateProtocolProcess(child, signal) {
      child.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const key = await issueAuthorizationKey(fixture);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);

  const session = makeSession();
  const started = await studioRequest(client, {
    action: "start",
    auth_mode: "password_2fa",
    email: EMAIL,
    password: PASSWORD,
    mfa_secret: "JBSWY3DPEHPK3PXP",
    oauth_profile: "siwc",
    result_mode: "callback",
    oauth_session: session,
  });

  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.equal(started.data.type, "result");
  assert.equal(started.data.payload.status, "callback_ready");
  assert.equal(started.data.payload.oauth_profile, "siwc");
  assert.match(started.data.payload.callback_url, /code=FIXTURE_CODE/);
  assert.equal(children.length, 1);
  assert.equal(children[0].options.env.SUB_CONVERT_OAUTH_PROFILE, "siwc");
});

test("SIWC callback is passed to the worker, remains private, and same-session retry is idempotent", {
  timeout: 30_000,
}, async (t) => {
  const children = [];
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    spawnImpl(_file, args, options) {
      const child = createMockChild();
      children.push({ child, args, options });
      queueMicrotask(async () => {
        const outputPath = args[args.indexOf("--sub2api-out") + 1];
        const oauthSession = JSON.parse(options.env.SUB_CONVERT_SIWC_SESSION);
        await writeCallback(outputPath, oauthSession);
        child.emit("close", 0, null);
      });
      return child;
    },
    terminateProtocolProcess(child, signal) {
      child.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const key = await issueAuthorizationKey(fixture);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);
  const session = makeSession();
  const request = {
    action: "start",
    auth_mode: "password_2fa",
    email: EMAIL,
    password: PASSWORD,
    mfa_secret: "JBSWY3DPEHPK3PXP",
    oauth_profile: "siwc",
    result_mode: "callback",
    oauth_session: session,
  };

  const first = await studioRequest(client, request);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.payload.status, "callback_ready");
  assert.equal(children.length, 1);
  assert.equal(children[0].options.env.SUB_CONVERT_OAUTH_PROFILE, "siwc");
  assert.equal(children[0].options.env.SUB_CONVERT_RESULT_MODE, "callback");
  const workerSession = JSON.parse(children[0].options.env.SUB_CONVERT_SIWC_SESSION);
  assert.equal(workerSession.session_id, session.session_id);
  assert.equal(workerSession.redirect_uri, session.redirect_uri);
  assert.equal(workerSession.client_id, "dynamic_agent_client");
  assert.equal(workerSession.state, "state-0123456789abcdef");
  assert.deepEqual(children[0].args.slice(1), [
    "--email", EMAIL,
    "--oauth-profile", "siwc",
    "--result-mode", "callback",
    "--output-mode", "sub2api",
    "--sub2api-out", children[0].args[children[0].args.indexOf("--sub2api-out") + 1],
    "--verbose",
  ]);

  const jobs = await client.request("/api/jobs");
  assert.equal(jobs.status, 200, JSON.stringify(jobs.data));
  const job = jobs.data.jobs.find((item) => item.email === EMAIL);
  assert.ok(job);
  const projection = JSON.stringify(job);
  assert.equal(projection.includes("FIXTURE_CODE"), false);
  assert.equal(projection.includes("auth/callback"), false);
  assert.ok([404, 409].includes((await client.request(`/api/jobs/${job.id}/download`)).status));

  const second = await studioRequest(client, request);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.payload.status, "callback_ready");
  assert.equal(second.data.payload.job_id, first.data.payload.job_id);
  assert.equal(children.length, 1, "同一 SIWC session 重试不得重新启动 worker");
});

test("SIWC cancellation rejects a late callback and does not publish a result", {
  timeout: 30_000,
}, async (t) => {
  let childRecord;
  let releaseWorker;
  const workerReady = new Promise((resolve) => { releaseWorker = resolve; });
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    spawnImpl(_file, args, options) {
      const child = createMockChild();
      childRecord = { child, args, options };
      queueMicrotask(() => releaseWorker(childRecord));
      return child;
    },
    terminateProtocolProcess(child, signal) {
      child.kill(signal);
    },
  });
  t.after(() => fixture.close());

  const key = await issueAuthorizationKey(fixture);
  const client = fixture.client();
  assert.equal((await client.key(key.secret)).status, 200);
  const session = makeSession();
  const pending = studioRequest(client, {
    action: "start",
    auth_mode: "password_2fa",
    email: `${EMAIL}.cancel`,
    password: PASSWORD,
    oauth_profile: "siwc",
    result_mode: "callback",
    oauth_session: { ...session, session_id: `${session.session_id}-cancel` },
  });

  const child = await waitFor(async () => childRecord?.child, 10_000);
  await workerReady;
  const jobs = await waitFor(async () => {
    const response = await client.request("/api/jobs");
    return response.data.jobs?.find((item) => item.email === `${EMAIL}.cancel`);
  }, 10_000);
  assert.ok(jobs?.id);
  const canceled = await client.request(`/api/jobs/${jobs.id}/cancel`, {});
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));

  const outputPath = childRecord.args[childRecord.args.indexOf("--sub2api-out") + 1];
  const oauthSession = JSON.parse(childRecord.options.env.SUB_CONVERT_SIWC_SESSION);
  await writeCallback(outputPath, oauthSession);
  child.emit("close", 0, null);

  const pendingResult = await pending;
  assert.equal(pendingResult.status, 200);
  assert.equal(pendingResult.data.type, "result");
  assert.equal(pendingResult.data.payload.status, "failed");
  await waitFor(async () => {
    const response = await client.request("/api/jobs");
    const job = response.data.jobs?.find((item) => item.id === jobs.id);
    return job?.status === "canceled";
  }, 10_000);
  const after = await client.request("/api/jobs");
  const projection = JSON.stringify(after.data.jobs.find((item) => item.id === jobs.id));
  assert.equal(projection.includes("FIXTURE_CODE"), false);
  assert.ok([404, 409].includes((await client.request(`/api/jobs/${jobs.id}/download`)).status));
});

async function issueAuthorizationKey(fixture) {
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const response = await admin.request("/api/admin/keys", {
    name: "SIWC integration fixture",
    modules: ["authorization"],
    maxConcurrency: 2,
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  return response.data;
}

async function studioRequest(client, body) {
  const response = await client.request("/api/v1/relogin", body, {
    headers: { "x-session-studio-client": STUDIO_CLIENT },
  });
  return { ...response, data: parseNdjson(response.data) };
}

function parseNdjson(value) {
  if (typeof value !== "string") return value;
  const lines = value.trim().split(/\r?\n/).filter(Boolean);
  const last = lines.at(-1) || "";
  try { return JSON.parse(last); } catch { return value; }
}

function makeSession() {
  const state = "state-0123456789abcdef";
  const nonce = "nonce-0123456789abcdef";
  const redirectUri = "http://127.0.0.1:1455/auth/callback";
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "dynamic_agent_client",
    resource: SIWC_RESOURCE,
    redirect_uri: redirectUri,
    scope: SIWC_REQUIRED_SCOPES.join(" "),
    state,
    nonce,
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    agent_name_hint: "fixture-agent",
  });
  return {
    session_id: "fixture-siwc-session-0001",
    authorization_url: `${SIWC_AUTH_ORIGIN}/api/accounts/authorize?${query}`,
    redirect_uri: redirectUri,
  };
}

async function writeCallback(filePath, session) {
  const callback = new URL(session.redirect_uri);
  callback.searchParams.set("code", "FIXTURE_CODE");
  callback.searchParams.set("state", new URL(session.authorization_url).searchParams.get("state"));
  callback.searchParams.set("client_id", "fixture-issued-client");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify({
    type: "siwc-callback",
    version: 1,
    oauth_profile: "siwc",
    result_mode: "callback",
    session_id: session.session_id,
    callback_url: callback.href,
  })}\n`, { mode: 0o600 });
}

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {} };
  child.kill = (signal) => {
    queueMicrotask(() => child.emit("close", null, signal));
    return true;
  };
  return child;
}

async function waitFor(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("等待 SIWC fixture 状态超时");
}
