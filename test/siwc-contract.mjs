import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeOAuthProfile,
  normalizeSIWCCallbackSession,
  validateSIWCCallbackResult,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_REQUIRED_SCOPES,
} from "../shared/siwc-contract.mjs";

const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const STATE = "state-0123456789";
const NONCE = "nonce-0123456789";
const CODE_CHALLENGE = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const HOST_UUID = "urn:uuid:123e4567-e89b-42d3-a456-426614174000";

test("SIWC profile defaults to codex and only accepts codex/siwc", () => {
  assert.equal(normalizeOAuthProfile(), "codex");
  assert.equal(normalizeOAuthProfile("SIWC"), "siwc");
  assert.equal(normalizeOAuthProfile("codex"), "codex");
  assert.throws(() => normalizeOAuthProfile("other"), /授权配置只能是 codex 或 siwc/);
});

test("normalizes official SIWC session and validates callback-only result", () => {
  const session = makeSession();
  const normalized = normalizeSIWCCallbackSession(session);
  assert.equal(normalized.client_id, SIWC_DYNAMIC_CLIENT_ID);
  assert.equal(normalized.redirect_uri, REDIRECT_URI);
  assert.equal(normalized.ext_agent_host_id, HOST_UUID);
  assert.deepEqual(normalized.scope.split(" "), SIWC_REQUIRED_SCOPES);

  const result = validateSIWCCallbackResult({
    type: "siwc-callback",
    version: 1,
    oauth_profile: "siwc",
    result_mode: "callback",
    session_id: "fixture-session-01",
    callback_url: callbackUrl({ clientId: "issued-client-01" }),
  }, normalized);
  assert.equal(result.callback_url, callbackUrl({ clientId: "issued-client-01" }));
  assert.equal(result.access_token, undefined);
  assert.equal(result.refresh_token, undefined);
  assert.equal(result.id_token, undefined);
});

test("rejects non-official authorize endpoints, malformed PKCE, redirect and duplicate parameters", () => {
  const cases = [
    ["https://evil.example/api/accounts/authorize", /SIWC authorization URL is not the official endpoint/],
    ["https://auth.openai.com/oauth/authorize", /SIWC authorization URL is not the official endpoint/],
    ["https://user:pass@auth.openai.com/api/accounts/authorize", /SIWC authorization URL is not the official endpoint/],
    ["https://auth.openai.com/api/accounts/authorize#fragment", /SIWC authorization URL is not the official endpoint/],
  ];
  for (const [origin, pattern] of cases) {
    assert.throws(() => normalizeSIWCCallbackSession({
      ...makeSession(),
      authorization_url: `${origin}?${queryFor().toString()}`,
    }), pattern);
  }

  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession(),
    redirect_uri: "http://localhost:1455/auth/callback",
  }), /SIWC redirect URI must be an explicit loopback URI/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession(),
    redirect_uri: "http://127.0.0.1:1455/other",
  }), /SIWC redirect URI must be an explicit loopback URI/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession({ resource: "https://api.openai.com/v2" }),
  }), /invalid resource/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession({ codeChallenge: "not-a-pkce-value" }),
  }), /SIWC code challenge must be a S256 base64url value/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession({ state: "short" }),
  }), /state and nonce are too short/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession({ extraQuery: [["state", STATE]] }),
  }), /duplicate parameters/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession({ clientId: "issued client" }),
  }), /client_id must be a URL-safe opaque identifier/);
  assert.throws(() => normalizeSIWCCallbackSession({
    ...makeSession(),
    authorization_url: `https://auth.openai.com/api/accounts/authorize?${queryFor({ hostId: "fixture-host-01" }).toString()}`,
  }), /ext_agent_host_id must be urn:uuid/);
  for (const hostId of [
    HOST_UUID,
    "urn:ietf:params:oauth:jwk-thumbprint:sha-256:abcdefghijklmnopqrstuvwx_yz0123456789abcdefghi",
    "did:key:z6MkfixtureHostKey123456789",
  ]) {
    assert.doesNotThrow(() => normalizeSIWCCallbackSession(makeSession({ hostId })));
  }
  assert.throws(() => normalizeSIWCCallbackSession(makeSession({ hostId: "urn:uuid:123e4567-e89b-12d3-a456-426614174000" })), /canonical UUIDv4/);
  assert.throws(() => normalizeSIWCCallbackSession(makeSession({ hostId: "did:web:example.com" })), /must be urn:uuid/);
  assert.throws(() => normalizeSIWCCallbackSession(makeSession({ clientId: SIWC_DYNAMIC_CLIENT_ID, agentNameHint: "" })), /agent_name_hint is invalid/);
  assert.throws(() => normalizeSIWCCallbackSession(makeSession({ clientId: SIWC_DYNAMIC_CLIENT_ID, agentNameHint: null })), /requires agent_name_hint/);
  assert.throws(() => normalizeSIWCCallbackSession(makeSession({
    clientId: "oaiapp_fixture",
    extraQuery: [["agent_name_hint", "Fixture Agent"]],
  })), /returning authorization must omit agent_name_hint/);
});

