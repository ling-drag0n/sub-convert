import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createProtocolObserver } from "../src/console/application/protocol-observer.mjs";
import { createStudioCompat } from "../src/studio-compat.mjs";
import { SIWC_REQUIRED_SCOPES } from "../shared/siwc-contract.mjs";

test("protocol observer records SIWC interaction_required and never requests proxy recovery", async () => {
  const calls = { proxyRisk: 0, terminate: 0, save: 0, mailStop: 0, smsRelease: 0 };
  const observer = createProtocolObserver({
    persistence: { saveMetadata: async () => { calls.save += 1; } },
    mail: { poll: async () => {}, stop: () => { calls.mailStop += 1; } },
    sms: { poll: () => {}, release: () => { calls.smsRelease += 1; }, stop: () => {}, complete: () => {} },
    auxiliary: { loadTotp: async () => {} },
    onProxyRisk: async () => { calls.proxyRisk += 1; },
    onRefreshInvalid: async () => {},
    onSubmit: async () => {},
    onTerminate: async () => { calls.terminate += 1; },
  });
  const job = {
    status: "starting", prompt: "", lastError: null, runMode: "full", authorizationProfile: "siwc",
    parserTail: "", logs: "", password: "PASSWORD", mailApiUrl: null, mailPollToken: null,
    currentPhone: null, phoneError: null, smsStatus: "idle", smsOrderId: null, smsNumber: null,
    totpSecret: "TOTP", authAutomationAttempt: {
      requirements: { password: false, emailOtp: false, mfa: false },
      automatic: { password: false, emailOtp: false, mfa: false },
      manual: { password: false, emailOtp: false, mfa: false },
    },
  };

  observer.consume(job, "[error] SIWC_INTERACTION_REQUIRED\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(job.status, "failed");
  assert.equal(job.siwcStatus, "interaction_required");
  assert.equal(job.verificationFailure, "interaction_required");
  assert.equal(job.lastError, "SIWC 授权需要用户完成浏览器同意或额外验证");
  assert.equal(calls.proxyRisk, 0);
  assert.equal(calls.terminate, 1);
  assert.equal(calls.mailStop, 1);
  assert.equal(calls.smsRelease, 1);
  assert.equal(calls.save, 1);
});

test("the same marker on a Codex job keeps the existing failure path", async () => {
  let proxyRisk = 0;
  const observer = createProtocolObserver({
    persistence: { saveMetadata: async () => {} },
    mail: { poll: async () => {}, stop: () => {} },
    sms: { poll: () => {}, release: () => {}, stop: () => {}, complete: () => {} },
    auxiliary: { loadTotp: async () => {} },
    onProxyRisk: async () => { proxyRisk += 1; },
    onRefreshInvalid: async () => {}, onSubmit: async () => {}, onTerminate: async () => {},
  });
  const job = {
    status: "starting", prompt: "", lastError: null, runMode: "full", authorizationProfile: "codex",
    parserTail: "", logs: "", password: "", mailApiUrl: null, mailPollToken: null,
    currentPhone: null, phoneError: null, smsStatus: "idle", smsOrderId: null, smsNumber: null,
    totpSecret: "", authAutomationAttempt: {
      requirements: { password: false, emailOtp: false, mfa: false },
      automatic: { password: false, emailOtp: false, mfa: false },
      manual: { password: false, emailOtp: false, mfa: false },
    },
  };
  observer.consume(job, "[error] SIWC_INTERACTION_REQUIRED\n");
  assert.equal(job.siwcStatus, undefined);
  assert.equal(job.verificationFailure, undefined);
  assert.equal(job.status, "failed");
  assert.equal(proxyRisk, 0);
});

test("Studio returns fixed interaction_required instead of relogin_failed or callback_ready", async (t) => {
  const compat = createStudioCompat({
    readJson: async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
    sendJson: (res, status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    },
    withEmailJobLock: (_email, fn) => fn(),
    startStudio: async () => ({
      id: "fixture-siwc-job",
      operationId: "fixture-operation",
      scope: "fixture-scope",
      authorizationMode: "oauth",
      authorizationProfile: "siwc",
      status: "failed",
      siwcStatus: "interaction_required",
      verificationFailure: "interaction_required",
      lastError: "SIWC 授权需要用户完成浏览器同意或额外验证",
      prompt: "SIWC 授权需要完成浏览器同意或额外验证",
      resultSaved: false,
    }),
    submitJobInput: async () => {},
    cancelJob: async () => "canceled",
    publicJob: () => ({}),
    network: { capabilities: () => ({}) },
    access: { require: () => {} },
    pollIntervalMs: 1,
    maxWaitMs: 1_000,
  });
  t.after(() => compat.close());

  const server = http.createServer((req, res) => {
    compat.handle(req, res, new URL(req.url, "http://127.0.0.1"), { scope: "fixture-scope" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/relogin`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-studio-client": "fixture-client-0000000000001",
    },
    body: JSON.stringify({
      action: "start",
      email: "siwc-interaction@example.test",
      auth_mode: "password",
      password: "PASSWORD",
      oauth_profile: "siwc",
      authorization_mode: "oauth",
      result_mode: "callback",
      oauth_session: makeSIWCSession(),
    }),
  });
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  const result = lines.at(-1).payload;
  assert.equal(response.status, 200);
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "interaction_required");
  assert.notEqual(result.error.code, "relogin_failed");
  assert.notEqual(result.status, "callback_ready");
});

function makeSIWCSession() {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "dynamic_agent_client",
    agent_name_hint: "Fixture Agent",
    resource: "https://api.openai.com/v1",
    scope: SIWC_REQUIRED_SCOPES.join(" "),
    redirect_uri: "http://127.0.0.1:1455/auth/callback",
    state: "state-0123456789",
    nonce: "nonce-0123456789",
    code_challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
  });
  return {
    session_id: "fixture-siwc-session",
    authorization_url: `https://auth.openai.com/api/accounts/authorize?${query}`,
    redirect_uri: "http://127.0.0.1:1455/auth/callback",
  };
}
