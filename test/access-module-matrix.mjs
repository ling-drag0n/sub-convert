import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { MODULE_IDS } from "../shared/access-contract.mjs";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const FIXTURE_TOKEN = "fixture-access-token";
const MODULE_MODES = ["off", "key", "public"];
// 后三项故意使用缺少前置条件的自有资源，必须准确返回业务错误，而非任意非 403。
const ADMITTED_STATUS = {
  authorization: 201, promotion: 409, token_refresh: 200, probe: 200, online_mfa: 200,
  account_setup: 409, sms: 409, sub2api_upload: 404,
};

test("真实 HTTP：七模块在 off/key/public 下按 admin/key/guest 准入", {
  timeout: 120_000,
}, async (t) => {
  const upstreamCalls = [];
  const fixture = await createAdminFixture({
    authorizationProxy: true,
    env: {
      STUDIO_OPENAI_TOKEN_URL: "http://fixture.local/oauth/token",
      STUDIO_PROBE_URL: "http://fixture.local/probe",
    },
    spawnImpl(_file, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {} };
      let exited = false;
      child.kill = (signal) => {
        if (exited) return true;
        exited = true;
        setImmediate(() => child.emit("close", null, signal));
        return true;
      };
      child.commandArgs = args;
      return child;
    },
    terminateProtocolProcess(child, signal) {
      return child.kill(signal);
    },
    fetchImpl: async (url) => {
      upstreamCalls.push(String(url));
      if (String(url).includes("/oauth/token")) {
        return jsonResponse({ access_token: FIXTURE_TOKEN, refresh_token: "fixture-next-refresh" });
      }
      if (String(url).includes("/probe")) {
        return jsonResponse({ output_text: "5", model: "fixture-model" });
      }
      return jsonResponse([]);
    },
  });
  t.after(() => fixture.close());

  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const keyAllResponse = await admin.request("/api/admin/keys", {
    name: "matrix-all",
    modules: MODULE_IDS,
    maxConcurrency: 4,
  });
  assert.equal(keyAllResponse.status, 201, JSON.stringify(keyAllResponse.data));
  const keyNoneResponse = await admin.request("/api/admin/keys", {
    name: "matrix-none",
    modules: [],
    maxConcurrency: 4,
  });
  assert.equal(keyNoneResponse.status, 201, JSON.stringify(keyNoneResponse.data));

  const keyAll = fixture.client();
  const keyNone = fixture.client();
  const guest = fixture.client();
  assert.equal((await keyAll.key(keyAllResponse.data.secret)).status, 200);
  assert.equal((await keyNone.key(keyNoneResponse.data.secret)).status, 200);
  assert.equal((await guest.guest()).status, 201);

  // 先在真实应用中为三种非管理员身份建立自有任务，供 account_setup/sms
  // 使用。之后切换策略不会改变任务归属，验证的是实际 scope 而非伪造响应。
  await setPolicies(admin, "authorization", "public");
  const jobs = {
    admin: await prepareJob(admin, "matrix-admin"),
    keyAll: await prepareJob(keyAll, "matrix-key-all"),
    keyNone: await prepareJob(keyNone, "matrix-key-none"),
    guest: await prepareJob(guest, "matrix-guest"),
  };

  await testCrossWorkspaceIsolation(keyAll, keyNone, jobs.keyAll);

  const identities = [
    ["admin", admin],
    ["key-with-module", keyAll],
    ["key-without-module", keyNone],
    ["guest", guest],
  ];
  const endpoints = makeEndpoints(jobs);
  let assertions = 0;

  for (const moduleId of MODULE_IDS) {
    for (const mode of MODULE_MODES) {
      await setPolicies(admin, moduleId, mode);
      for (const [identity, client] of identities) {
        const response = await endpoints[moduleId](client, moduleId, identity);
        const allowed = mode === "public"
          || (mode === "key" && (identity === "admin" || identity === "key-with-module"));
        if (allowed) {
          assert.equal(
            response.status,
            ADMITTED_STATUS[moduleId],
            `${moduleId}/${mode}/${identity} unexpected business response: ${JSON.stringify(response.data)}`,
          );
        } else {
          assert.equal(
            response.status,
            403,
            `${moduleId}/${mode}/${identity} must be denied: ${JSON.stringify(response.data)}`,
          );
          assert.equal(
            response.data?.code || response.data?.error?.code,
            "module_forbidden",
            `${moduleId}/${mode}/${identity} denial code mismatch: ${JSON.stringify(response.data)}`,
          );
        }
        assertions += 1;
      }
    }
  }

  // 修改 Key 模块集合后，现有 Cookie 会话必须立即重新读取服务端权限。
  await setPolicies(admin, "authorization", "key");
  const editResponse = await admin.request(
    `/api/admin/keys/${keyAllResponse.data.id}`,
    { modules: [] },
    { method: "PATCH" },
  );
  assert.equal(editResponse.status, 200, JSON.stringify(editResponse.data));
  const deniedAfterEdit = await endpoints.authorization(keyAll, "authorization", "key-with-module");
  assert.equal(deniedAfterEdit.status, 403);
  assert.equal(deniedAfterEdit.data?.code, "module_forbidden");
  assertions += 1;

  const restoreResponse = await admin.request(
    `/api/admin/keys/${keyAllResponse.data.id}`,
    { modules: MODULE_IDS },
    { method: "PATCH" },
  );
  assert.equal(restoreResponse.status, 200, JSON.stringify(restoreResponse.data));
  const allowedAfterEdit = await endpoints.authorization(keyAll, "authorization", "key-with-module");
  assert.notEqual(allowedAfterEdit.status, 403);
  assertions += 1;

  assert.ok(upstreamCalls.every((url) => url.startsWith("http://fixture.local/")));
  assert.ok(upstreamCalls.some((url) => url.includes("/oauth/token")));
  assert.ok(upstreamCalls.some((url) => url.includes("/probe")));
  console.log(JSON.stringify({
    test: "access-module-matrix",
    assertions,
    modules: MODULE_IDS,
    modes: MODULE_MODES,
    endpoints: {
      authorization: "POST /api/jobs",
      token_refresh: "POST /api/v1/token/refresh",
      probe: "POST /api/v1/relogin/probe",
      online_mfa: "POST /api/v1/mfa/lookup",
      account_setup: "POST /api/jobs/:id/setup-2fa",
      sms: "POST /api/jobs/:id/sms-number",
      sub2api_upload: "POST /api/sub2api/upload",
    },
    upstream: "local fetchImpl and spawnImpl stubs only",
  }));
});

