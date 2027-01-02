import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createStudioCompat } from "../src/studio-compat.mjs";
import { errorFrom } from "../src/studio-network/errors.mjs";
import { startRelogin } from "../web/src/studio/api/relogin.mjs";
import { describeReloginFailure } from "../web/src/studio/domain/relogin-errors.mjs";

const CLIENT_ID = "client-feedback-contract-000001";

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

async function fixture({ startStudio, network }) {
  const access = { require() {} };
  const adapter = createStudioCompat({
    readJson,
    sendJson,
    withEmailJobLock: (_email, operation) => operation(),
    startStudio,
    submitJobInput: async () => {},
    cancelJob: async () => {},
    publicJob: (job) => job,
    network: network || { capabilities: () => ({}) },
    access,
    pollIntervalMs: 1,
    maxWaitMs: 50,
    sweepIntervalMs: 1000,
  });
  const server = http.createServer((req, res) => {
    void adapter.handle(req, res, new URL(req.url, "http://127.0.0.1"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    adapter,
    base,
    async close() {
      await adapter.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function post(base, pathname, body) {
  return fetch(`${base}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-studio-client": CLIENT_ID,
    },
    body: JSON.stringify(body),
  });
}

test("测活错误 envelope 保留 response_format 和 content_type", async () => {
  const f = await fixture({
    network: {
      capabilities: () => ({}),
      probe: async () => {
        throw errorFrom("fixture", {
          code: "invalid_response",
          status: 502,
          response_format: "html",
          content_type: "text/html",
        });
      },
    },
  });
  try {
    const response = await post(f.base, "/api/v1/relogin/probe", { access_token: "AT" });
    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.equal(payload.error.code, "invalid_response");
    assert.equal(payload.error.response_format, "html");
    assert.equal(payload.error.content_type, "text/html");
  } finally {
    await f.close();
  }
});

test("重登队列满保留等待秒数并反馈队列建议", async () => {
  const f = await fixture({
    startStudio: async () => {
      throw Object.assign(new Error("任务队列已满，请稍后重试"), {
        status: 429,
        code: "queue_full",
        retryAfter: 2,
        retryable: true,
      });
    },
  });
  try {
    let error;
    try {
      await startRelogin({
        email: "queue-full@example.test",
        authMode: "email_otp",
      }, {
        fetchImpl: (url, init) => fetch(new URL(url, f.base), init),
        timeoutMs: 1000,
      });
      assert.fail("队列满应返回结构化错误");
    } catch (caught) {
      error = caught;
    }
    const failure = describeReloginFailure(error);
    assert.equal(error.code, "queue_full");
    assert.equal(error.retryable, true);
    assert.equal(failure.code, "queue_full");
    assert.match(failure.label, /队列已满/);
    assert.equal(failure.retryAfterSeconds, 2);
    assert.match(failure.suggestion, /2 秒/);
  } finally {
    await f.close();
  }
});
