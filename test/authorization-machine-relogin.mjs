import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConsoleApi } from "../src/console/http/console-api.mjs";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";

function createHarness({ machinePrincipal = { kind: "key", scope: "key:test" } } = {}) {
  const calls = [];
  const access = {
    async handle() { return false; },
    async authenticateMachine() {
      calls.push("authenticateMachine");
      return machinePrincipal;
    },
    async authenticate() {
      calls.push("authenticate");
      throw new Error("session fallback must not run");
    },
    require(principal, module) {
      calls.push(["require", principal, module]);
    },
    assertWrite() {
      calls.push("assertWrite");
    },
    getSettings() {
      return { integrations: {} };
    },
  };
  const studio = {
    async handle(req, res, url, principal) {
      calls.push(["studio", req, url.pathname, principal]);
    },
  };
  const api = createConsoleApi({
    access,
    tasks: {},
    sms: {},
    sub2api: {},
    outcomes: {},
    studio,
    admission: {},
    proxyProbe: {},
  });
  return { api, calls };
}

test("machine key calls the existing relogin endpoint without session or CSRF", async () => {
  const harness = createHarness();
  const req = {
    method: "POST",
    headers: {
      "x-authorization-service-key": "SERVICE_KEY",
      "x-session-studio-client": "machine-client-0001",
    },
  };
  await harness.api(req, {}, new URL("http://localhost/api/v1/relogin"));

  assert.equal(harness.calls[0], "authenticateMachine");
  assert.deepEqual(harness.calls[1], ["require", { kind: "key", scope: "key:test" }, "authorization"]);
  assert.equal(harness.calls[2][0], "studio");
  assert.equal(harness.calls.includes("authenticate"), false);
  assert.equal(harness.calls.includes("assertWrite"), false);
});

test("invalid machine key returns 401 and never falls back to a browser session", async () => {
  const harness = createHarness({ machinePrincipal: null });
  const req = {
    method: "POST",
    headers: {
      "x-authorization-service-key": "INVALID",
      "x-session-studio-client": "machine-client-0001",
    },
  };

  await assert.rejects(
    harness.api(req, {}, new URL("http://localhost/api/v1/relogin")),
    (error) => error?.status === 401 && error?.code === "machine_key_invalid",
  );
  assert.deepEqual(harness.calls, ["authenticateMachine"]);
});

test("an explicitly empty machine key is still a machine request", async () => {
  const harness = createHarness({ machinePrincipal: null });
  const req = {
    method: "POST",
    headers: {
      "x-authorization-service-key": "",
      "x-session-studio-client": "machine-client-0001",
    },
  };

  await assert.rejects(
    harness.api(req, {}, new URL("http://localhost/api/v1/relogin")),
    (error) => error?.status === 401 && error?.code === "machine_key_invalid",
  );
  assert.deepEqual(harness.calls, ["authenticateMachine"]);
});

test("the machine branch is limited to POST relogin", async () => {
  const harness = createHarness();
  const req = {
    method: "GET",
    headers: {
      "x-authorization-service-key": "SERVICE_KEY",
      "x-session-studio-client": "machine-client-0001",
    },
  };

  await assert.rejects(
    harness.api(req, {}, new URL("http://localhost/api/v1/relogin")),
    /session fallback must not run/,
  );
  assert.deepEqual(harness.calls, ["authenticate"]);
});

test("machine key does not create a bypass for other routes", async () => {
  const harness = createHarness();
  const req = {
    method: "POST",
    headers: {
      "x-authorization-service-key": "SERVICE_KEY",
      "x-session-studio-client": "machine-client-0001",
    },
  };

  await assert.rejects(
    harness.api(req, {}, new URL("http://localhost/api/jobs")),
    /session fallback must not run/,
  );
  assert.deepEqual(harness.calls, ["authenticate"]);
});

