import assert from "node:assert/strict";
import test from "node:test";

import { redactSensitive } from "../src/redact.mjs";

const REDACTED = "<redacted>";

test("redacts quoted JSON credential fields without changing their keys", () => {
  const payload = JSON.stringify({
    email: "alice@example.test",
    password: "fixture-password-123",
    access_token: "fixture-access-token",
    refresh_token: "fixture-refresh-token",
    id_token: "fixture-id-token",
    mfa_code: "fixture-mfa-code",
    otp: "fixture-otp",
    "2fa_key": "fixture-2fa-key",
    totp_secret: "fixture-totp-secret",
    mail_api_key: "fixture-mail-api-key",
    mail_auth_token: "fixture-mail-auth-token",
    api_key: "fixture-api-key",
    authorization: "Bearer fixture-authorization-token",
  });

  const redacted = redactSensitive(payload);

  for (const secret of [
    "fixture-password-123",
    "fixture-access-token",
    "fixture-refresh-token",
    "fixture-id-token",
    "fixture-mfa-code",
    "fixture-otp",
    "fixture-2fa-key",
    "fixture-totp-secret",
    "fixture-mail-api-key",
    "fixture-mail-auth-token",
    "fixture-api-key",
    "fixture-authorization-token",
  ]) {
    assert.equal(redacted.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.match(redacted, /"password":"<redacted>"/);
  assert.match(redacted, /"access_token":"<redacted>"/);
  assert.match(redacted, /"refresh_token":"<redacted>"/);
  assert.match(redacted, /"id_token":"<redacted>"/);
  assert.match(redacted, /"authorization":"<redacted>"/);
  assert.match(redacted, /"email":"alice@example\.test"/);
});

test("redacts JWT, bearer, sk keys, and otpauth URIs", () => {
  const jwt =
    "eyJhbGciOiJub25lIn0.eyJzdWIiOiJmaXh0dXJlIn0.fixture-signature-12345";
  const text = [
    `jwt=${jwt}`,
    "Authorization: Bearer fixture-bearer-token-123",
    "api key sk-fixture-secret-123",
    "otpauth://totp/Fixture%3Aalice%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Fixture",
  ].join("\n");

  const redacted = redactSensitive(text);

  assert.equal(redacted.includes(jwt), false);
  assert.equal(redacted.includes("fixture-bearer-token-123"), false);
  assert.equal(redacted.includes("sk-fixture-secret-123"), false);
  assert.equal(redacted.includes("otpauth://"), false);
  assert.equal(redacted.includes("JBSWY3DPEHPK3PXP"), false);
  assert.match(redacted, /Bearer <redacted>/);
});

test("redacts authentication query parameters while preserving safe parameters", () => {
  const url = [
    "https://example.test/callback",
    "?code=fixture-code",
    "&state=fixture-state",
    "&csrf=fixture-csrf",
    "&nonce=fixture-nonce",
    "&otp=123456",
    "&login_hint=alice%40example.test",
    "&auth_page=fixture-page&auth_session_logging_id=fixture-session",
    "&device_id=fixture-device&ext-oai-did=fixture-did",
    "&code_challenge=fixture-challenge",
    "&token=fixture-token",
    "&safe=value",
  ].join("");

  const redacted = redactSensitive(url);

  for (const secret of [
    "fixture-code",
    "fixture-state",
    "fixture-csrf",
    "fixture-nonce",
    "123456",
    "alice%40example.test",
    "fixture-page", "fixture-session", "fixture-device", "fixture-did",
    "fixture-challenge",
    "fixture-token",
  ]) {
    assert.equal(redacted.includes(secret), false, `query secret leaked: ${secret}`);
  }
  assert.match(redacted, /[?&]code=<redacted>/);
  assert.match(redacted, /[?&]safe=value/);
});

test("replaces known sensitive values longest-first", () => {
  const redacted = redactSensitive(
    "short=fixture-overlap-longer fixture-overlap and fixture-unique",
    {
      sensitiveValues: [
        "fixture-overlap",
        "fixture-overlap-longer",
        "fixture-unique",
      ],
    },
  );

  assert.equal(redacted.includes("fixture-overlap-longer"), false);
  assert.equal(redacted.includes("fixture-overlap"), false);
  assert.equal(redacted.includes("fixture-unique"), false);
  assert.equal(redacted, "short=<redacted> <redacted> and <redacted>");
});

test("does not redact ordinary email, HTTP status, error_code, diagnostics, or job IDs", () => {
  const message =
    "alice@example.test HTTP 401 error_code=E_AUTH diagnostic code=E401 job_id=job_fixture_123";

  assert.equal(redactSensitive(message), message);
});

test("is idempotent and handles null and non-string values deterministically", () => {
  const input = [
    "password=fixture-password",
    "Bearer fixture-bearer-token",
    "https://example.test/callback?code=fixture-code",
  ].join(" | ");
  const redacted = redactSensitive(input, {
    sensitiveValues: ["fixture-password", "fixture-bearer-token", "fixture-code"],
  });

  assert.equal(redactSensitive(redacted), redacted);
  assert.equal(redactSensitive(null), "null");
  assert.equal(redactSensitive(undefined), "undefined");
  assert.equal(redactSensitive(401), "401");
});

test("redacts repeated values and ignores an existing placeholder", () => {
  const redacted = redactSensitive(
    "token=fixture-repeat fixture-repeat <redacted> token=fixture-repeat",
    { sensitiveValues: ["fixture-repeat", "<redacted>"] },
  );

  assert.equal(redacted, "token=<redacted> <redacted> <redacted> token=<redacted>");
  assert.equal(redactSensitive(redacted), redacted);
});
