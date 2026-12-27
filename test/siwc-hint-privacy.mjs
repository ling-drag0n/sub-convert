import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeJob } from "../src/console/domain/job-policy.mjs";

const HINT = "fixture-id-token-hint-value";
const LOGIN = "fixture-login@example.test";
const CODE = "fixture-authorization-code";

test("SIWC redaction masks retained id_token_hint/login_hint and callback code in full URLs", () => {
  const job = siwcJob({
    siwcSession: {
      authorization_url: `https://auth.openai.com/api/accounts/authorize?id_token_hint=${encodeURIComponent(HINT)}&login_hint=${encodeURIComponent(LOGIN)}`,
    },
    siwcCallbackResult: {
      callback_url: `http://127.0.0.1:1455/auth/callback?code=${encodeURIComponent(CODE)}&state=fixture-state`,
    },
  });
  const output = sanitizeJob(job, [
    job.siwcSession.authorization_url,
    job.siwcCallbackResult.callback_url,
  ].join("\n"));
  assert.doesNotMatch(output, new RegExp(HINT));
  assert.doesNotMatch(output, new RegExp(LOGIN.replace(".", "\\.")));
  assert.doesNotMatch(output, new RegExp(CODE));
  assert.match(output, /<redacted>/);
});

test("SIWC redaction masks isolated decoded and URL-encoded hint/code values", () => {
  const encodedHint = encodeURIComponent(HINT);
  const encodedCode = encodeURIComponent(CODE);
  const job = siwcJob({
    siwcSession: { authorization_url: `https://auth.openai.com/api/accounts/authorize?id_token_hint=${encodedHint}` },
    siwcCallbackResult: { callback_url: `http://127.0.0.1:1455/auth/callback?code=${encodedCode}` },
  });
  const output = sanitizeJob(job, `hint=${HINT}\nencoded=${encodedHint}\ncode=${CODE}\nencoded_code=${encodedCode}`);
  assert.doesNotMatch(output, new RegExp(HINT));
  assert.doesNotMatch(output, new RegExp(encodedHint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(output, new RegExp(CODE));
  assert.doesNotMatch(output, new RegExp(encodedCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("ordinary text stays intact and Codex jobs do not use SIWC-only extracted values", () => {
  const codex = {
    authorizationProfile: "codex",
    siwcSession: { authorization_url: `https://auth.openai.com/api/accounts/authorize?id_token_hint=${HINT}` },
    siwcCallbackResult: { callback_url: `http://127.0.0.1:1455/auth/callback?code=${CODE}` },
  };
  const ordinary = "ordinary code word and fixture-id-token-hint-value are diagnostic text";
  assert.equal(sanitizeJob(codex, ordinary), ordinary);
  assert.equal(sanitizeJob(siwcJob(), "ordinary code word"), "ordinary code word");
});

test("malformed or oversized SIWC URLs are ignored without breaking sanitization", () => {
  const job = siwcJob({
    siwcSession: { authorization_url: "not a URL" },
    siwcCallbackResult: { callback_url: `https://example.test/?code=${"x".repeat(9000)}` },
  });
  assert.equal(sanitizeJob(job, "ordinary diagnostic"), "ordinary diagnostic");
});

function siwcJob(overrides = {}) {
  return {
    authorizationProfile: "siwc",
    password: "",
    totpSecret: "",
    ...overrides,
  };
}