test("machine POST uses the real Studio handler and returns a terminal NDJSON credential", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-machine-relogin-"));
  try {
    const email = "machine@example.test";
    const outputPath = path.join(root, "sub2api-import-oauth.json");
    await fs.writeFile(outputPath, JSON.stringify({
      type: "sub2api-data",
      accounts: [{
        credentials: {
          email,
          access_token: "access-token",
          refresh_token: "refresh-token",
          id_token: "id-token",
          account_id: "workspace-machine",
        },
      }],
    }));

    const principal = { kind: "key", scope: "key:machine" };
    const job = {
      id: "job-machine",
      scope: principal.scope,
      email,
      status: "completed",
      resultSaved: true,
      resultOperationId: "operation-machine",
      operationId: "operation-machine",
      outputPath,
      authorizationMode: "oauth",
      workspaceId: null,
      workspaces: [],
    };
    const access = {
      async handle() { return false; },
      async authenticateMachine() { return principal; },
      async authenticate() { throw new Error("session fallback must not run"); },
      require() {},
      getSettings() { return { integrations: {} }; },
    };
    const studio = createStudioCompat({
      access,
      readJson: async (req) => JSON.parse(await readRequest(req)),
      sendJson(res, code, body) {
        res.writeHead(code);
        res.end(JSON.stringify(body));
      },
      withEmailJobLock: async (_email, operation) => operation(),
      startStudio: async (_email, _credentials, _principal, options) => {
        assert.equal(options.requestedWorkspaceId, "workspace-machine");
        return job;
      },
      submitJobInput: async () => {},
      cancelJob: async () => {},
      publicJob: (value) => value,
      network: { capabilities: () => ({}) },
      pollIntervalMs: 1,
      maxWaitMs: 1000,
    });
    const api = createConsoleApi({
      access,
      tasks: {},
      sms: {},
      sub2api: {},
      outcomes: {},
      studio,
      admission: {},
      proxyProbe: {},
    });
    const req = Object.assign(Readable.from([JSON.stringify({
      action: "start",
      email,
      auth_mode: "password_2fa",
      password: "PASSWORD",
      mfa_secret: "JBSWY3DPEHPK3PXP",
      authorization_mode: "oauth",
      account_id: "workspace-machine",
    })]), {
      method: "POST",
      headers: {
        "x-authorization-service-key": "SERVICE_KEY",
        "x-session-studio-client": "no2api-authguard",
        "content-type": "application/json",
      },
    });
    const res = new TestResponse();

    await api(req, res, new URL("http://localhost/api/v1/relogin"));

    assert.equal(res.statusCode, 200, res.body);
    const events = res.body.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.at(-1).type, "result");
    assert.equal(events.at(-1).payload.status, "completed");
    assert.deepEqual(events.at(-1).payload.credential, {
      email,
      access_token: "access-token",
      refresh_token: "refresh-token",
      id_token: "id-token",
      account_id: "workspace-machine",
      type: "codex",
      last_refresh: events.at(-1).payload.credential.last_refresh,
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Studio workspace target reaches new and existing terminal jobs", async (t) => {
  const principal = { kind: "key", scope: "key:workspace" };
  const jobs = new Map();
  const persisted = new Map();
  const noop = () => {};
  const persistence = {
    async insert(job) { persisted.set(job.id, job); },
    async saveMetadata() {},
    async saveCredentials() {},
    async remove() {},
    async get(id) { return persisted.get(id) || null; },
    async find(email, scope) {
      return [...persisted.values()].find((job) => job.email === email && job.scope === scope) || null;
    },
    async query() { return { jobs: [], pagination: {}, stats: {} }; },
    async selection() { return { selection: [], nextCursor: null }; },
  };
  const access = {
    getSettings() {
      return { limits: { queue: 10, keyQueue: 10, guestQueue: 10 }, integrations: {} };
    },
    require() {},
    requireAdmin() {},
    async assertFingerprintConfiguration() {},
    async checkScope() {},
  };
  const service = createJobService({
    jobs,
    locks: createJobLocks(),
    config: { outputRoot: os.tmpdir() },
    repository: { ensureJobDirectory: async () => {}, removeJobDirectory: async () => {} },
    persistence,
    input: {
      normalizeLoginCredentials(value) {
        return {
          loginMode: "password_2fa",
          password: value.password || "",
          totpSecret: value.totpSecret || "",
          mailApiUrl: "",
          mailRequestBody: "",
        };
      },
      normalizeTotpSecret(value) { return value; },
    },
    mail: { baseline: noop, stop: noop, poll: noop, close: async () => {} },
    sms: { release: noop, stop: noop, poll: noop, complete: noop, close: async () => {} },
    runner: { start: noop, terminate: noop },
    access,
    fingerprints: { select: () => ({}) },
    isClosing: () => false,
  });
  t.after(() => service.close());

  const created = await service.startStudio(
    "workspace@example.test",
    { password: "PASSWORD", totpSecret: "JBSWY3DPEHPK3PXP" },
    principal,
    { proxyUrl: "http://127.0.0.1:8080", requestedWorkspaceId: "workspace-new" },
  );
  assert.equal(created.requestedWorkspaceId, "workspace-new");

  created.status = "completed";
  created.resultSaved = true;
  const fixedMail = {
    source: "personal",
    config: { method: "GET", url: "https://mail.fixture.test/inbox", headers: {} },
  };
  // 模拟固定 GET 集成只保留在任务快照、账号级 mailApiUrl 为空的历史任务。
  created.mailApiUrl = "";
  created.mailIntegration = fixedMail;
  const existing = await service.startStudio(
    "workspace@example.test",
    { password: "PASSWORD-2", totpSecret: "JBSWY3DPEHPK3PXP" },
    principal,
    { proxyUrl: "http://127.0.0.1:8080", requestedWorkspaceId: "workspace-existing" },
  );
  assert.equal(existing, created);
  assert.equal(existing.requestedWorkspaceId, "workspace-existing");
  assert.equal(existing.mailIntegration, fixedMail);

  // 模拟显式空间重登已经完成，再发起不带 account_id 的普通重登。
  created.status = "completed";
  created.resultSaved = true;

  const defaultExisting = await service.startStudio(
    "workspace@example.test",
    { password: "PASSWORD-3", totpSecret: "JBSWY3DPEHPK3PXP" },
    principal,
    { proxyUrl: "http://127.0.0.1:8080" },
  );
  assert.equal(defaultExisting, created);
  assert.equal(defaultExisting.requestedWorkspaceId, null);
});

class TestResponse extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 0;
    this.body = "";
    this.writableEnded = false;
    this.destroyed = false;
  }

  setHeader() {}

  writeHead(statusCode) {
    this.statusCode = statusCode;
  }

  write(value) {
    this.body += String(value);
  }

  end(value = "") {
    this.body += String(value);
    this.writableEnded = true;
    this.emit("finish");
  }
}

async function readRequest(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