function makeEndpoints(jobs) {
  return {
    authorization: (client, moduleId, identity) => client.request("/api/jobs", {
      email: `${moduleId}-${identity}-${Date.now()}@example.test`,
      password: "fixture-password",
    }),
    promotion: (client, _moduleId, identity) =>
      client.request(`/api/jobs/${jobs[identityScope(identity)]}/promotions/check`, {}),
    token_refresh: (client) => client.request("/api/v1/token/refresh", {
      provider: "openai",
      refresh_token: "fixture-refresh-token",
    }),
    probe: (client) => client.request("/api/v1/relogin/probe", {
      access_token: "fixture-probe-token",
      account_id: "fixture-account",
    }, { headers: { "x-session-studio-client": "fixture-module-matrix-client" } }),
    online_mfa: (client) => client.request("/api/v1/mfa/lookup", {
      email: "matrix@example.test",
    }),
    account_setup: (client, _moduleId, identity) =>
      client.request(`/api/jobs/${jobs[identityScope(identity)]}/setup-2fa`, {}),
    sms: (client, _moduleId, identity) =>
      client.request(`/api/jobs/${jobs[identityScope(identity)]}/sms-number`, {}),
    sub2api_upload: (client) => client.request("/api/sub2api/upload", {
      ids: ["00000000-0000-4000-8000-ffffffffffff"],
    }),
  };
}

function identityScope(identity) {
  if (identity === "key-with-module") return "keyAll";
  if (identity === "key-without-module") return "keyNone";
  if (identity === "guest") return "guest";
  return "admin";
}

async function prepareJob(client, label) {
  const created = await client.request("/api/jobs", {
    email: `${label}@example.test`,
    password: "fixture-password",
  });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.data));
  const id = created.data.job.id;
  const canceled = await client.request(`/api/jobs/${id}/cancel`, {});
  assert.equal(canceled.status, 200, JSON.stringify(canceled.data));
  return id;
}

async function testCrossWorkspaceIsolation(keyAll, keyNone, jobId) {
  const own = await keyAll.request("/api/jobs");
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.ok(own.data.jobs.some((job) => job.id === jobId));
  const foreign = await keyNone.request("/api/jobs");
  assert.equal(foreign.status, 200, JSON.stringify(foreign.data));
  assert.equal(foreign.data.jobs.some((job) => job.id === jobId), false);
}

async function setPolicies(admin, target, mode) {
  const policies = Object.fromEntries(MODULE_IDS.map((id) => [id, id === target ? mode : "off"]));
  const response = await admin.request(
    "/api/admin/settings",
    { policies },
    { method: "PATCH" },
  );
  assert.equal(response.status, 200, JSON.stringify(response.data));
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
