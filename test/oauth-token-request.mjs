import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { requestOAuthTokenResponse } from "../src/oauth-token-request.mjs";

test("OAuth 换票超时覆盖响应体读取，且不会自动重放 POST", { timeout: 5_000 }, async () => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"access_token":"');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(requestOAuthTokenResponse({
      url: `http://127.0.0.1:${server.address().port}/oauth/token`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=fixture",
      timeoutMs: 100,
    }), { code: "OAUTH_TOKEN_TIMEOUT" });
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("正常响应保留状态和正文，显式关闭传输层重试", async () => {
  let calls = 0;
  const result = await requestOAuthTokenResponse({
    url: "http://127.0.0.1/oauth/token",
    headers: { accept: "application/json" },
    body: "fixture",
    transport: {
      async fetch(_url, options) {
        calls += 1;
        assert.equal(options.retryRiskControl, false);
        assert.ok(options.signal instanceof AbortSignal);
        return new Response('{"fixture":true}', { status: 201 });
      },
    },
  });
  assert.equal(result.res.status, 201);
  assert.equal(result.text, '{"fixture":true}');
  assert.equal(calls, 1);
});

test("非超时错误按原样传播", async () => {
  const failure = Object.assign(new Error("fixture-network-failure"), { code: "ECONNRESET" });
  await assert.rejects(requestOAuthTokenResponse({
    url: "http://127.0.0.1/oauth/token",
    transport: { fetch: async () => { throw failure; } },
  }), (error) => error === failure);
});