test("binds callback client_id and scope without requiring returning-client callback metadata", () => {
  const returning = normalizeSIWCCallbackSession(makeSession({ clientId: "issued-client-01" }));
  assert.doesNotThrow(() => validateSIWCCallbackResult({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: returning.session_id,
    callback_url: callbackUrl(),
  }, returning));
  assert.throws(() => validateSIWCCallbackResult({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: returning.session_id,
    callback_url: callbackUrl({ clientId: "another-client" }),
  }, returning), /client_id does not match/);

  const dynamic = normalizeSIWCCallbackSession(makeSession());
  assert.throws(() => validateSIWCCallbackResult({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: dynamic.session_id,
    callback_url: callbackUrl(),
  }, dynamic), /must contain the issued client_id/);
  assert.doesNotThrow(() => validateSIWCCallbackResult({
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: dynamic.session_id,
    callback_url: callbackUrl({ clientId: "issued-client-01", scope: "openid" }),
  }, dynamic));
});

test("loopback redirect rejects URL normalization aliases and empty query/fragment markers", () => {
  for (const redirectUri of [
    "http://2130706433:1455/auth/callback", "http://127.0.0.1:01455/auth/callback",
    "http://127.0.0.1:1455/auth/../auth/callback", `${REDIRECT_URI}?`, `${REDIRECT_URI}#`,
  ]) {
    assert.throws(() => normalizeSIWCCallbackSession(makeSession({ redirectUri })), {
      code: "SIWC_REDIRECT_INVALID",
    });
  }
});

test("callback verification derives binding fields from the complete authorization transaction", () => {
  const session = normalizeSIWCCallbackSession(makeSession({ clientId: "issued-client-01" }));
  const result = {
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: session.session_id, callback_url: callbackUrl({ clientId: "attacker-client" }),
  };
  assert.throws(() => validateSIWCCallbackResult(result, { ...session, client_id: "attacker-client" }), {
    code: "SIWC_CLIENT_ID_MISMATCH",
  });
  assert.throws(() => validateSIWCCallbackResult(result, {
    session_id: session.session_id, redirect_uri: REDIRECT_URI, state: STATE,
  }), { code: "SIWC_SESSION_INVALID" });
});

test("rejects cross-transaction, error, duplicate and token-bearing callback results", () => {
  const session = normalizeSIWCCallbackSession(makeSession());
  const base = {
    type: "siwc-callback", version: 1, oauth_profile: "siwc", result_mode: "callback",
    session_id: session.session_id,
  };
  assert.throws(() => validateSIWCCallbackResult({
    ...base,
    callback_url: callbackUrl({ state: "wrong-state-012345" , clientId: "issued-client-01" }),
  }, session), /state does not belong/);
  assert.throws(() => validateSIWCCallbackResult({
    ...base,
    callback_url: `${REDIRECT_URI}?error=access_denied&state=${encodeURIComponent(STATE)}`,
  }, session), /authorization returned an error/);
  assert.throws(() => validateSIWCCallbackResult({
    ...base,
    callback_url: `${REDIRECT_URI}?code=a&code=b&state=${encodeURIComponent(STATE)}&client_id=issued-client-01`,
  }, session), /duplicate parameters/);
  assert.throws(() => validateSIWCCallbackResult({
    ...base,
    access_token: "TOKEN",
    callback_url: callbackUrl({ clientId: "issued-client-01" }),
  }, session), /must not contain OAuth tokens/);
  assert.throws(() => validateSIWCCallbackResult({
    ...base,
    session_id: "another-session",
    callback_url: callbackUrl({ clientId: "issued-client-01" }),
  }, session), /belongs to another session/);
});

function makeSession(overrides = {}) {
  const values = {
    clientId: SIWC_DYNAMIC_CLIENT_ID,
    resource: "https://api.openai.com/v1",
    state: STATE,
    nonce: NONCE,
    codeChallenge: CODE_CHALLENGE,
    redirectUri: REDIRECT_URI,
    hostId: HOST_UUID,
    agentNameHint: "Fixture Agent",
    extraQuery: [],
    ...overrides,
  };
  const query = queryFor(values);
  return {
    session_id: "fixture-session-01",
    authorization_url: `https://auth.openai.com/api/accounts/authorize?${query}`,
    redirect_uri: values.redirectUri,
  };
}

function queryFor(values = {}) {
  const data = {
    clientId: SIWC_DYNAMIC_CLIENT_ID,
    resource: "https://api.openai.com/v1",
    state: STATE,
    nonce: NONCE,
    codeChallenge: CODE_CHALLENGE,
    redirectUri: REDIRECT_URI,
    hostId: HOST_UUID,
    agentNameHint: "Fixture Agent",
    extraQuery: [],
    ...values,
  };
  const query = new URLSearchParams({
    response_type: "code",
    client_id: data.clientId,
    resource: data.resource,
    scope: SIWC_REQUIRED_SCOPES.join(" "),
    redirect_uri: data.redirectUri,
    state: data.state,
    nonce: data.nonce,
    code_challenge: data.codeChallenge,
    code_challenge_method: "S256",
    ext_agent_host_id: data.hostId,
  });
  if (data.clientId === SIWC_DYNAMIC_CLIENT_ID && data.agentNameHint !== null && data.agentNameHint !== undefined) {
    query.set("agent_name_hint", data.agentNameHint);
  }
  for (const [key, value] of data.extraQuery || []) query.append(key, value);
  return query;
}

function callbackUrl({ state = STATE, clientId = "", scope = "" } = {}) {
  const query = new URLSearchParams({ code: "fixture-code", state });
  if (clientId) query.set("client_id", clientId);
  if (scope) query.set("scope", scope);
  return `${REDIRECT_URI}?${query}`;
}
