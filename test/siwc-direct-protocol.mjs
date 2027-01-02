import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { authenticateLoginPage, ProtocolClient } from "../src/protocol-login.mjs";
import { runSIWCCallbackLogin } from "../src/siwc-login.mjs";
import { SIWC_REQUIRED_SCOPES } from "../shared/siwc-contract.mjs";

const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const STATE = "state-0123456789";
const NONCE = "nonce-0123456789";
const CODE_CHALLENGE = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

test("SIWC direct protocol completes callback-only output without token exchange or Codex authorize", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-direct-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const client = mockClient(calls, {
    finalUrl: callbackUrl({ clientId: "issued-client-01" }),
  });
  try {
    const result = await runSIWCCallbackLogin(client, {
      session: makeSession(),
      authBase: "https://auth.openai.com",
      outputPath,
      password: "PASSWORD",
      totpSecret: "TOTP",
    });
    const saved = JSON.parse(await fs.readFile(outputPath, "utf8"));
    assert.deepEqual(saved, result);
    assert.equal(saved.type, "siwc-callback");
    assert.equal(saved.result_mode, "callback");
    assert.match(saved.callback_url, /code=fixture-code/);
    assert.equal(Object.keys(saved).some((key) => /token/i.test(key)), false);
    assert.equal(calls.some((call) => call.url.includes("/oauth/token")), false);
    assert.equal(calls.some((call) => call.url.includes("/oauth/authorize")), false);
    assert.equal(calls[0].url.startsWith("https://auth.openai.com/api/accounts/authorize?"), true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("real ProtocolClient and login helper use a local transport and stop at callback-only boundary", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-local-transport-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const callback = callbackUrl({ clientId: "issued-client-01" });
  let callbackTarget = callback;
  const session = makeSession();
  const transport = {
    enabled: true,
    identityProfile: "chrome131",
    async generateSentinelTokens() {
      return { token: "fixture-sentinel" };
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      calls.push({ method: options.method || "GET", url: parsed.href });
      if (parsed.pathname === "/api/accounts/authorize" && options.method === "GET") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://auth.openai.com/log-in" },
        });
      }
      if (parsed.pathname === "/log-in" && options.method === "GET") {
        return new Response("<html><title>Login</title></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (parsed.pathname === "/api/accounts/authorize/continue" && options.method === "POST") {
        return new Response(JSON.stringify({ continue_url: "https://auth.openai.com/log-in/password" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (parsed.pathname === "/api/accounts/password/verify" && options.method === "POST") {
        const body = JSON.parse(options.body);
        assert.equal(body.password, "PASSWORD");
        return new Response(JSON.stringify({
          page: {
            type: "mfa_challenge",
            payload: { url: "https://auth.openai.com/mfa-challenge/factor-01" },
          },
          factors: [{ type: "totp", id: "factor-01" }],
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (parsed.pathname === "/api/accounts/mfa/issue_challenge" && options.method === "POST") {
        const body = JSON.parse(options.body);
        assert.deepEqual(body, { type: "totp", id: "factor-01", force_fresh_challenge: false });
        return new Response(JSON.stringify({ issued: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (parsed.pathname === "/api/accounts/mfa/verify" && options.method === "POST") {
        const body = JSON.parse(options.body);
        assert.equal(body.type, "totp");
        assert.equal(body.id, "factor-01");
        assert.match(body.code, /^\d{6}$/);
        return new Response(JSON.stringify({ continue_url: callbackTarget }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected local fixture request: ${options.method || "GET"} ${url}`);
    },
  };
  try {
    const client = new ProtocolClient({ transport, deviceId: "fixture-device-01" });
    const result = await runSIWCCallbackLogin(client, {
      session,
      authBase: "https://auth.openai.com",
      chatgptBase: "https://auth.openai.com",
      email: "fixture@example.com",
      password: "PASSWORD",
      totpSecret: "JBSWY3DPEHPK3PXP",
      outputPath,
      authenticateLoginPageFn: authenticateLoginPage,
    });
    assert.equal(result.callback_url, callback);
    assert.equal(calls.some((call) => call.url.includes("/oauth/token")), false);
    assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "POST", "POST", "POST", "POST"]);
    assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).type, "siwc-callback");
    callbackTarget = "https://unexpected.example/auth/callback?code=fixture-code";
    const rejectedOutput = path.join(directory, "rejected.json");
    await assert.rejects(() => runSIWCCallbackLogin(
      new ProtocolClient({ transport, deviceId: "fixture-device-02" }), {
        session, authBase: "https://auth.openai.com", chatgptBase: "https://auth.openai.com",
        email: "fixture@example.com", password: "PASSWORD", totpSecret: "JBSWY3DPEHPK3PXP",
        outputPath: rejectedOutput, authenticateLoginPageFn: authenticateLoginPage,
      },
    ), { code: "SIWC_CALLBACK_INVALID" });
    assert.equal(calls.some((call) => new URL(call.url).hostname === "unexpected.example"), false);
    await assert.rejects(fs.stat(rejectedOutput), { code: "ENOENT" });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("SIWC defaults to the first upstream workspace before completing consent", () =>
  assertSIWCWorkspaceConsent("", "workspace-01"));

test("SIWC honors an explicit non-first workspace before completing consent", () =>
  assertSIWCWorkspaceConsent("workspace-02", "workspace-02"));

async function assertSIWCWorkspaceConsent(requestedWorkspaceId, expectedWorkspaceId) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-consent-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const session = makeSession();
  const callback = callbackUrl({ clientId: "issued-client-01" });
  const transport = {
    enabled: true,
    identityProfile: "chrome146",
    async generateSentinelTokens({ flow }) {
      return { token: `fixture-sentinel-${flow}` };
    },
    async fetch(url, options = {}) {
      const parsed = new URL(url);
      const method = options.method || "GET";
      calls.push({ method, path: parsed.pathname, url: parsed.href, body: options.body || "" });
      if (parsed.pathname === "/api/accounts/authorize" && method === "GET") {
        return new Response(null, { status: 302, headers: { location: "https://auth.openai.com/log-in" } });
      }
      if (parsed.pathname === "/log-in" && method === "GET") {
        return new Response("<html><body>Login</body></html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (parsed.pathname === "/api/accounts/authorize/continue" && method === "POST") {
        return new Response(JSON.stringify({ continue_url: "https://auth.openai.com/log-in/password" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/accounts/password/verify" && method === "POST") {
        return new Response(JSON.stringify({ page: { type: "mfa_challenge", payload: { url: "https://auth.openai.com/mfa-challenge/factor-01" } }, factors: [{ type: "totp", id: "factor-01" }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/accounts/mfa/issue_challenge" && method === "POST") {
        return new Response(JSON.stringify({ issued: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/accounts/mfa/verify" && method === "POST") {
        return new Response(JSON.stringify({
          continue_url: "https://auth.openai.com/workspace",
          page: { type: "workspace", payload: { workspaces: [
            { id: "workspace-01", name: "Fixture Personal", kind: "personal" },
            { id: "workspace-02", name: "Fixture Organization", kind: "organization" },
          ] } },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/accounts/workspace/select" && method === "POST") {
        assert.equal(options.headers?.get("openai-sentinel-token"), "fixture-sentinel-authorize_continue");
        assert.deepEqual(JSON.parse(options.body), { workspace_id: expectedWorkspaceId });
        return new Response(JSON.stringify({
          continue_url: "https://auth.openai.com/sign-in-with-chatgpt/consent",
          page: { type: "sign_in_with_chatgpt_consent" },
          "oai-client-auth-session": {
            session_id: "authsess-fixture",
            pending_agent_registration: { agent_name_hint: "Fixture Agent" },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/sign-in-with-chatgpt/consent" && method === "GET") {
        return new Response("<html><body>Consent</body></html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (parsed.pathname === "/api/accounts/client_auth_session_dump" && method === "GET") {
        assert.equal(options.headers?.get("openai-sentinel-token"), "fixture-sentinel-authorize_continue");
        return new Response(JSON.stringify({ client_auth_session: { session_id: "authsess-fixture", pending_agent_registration: { agent_name_hint: "Fixture Agent" } } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/api/accounts/dynamic-agent-clients/consent/grant" && method === "POST") {
        assert.equal(options.headers?.get("openai-sentinel-token"), "fixture-sentinel-authorize_continue");
        const body = JSON.parse(options.body);
        assert.deepEqual(body, { auth_session_id: "authsess-fixture", agent_name: "Fixture Agent" });
        return new Response(JSON.stringify({ continue_url: callback }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected local consent fixture request: ${method} ${url}`);
    },
  };
  try {
    const result = await runSIWCCallbackLogin(new ProtocolClient({ transport, deviceId: "fixture-device-01", requestedWorkspaceId }), {
      session, authBase: "https://auth.openai.com", chatgptBase: "https://auth.openai.com",
      email: "fixture@example.com", password: "PASSWORD", totpSecret: "JBSWY3DPEHPK3PXP",
      outputPath, authenticateLoginPageFn: authenticateLoginPage,
    });
    assert.equal(result.callback_url, callback);
    assert.equal(calls.some((call) => call.path === "/api/accounts/dynamic-agent-clients/consent/grant"), true);
    assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).type, "siwc-callback");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test("SIWC reuses the login helper seam for password plus TOTP and still emits callback-only result", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-auth-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const authCalls = [];
  const client = mockClient(calls, {
    finalUrl: "https://auth.openai.com/log-in",
    last: { text: "Login" },
  });
  try {
    await runSIWCCallbackLogin(client, {
      session: makeSession(),
      authBase: "https://auth.openai.com",
      outputPath,
      email: "fixture@example.com",
      password: "PASSWORD",
      totpSecret: "TOTP",
      authenticateLoginPageFn: async (loginClient, options) => {
        authCalls.push({ loginClient, password: options.password, totpSecret: options.totpSecret });
        return { continuation: { finalUrl: callbackUrl({ clientId: "issued-client-01" }) } };
      },
    });
    assert.equal(authCalls.length, 1);
    assert.equal(authCalls[0].password, "PASSWORD");
    assert.equal(authCalls[0].totpSecret, "TOTP");
    assert.equal(calls.some((call) => call.url.includes("/oauth/token")), false);
    assert.equal(await fs.stat(outputPath).then(() => true), true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("SIWC does not treat interaction words inside the login page bundle as a visible challenge", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-login-bundle-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const client = mockClient(calls, {
    finalUrl: "https://auth.openai.com/log-in",
    last: {
      text: "<html><script>const consent = 'challenge';</script><body>Login</body></html>",
    },
  });
  let helperCalls = 0;
  try {
    const result = await runSIWCCallbackLogin(client, {
      session: makeSession(),
      authBase: "https://auth.openai.com",
      outputPath,
      email: "fixture@example.com",
      password: "PASSWORD",
      totpSecret: "TOTP",
      authenticateLoginPageFn: async () => {
        helperCalls += 1;
        return { continuation: { finalUrl: callbackUrl({ clientId: "issued-client-01" }) } };
      },
    });
    assert.equal(helperCalls, 1);
    assert.equal(result.type, "siwc-callback");
    assert.equal(await fs.stat(outputPath).then(() => true), true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("SIWC does not mistake login-page consent copy for browser interaction", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-login-copy-"));
  const outputPath = path.join(directory, "callback.json");
  const calls = [];
  const client = mockClient(calls, {
    finalUrl: "https://auth.openai.com/log-in",
    last: { text: "Sign in. By continuing, you agree to the consent and terms." },
  });
  try {
    let helperCalled = false;
    await runSIWCCallbackLogin(client, {
      session: makeSession(),
      authBase: "https://auth.openai.com",
      outputPath,
      email: "fixture@example.com",
      password: "PASSWORD",
      authenticateLoginPageFn: async () => {
        helperCalled = true;
        return { continuation: { finalUrl: callbackUrl({ clientId: "issued-client-01" }) } };
      },
    });
    assert.equal(helperCalled, true);
    assert.equal(await fs.stat(outputPath).then(() => true), true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("consent and account selection stop at SIWC_INTERACTION_REQUIRED", async () => {
  const client = mockClient([], {
    finalUrl: "https://auth.openai.com/choose-an-account",
    last: { text: "Choose an account" },
  });
  await assert.rejects(
    () => runSIWCCallbackLogin(client, { session: makeSession(), authBase: "https://auth.openai.com" }),
    (error) => error.code === "SIWC_INTERACTION_REQUIRED" && error.message === "SIWC_INTERACTION_REQUIRED",
  );
});

test("headless SIWC never waits for a password or OTP prompt", async () => {
  const client = mockClient([], { finalUrl: "https://auth.openai.com/log-in", last: { text: "Login" } });
  await assert.rejects(() => runSIWCCallbackLogin(client, {
    session: makeSession(),
    rl: { question() { throw new Error("caller readline must not receive prompts"); } },
    authenticateLoginPageFn: async (_client, options) => {
      await options.rl.question("Additional verification");
    },
  }), { code: "SIWC_INTERACTION_REQUIRED" });
});

test("callback scope is only metadata; the server decides granted permission after exchange", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "siwc-scope-"));
  try {
    const client = mockClient([], { finalUrl: `${callbackUrl({ clientId: "issued-client-01" })}&scope=openid+email` });
    const result = await runSIWCCallbackLogin(client, { session: makeSession(), outputPath: path.join(directory, "callback.json") });
    assert.equal(result.type, "siwc-callback");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("rejects wrong state, wrong redirect, error callback and auth-base mismatch", async () => {
  for (const finalUrl of [
    callbackUrl({ state: "wrong-state-012345", clientId: "issued-client-01" }),
    "http://127.0.0.1:1456/auth/callback?code=fixture-code&state=state-0123456789&client_id=issued-client-01",
    `${REDIRECT_URI}?error=access_denied&state=${encodeURIComponent(STATE)}`,
  ]) {
    const client = mockClient([], { finalUrl });
    await assert.rejects(
      () => runSIWCCallbackLogin(client, { session: makeSession(), authBase: "https://auth.openai.com" }),
      /SIWC_(STATE_MISMATCH|CALLBACK_INVALID|AUTHORIZATION_FAILED|CLIENT_ID_INVALID)/,
    );
  }
  await assert.rejects(
    () => runSIWCCallbackLogin(mockClient([], { finalUrl: callbackUrl({ clientId: "issued-client-01" }) }), {
      session: makeSession(),
      authBase: "https://evil.example",
    }),
    (error) => error.code === "SIWC_AUTH_BASE_MISMATCH",
  );
  await assert.rejects(
    () => runSIWCCallbackLogin(mockClient([], { finalUrl: callbackUrl({ clientId: "issued-client-01" }) }), {
      session: makeSession(),
      authBase: "https://auth.openai.com",
      chatgptBase: "https://evil.example",
    }),
    (error) => error.code === "SIWC_CHATGPT_BASE_MISMATCH",
  );
});

function mockClient(calls, response) {
  return {
    deviceId: "fixture-device-01",
    jar: { value: () => "fixture-device-01" },
    setDeviceId(value) { this.deviceId = value; },
    async follow(url, options = {}) {
      calls.push({ method: "follow", url });
      if (url.includes("/oauth/token") || url.includes("/oauth/authorize")) {
        throw new Error("unexpected OAuth token or Codex authorize request");
      }
      options.stopAt?.(response.finalUrl, { status: 302 });
      return { finalUrl: response.finalUrl, last: response.last || null };
    },
    async request(method, url) {
      calls.push({ method, url });
      if (url.includes("/oauth/token")) throw new Error("unexpected token exchange");
      return { res: { status: 200 }, text: "" };
    },
  };
}

function makeSession() {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "dynamic_agent_client",
    resource: "https://api.openai.com/v1",
    scope: SIWC_REQUIRED_SCOPES.join(" "),
    redirect_uri: REDIRECT_URI,
    state: STATE,
    nonce: NONCE,
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
  });
  query.set("agent_name_hint", "Fixture Agent");
  return {
    session_id: "fixture-session-01",
    authorization_url: `https://auth.openai.com/api/accounts/authorize?${query}`,
    redirect_uri: REDIRECT_URI,
  };
}

function callbackUrl({ state = STATE, clientId = "" } = {}) {
  const query = new URLSearchParams({ code: "fixture-code", state });
  if (clientId) query.set("client_id", clientId);
  return `${REDIRECT_URI}?${query}`;
}
