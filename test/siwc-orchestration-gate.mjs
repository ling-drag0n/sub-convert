import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import test from "node:test";

import { createJobExecution } from "../src/console/application/job-execution.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { createInputParser } from "../src/console/application/input-parser.mjs";

function createAdapter(counter) {
  return createStudioCompat({
    readJson: async (req) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      return JSON.parse(text);
    },
    sendJson: (res, status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    },
    withEmailJobLock: async (_email, operation) => operation(),
    access: { require() {} },
    startStudio: async () => {
      counter.start += 1;
      return {
        id: "fixture-job",
        operationId: "fixture-operation",
        email: "fixture@example.test",
        status: counter.status || "working",
        authorizationMode: "oauth",
        authorizationProfile: "codex",
      };
    },
    startWorkspace: async () => { throw new Error("not used"); },
    submitJobInput: async () => {},
    cancelJob: async () => "canceled",
    publicJob: (job) => job,
    network: {
      capabilities: () => ({}),
      refresh: async () => ({}),
      lookup: async () => ({}),
      releaseRecovery: async () => ({}),
      probe: async () => ({}),
    },
    pollIntervalMs: 1,
    maxWaitMs: 50,
    sweepIntervalMs: 50,
  });
}

async function post(adapter, body) {
  const server = http.createServer((req, res) => {
    void adapter.handle(req, res, new URL(req.url, "http://127.0.0.1"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/relogin`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-session-studio-client": "siwc-gate-client-0001",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (response.headers.get("content-type")?.includes("application/x-ndjson")) {
      const events = text.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "result");
      assert.ok(events.slice(0, -1).every((event) => event.type === "progress"));
      return { status: response.status, body: events.at(-1) };
    }
    return { status: response.status, body: JSON.parse(text) };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("studio adapter rejects SIWC before invoking Codex start", async () => {
  const counter = { start: 0 };
  const adapter = createAdapter(counter);
  try {
    const result = await post(adapter, {
      action: "start",
      auth_mode: "password",
      email: "fixture@example.test",
      password: "fixture-password",
      authorization_profile: "siwc",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "siwc_result_mode_invalid");
    assert.equal(counter.start, 0);
  } finally {
    await adapter.close();
  }
});

test("studio adapter rejects conflicting profile aliases", async () => {
  const counter = { start: 0 };
  const adapter = createAdapter(counter);
  try {
    const result = await post(adapter, {
      action: "start",
      auth_mode: "password",
      email: "fixture@example.test",
      password: "fixture-password",
      authorizationProfile: "codex",
      authorization_profile: "siwc",
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "authorization_profile_mismatch");
    assert.equal(counter.start, 0);
  } finally {
    await adapter.close();
  }
});

test("studio resume rejects oauth_profile=siwc for an existing Codex session", async () => {
  const counter = { start: 0, status: "email_otp" };
  const adapter = createAdapter(counter);
  try {
    const started = await post(adapter, {
      action: "start",
      auth_mode: "password",
      email: "fixture@example.test",
      password: "fixture-password",
      authorizationProfile: "codex",
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.payload.status, "challenge_required");
    const resumed = await post(adapter, {
      action: "resume",
      challenge_id: started.body.payload.challenge.id,
      challenge_type: "email_otp",
      email_code: "123456",
      oauth_profile: "siwc",
    });
    assert.equal(resumed.status, 409);
    assert.equal(resumed.body.error.code, "siwc_session_immutable");
  } finally {
    await adapter.close();
  }
});

test("job execution fails closed before mail or child I/O for historical SIWC jobs", async () => {
  const calls = [];
  const execution = createJobExecution({
    config: { protocolScript: "fixture-protocol.mjs" },
    persistence: { saveMetadata: async () => calls.push("save") },
    mail: {
      baseline: async () => calls.push("mail.baseline"),
      stop: () => calls.push("mail.stop"),
      poll: async () => {},
    },
    sms: {
      release: () => {}, stop: () => {}, poll: async () => {}, complete: () => {},
    },
    auxiliary: {
      loadTotp: () => {}, finishTotp: () => {}, finishPassword: () => {},
      restoreTotp: () => {}, restorePassword: () => {},
    },
    runner: {
      start: () => calls.push("runner.start"),
      terminate: async () => {},
    },
    withLock: async (_email, operation) => operation(),
    enqueue: () => {}, schedule: () => {},
    commands: {
      fallback: async () => {}, submitLocked: async () => {},
      requestCancel: () => {}, cancel: async () => {},
    },
    assertRunAllowed: async () => calls.push("assertRunAllowed"),
    onFailure: async () => calls.push("onFailure"),
  });
  const job = {
    authorizationProfile: "siwc",
    status: "working",
    queueRunId: "queue-1",
    operationId: "operation-1",
    email: "fixture@example.test",
    logs: "",
  };
  await execution.prepare(job, "full", "queue-1");
  assert.equal(job.status, "failed");
  assert.match(job.lastError, /SIWC_SESSION_REQUIRED/);
  assert.equal(calls.includes("mail.baseline"), false);
  assert.equal(calls.includes("runner.start"), false);
  assert.equal(calls.includes("assertRunAllowed"), false);
});

function createServiceFixture(initialJobs = []) {
  const jobs = new Map(initialJobs.map((job) => [job.id, job]));
  const persisted = new Map();
  const access = {
    getSettings: () => ({
      limits: { queue: 10, keyQueue: 10, guestQueue: 10 },
      integrations: {},
    }),
    require() {},
    requireAdmin() {},
    async assertFingerprintConfiguration() {},
    async checkScope() {},
  };
  const input = createInputParser({
    validateMailApiUrl: (value) => /^https?:\/\//i.test(String(value || "")),
    loginTotpSecret: /^[A-Z2-7]{8,}$/,
  });
  const persistence = {
    async insert(job) { persisted.set(job.id, job); },
    async saveMetadata() {},
    async saveCredentials() {},
    async remove(ids) { for (const id of ids || []) persisted.delete(id); },
    async get(id) { return persisted.get(id) || jobs.get(id) || null; },
    async find(email, scope, profile = "codex") {
      return [...persisted.values(), ...jobs.values()].find((job) => (
        job.email === email && job.scope === scope && job.authorizationProfile === profile
      )) || null;
    },
    async query() { return { jobs: [], pagination: {}, stats: {} }; },
    async selection() { return { selection: [], nextCursor: null }; },
  };
  const noop = () => {};
  const service = createJobService({
    jobs,
    locks: createJobLocks(),
    config: { outputRoot: os.tmpdir(), protocolScript: "fixture-protocol.mjs" },
    repository: { ensureJobDirectory: async () => {}, removeJobDirectory: async () => {} },
    persistence,
    input,
    mail: { baseline: async () => {}, stop: noop, poll: async () => {}, close: async () => {} },
    sms: { release: noop, stop: noop, poll: async () => {}, complete: noop, close: async () => {} },
    runner: { start: noop, terminate: async () => {} },
    access,
    fingerprints: { select: () => "fixture-profile" },
    isClosing: () => false,
  });
  return { service, jobs, input };
}

test("job-service create/createBatch/startStudio honor oauth_profile and preserve profile isolation", async () => {
  const principal = { kind: "key", scope: "key:siwc-gate" };
  const historical = {
    id: "historical-siwc",
    scope: principal.scope,
    email: "historical@example.test",
    authorizationProfile: "siwc",
    authorizationMode: "oauth",
    status: "completed",
    resultSaved: true,
  };
  const { service, jobs } = createServiceFixture([historical]);
  try {
    const scoped = service.forPrincipal(principal);
    await assert.rejects(
      () => service.create({ email: "create@example.test", oauth_profile: "siwc" }, principal),
      (error) => error.status === 400 && error.code === "siwc_session_required",
    );
    await assert.rejects(
      () => scoped.createBatch({ text: "batch@example.test----PASSWORD", oauth_profile: "siwc" }),
      (error) => error.status === 400 && error.code === "siwc_session_required",
    );
    await assert.rejects(
      () => scoped.createBatch({
        text: "batch@example.test----PASSWORD",
        authorizationProfile: "codex",
        authorization_profile: "codex",
        oauth_profile: "siwc",
      }, principal),
      (error) => error.status === 400 && error.code === "authorization_profile_mismatch",
    );
    await assert.rejects(
      () => service.startStudio(
        "new-siwc@example.test",
        { password: "PASSWORD" },
        principal,
        { oauth_profile: "siwc" },
      ),
      (error) => error.status === 400 && error.code === "siwc_result_mode_invalid",
    );
    const codexCreated = await service.create({
      email: historical.email,
      password: "PASSWORD",
      proxyUrl: "http://127.0.0.1:8080",
      authorizationProfile: "codex",
    }, principal);
    assert.equal(codexCreated.created, true);
    assert.equal(jobs.get(codexCreated.job.id).authorizationProfile, "codex");
    assert.equal(jobs.get(historical.id).authorizationProfile, "siwc");
    jobs.get(codexCreated.job.id).status = "completed";
    jobs.get(codexCreated.job.id).resultSaved = true;
    const codexRecovered = await service.startStudio(
      historical.email,
      { password: "PASSWORD-2" },
      principal,
      { proxyUrl: "http://127.0.0.1:8080" },
    );
    assert.equal(codexRecovered.authorizationProfile, "codex");
    assert.equal(jobs.get(historical.id).authorizationProfile, "siwc");
    assert.equal(jobs.size, 2);
  } finally {
    await service.close();
  }
});

test("job-service createBatch propagates normalized codex profile from oauth_profile", async () => {
  const principal = { kind: "key", scope: "key:batch-profile" };
  const { service, jobs } = createServiceFixture();
  try {
    const result = await service.forPrincipal(principal).createBatch({
      text: "batch-profile@example.test----PASSWORD",
      oauth_profile: "codex",
      proxyUrl: "http://127.0.0.1:8080",
    }, principal);
    assert.equal(result.created, 1);
    assert.equal(jobs.size, 1);
    assert.equal([...jobs.values()][0].authorizationProfile, "codex");
  } finally {
    await service.close();
  }
});
