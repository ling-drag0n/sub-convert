import assert from "node:assert/strict";
import test from "node:test";

import { buildWebSessionResult } from "../src/web-session-result.mjs";
import {
  createPromotionClient,
  MAX_RESPONSE_BYTES,
  PROMOTION_URL,
} from "../src/console/infrastructure/promotion-client.mjs";

const proxyTemplate = "http://sid-{sid}:pass@proxy.example:8080";

test("优惠客户端使用临时代理环境发送一次固定 GET，并过滤 Cookie", async () => {
  const calls = [];
  const transportState = [];
  const client = createPromotionClient({
    timeoutMs: 1000,
    createTransport: (options) => {
      transportState.push(options);
      return new FakeTransport({
        calls,
        response: jsonResponse({ accounts: { accounts: {} } }),
      });
    },
  });

  const result = await client.check(makeBundle({
    cookies: [
      { name: "session", value: "chatgpt-value", domain: ".chatgpt.com", path: "/" },
      { name: "session", value: "longest-path-value", domain: ".chatgpt.com", path: "/backend-api" },
      { name: "Session", value: "case-sensitive-value", domain: ".chatgpt.com", path: "/" },
      { name: "expired", value: "gone", domain: "chatgpt.com", path: "/", expires: 1 },
      { name: "wrong-path", value: "gone", domain: "chatgpt.com", path: "/other" },
      { name: "wrong-domain", value: "gone", domain: "example.com", path: "/" },
      { name: "wrong-subdomain", value: "gone", domain: "evil.chatgpt.com", path: "/" },
      { name: "wrong-openai", value: "gone", domain: "auth.openai.com", path: "/" },
      { name: "public-suffix", value: "gone", domain: ".com", path: "/" },
      { name: "bad", value: "line\r\nbreak", domain: "chatgpt.com", path: "/" },
    ],
  }), { proxyUrl: proxyTemplate, profile: "chrome146" });

  assert.deepEqual(result, { accounts: { accounts: {} } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].type, "configure");
  assert.match(calls[0].proxy, /^http:\/\/sid-[0-9a-f]{16}:pass@proxy\.example:8080\/$/);
  assert.equal(calls[1].type, "request");
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].url, PROMOTION_URL);
  assert.equal(calls[1].options.redirect, "manual");
  assert.equal(calls[1].options.retryRiskControl, false);
  assert.equal(calls[1].options.headers.authorization, "Bearer AT-SECRET");
  assert.equal(
    calls[1].options.headers.cookie,
    "session=longest-path-value; Session=case-sensitive-value",
  );
  assert.equal(calls[1].options.headers["chatgpt-account-id"], undefined);
  assert.equal(calls[1].options.headers["oai-device-id"], "device-fixture");
  assert.equal(transportState.length, 1);
  assert.equal(transportState[0].cloudflareSolver, false);
  assert.equal(transportState[0].sameProxyRiskRetries, 0);
  assert.match(transportState[0].attemptId, /^[0-9a-f-]{36}$/);
  await client.close();
});

test("401、403、安全验证、429、5xx 和跳转均返回脱敏错误", async (t) => {
  const cases = [
    [401, "promotion_auth_expired"],
    [403, "promotion_security_challenge"],
    [429, "promotion_rate_limited"],
    [503, "promotion_upstream_error"],
    [302, "promotion_redirect"],
  ];
  for (const [status, code] of cases) {
    await t.test(String(status), async () => {
      const client = createPromotionClient({
        createTransport: () => new FakeTransport({ response: jsonResponse({}, status) }),
      });
      await assert.rejects(
        client.check(makeBundle(), { profile: "chrome146" }),
        (error) => error.code === code
          && !String(error.message).includes("AT-SECRET")
          && !String(error.message).includes("proxy-password"),
      );
      await client.close();
    });
  }
});

test("非 JSON、超大响应和 HTML 安全验证不被当成成功", async () => {
  for (const response of [
    {
      headers: { "content-type": "text/plain" },
      body: "not-json",
      code: "promotion_invalid_response",
    },
    {
      headers: { "content-type": "application/json" },
      body: "x".repeat(MAX_RESPONSE_BYTES + 1),
      code: "promotion_invalid_response",
    },
    {
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<html><title>Just a moment</title><div id=\"cf-challenge\"></div></html>",
      code: "promotion_security_challenge",
    },
  ]) {
    const client = createPromotionClient({
      createTransport: () => new FakeTransport({ response }),
    });
    await assert.rejects(client.check(makeBundle(), { profile: "chrome146" }), { code: response.code });
    await client.close();
  }
});

test("configure 或 request 超时会关闭 transport", async () => {
  for (const mode of ["configure", "request"]) {
    const state = { closed: 0 };
    const client = createPromotionClient({
      timeoutMs: 10,
      createTransport: () => new FakeTransport({ mode, state }),
    });
    await assert.rejects(
      client.check(makeBundle(), { profile: "chrome146" }),
      { code: "promotion_timeout" },
    );
    assert.equal(state.closed, 1);
    await client.close();
  }
});

test("外部取消会结束检查，close 会等待清理并可重复调用", async () => {
  const state = { closed: 0 };
  const client = createPromotionClient({
    createTransport: () => new FakeTransport({ mode: "request", state }),
  });
  const controller = new AbortController();
  const operation = client.check(makeBundle(), {
    profile: "chrome146",
    signal: controller.signal,
  });
  await eventually(() => state.requestStarted === true);
  controller.abort();
  await assert.rejects(operation, { name: "AbortError" });
  assert.equal(state.closed, 1);
  const first = client.close();
  const second = client.close();
  assert.strictEqual(first, second);
  await first;
});

test("access token 含空白或 CRLF 时不进入 Authorization", async () => {
  for (const accessToken of ["AT SECRET", "AT-SECRET\r\nInjected: yes"]) {
    let created = false;
    const client = createPromotionClient({
      createTransport: () => {
        created = true;
        return new FakeTransport();
      },
    });
    await assert.rejects(
      client.check(makeBundle({ accessToken }), { profile: "chrome146" }),
      { code: "promotion_auth_expired", status: 502 },
    );
    assert.equal(created, false);
    await client.close();
  }
});

function makeBundle({ cookies, accessToken = "AT-SECRET" } = {}) {
  return buildWebSessionResult({
    session: {
      user: { email: "promotion@example.test" },
      accessToken,
    },
    cookies: cookies || [
      { name: "session", value: "fixture", domain: "chatgpt.com", path: "/" },
    ],
    web: { deviceId: "device-fixture" },
    workspaces: [],
  });
}

function jsonResponse(value, status = 200) {
  return {
    status,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => JSON.stringify(value),
  };
}

class FakeTransport {
  constructor({ calls = [], response = jsonResponse({}), mode = "", state = {} } = {}) {
    this.calls = calls;
    this.response = response;
    this.mode = mode;
    this.state = state;
  }

  async configure(proxy) {
    this.calls.push({ type: "configure", proxy });
    if (this.mode === "configure") await new Promise(() => {});
  }

  async request(method, url, options) {
    this.calls.push({ type: "request", method, url, options });
    this.state.requestStarted = true;
    if (this.mode === "request") await new Promise(() => {});
    return this.response;
  }

  async close() {
    this.state.closed = (this.state.closed || 0) + 1;
  }
}

async function eventually(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("fixture wait timed out");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
