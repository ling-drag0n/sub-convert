import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createStudioCompat } from "../src/studio-compat.mjs";
import { createStudioNetwork } from "../src/studio-network.mjs";

const CLIENT_ID = "client-upstream-auth-boundary-0001";
const PROBE_URL = "https://probe.fixture.invalid/check";

function readJson(req) {
  return (async () => {
    let text = "";
    for await (const chunk of req) text += chunk;
    return text ? JSON.parse(text) : {};
  })();
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function createFixture({ fetchImpl, access }) {
  const network = createStudioNetwork({
    env: { STUDIO_PROBE_URL: PROBE_URL },
    fetchImpl,
    access,
    admission: { run: ({ operation }) => operation() },
  });
  const studio = createStudioCompat({
    readJson,
    sendJson,
    withEmailJobLock: (_email, operation) => operation(),
    startStudio: async () => ({
      id: "unused-job",
      operationId: "unused-operation",
      status: "completed",
    }),
    submitJobInput: async () => {},
    cancelJob: async () => {},
    publicJob: (job) => job,
    network,
    access,
    pollIntervalMs: 1,
    maxWaitMs: 50,
    sweepIntervalMs: 1000,
  });
  const server = http.createServer((req, res) => {
    void studio.handle(req, res, new URL(req.url, "http://127.0.0.1"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async close() {
      await studio.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function post(base, body = { access_token: "expired-fixture-token" }) {
  const response = await fetch(`${base}/api/v1/relogin/probe`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-studio-client": CLIENT_ID,
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() };
}

test("createStudioNetwork 上游认证失败在 StudioCompat 边界使用 502 并可重复恢复", async () => {
  const calls = [];
  const access = { require() {} };
  const fixture = await createFixture({
    access,
    fetchImpl: async (url) => {
      const providerStatus = [401, 403][calls.length] || 401;
      calls.push(url);
      assert.equal(url, PROBE_URL);
      return new Response(JSON.stringify({
        error: {
          code: "auth_failed",
          message: "fixture expired credential",
          requires_relogin: true,
          provider_status: providerStatus,
        },
      }), { status: providerStatus, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const first = await post(fixture.base);
    assert.equal(first.response.status, 502);
    assert.equal(first.body.error.code, "auth_failed");
    assert.equal(first.body.error.requires_relogin, true);
    assert.equal(first.body.error.provider_status, 401);
    assert.match(first.body.error.recovery_id, /^[A-Za-z0-9_-]{43}$/);

    const second = await post(fixture.base);
    assert.equal(second.response.status, 502);
    assert.equal(second.body.error.code, "auth_failed");
    assert.equal(second.body.error.requires_relogin, true);
    assert.equal(second.body.error.provider_status, 403);
    assert.match(second.body.error.recovery_id, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(second.body.error.recovery_id, first.body.error.recovery_id);
    assert.deepEqual(calls, [PROBE_URL, PROBE_URL]);
  } finally {
    await fixture.close();
  }
});

test("本站 AccessError 的 401/403 在 StudioCompat 边界保持原状态", async () => {
  let denial = null;
  const access = {
    require() {
      if (denial) throw Object.assign(new Error(denial.message), {
        name: "AccessError",
        status: denial.status,
        code: denial.code,
      });
    },
  };
  const fixture = await createFixture({
    access,
    fetchImpl: async () => {
      throw new Error("本站鉴权失败时不应访问上游");
    },
  });
  try {
    denial = { status: 401, code: "session_invalid", message: "登录会话已失效" };
    const unauthorized = await post(fixture.base);
    assert.equal(unauthorized.response.status, 401);
    assert.equal(unauthorized.body.error.code, "session_invalid");

    denial = { status: 403, code: "module_forbidden", message: "当前模块已关闭" };
    const forbidden = await post(fixture.base);
    assert.equal(forbidden.response.status, 403);
    assert.equal(forbidden.body.error.code, "module_forbidden");
  } finally {
    await fixture.close();
  }
});

test("原始上游 401 缺 provider_status 时，HTTP JSON 仍补齐 401 诊断", async () => {
  const access = { require() {} };
  const fixture = await createFixture({
    access,
    fetchImpl: async (url) => {
      assert.equal(url, PROBE_URL);
      return new Response(JSON.stringify({
        error: {
          code: "auth_failed",
          message: "fixture expired credential",
          requires_relogin: true,
        },
      }), { status: 401, headers: { "content-type": "application/json" } });
    },
  });
  try {
    const result = await post(fixture.base);
    assert.equal(result.response.status, 502);
    assert.equal(result.body.error.code, "auth_failed");
    assert.equal(result.body.error.requires_relogin, true);
    assert.equal(result.body.error.provider_status, 401);
    assert.match(result.body.error.recovery_id, /^[A-Za-z0-9_-]{43}$/);
  } finally {
    await fixture.close();
  }
});
