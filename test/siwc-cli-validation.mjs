import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const ENTRY = path.join(ROOT, "src", "protocol-login.mjs");

test("CLI rejects missing and unknown profile/result-mode arguments before networking", async () => {
  for (const args of [
    ["--oauth-profile"], ["--oauth-profile="], ["--oauth-profile", "unknown"],
    ["--result-mode"], ["--result-mode="], ["--result-mode", "unknown"],
  ]) {
    const result = await runCli(args, {
      SUB_CONVERT_SIWC_SESSION: undefined,
      SUB_CONVERT_OAUTH_PROFILE: undefined,
      SUB_CONVERT_RESULT_MODE: undefined,
    });
    assert.equal(result.code, 1, args.join(" "));
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /authorization started|Auth page|prepareProxy/);
  }
});

test("SIWC CLI rejects a missing session before preparing a proxy or making HTTP requests", async () => {
  let requestCount = 0;
  const server = http.createServer(() => { requestCount += 1; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const result = await runCli([
      "--oauth-profile", "siwc",
      "--result-mode", "callback",
      "--proxy", `http://127.0.0.1:${address.port}`,
      "--tls-profile", "chrome",
    ], { SUB_CONVERT_SIWC_SESSION: undefined });
    assert.equal(result.code, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /SIWC_SESSION_REQUIRED/);
    assert.equal(requestCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("SIWC CLI rejects malformed session JSON without constructing an upstream flow", async () => {
  const result = await runCli([
    "--oauth-profile=siwc",
    "--result-mode=callback",
  ], { SUB_CONVERT_SIWC_SESSION: "{not-json" });
  assert.equal(result.code, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /SIWC_SESSION_INVALID/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /authorization started|prepareProxy/i);
});

test("SIWC CLI rejects token result mode before reading credentials", async () => {
  const result = await runCli([
    "--oauth-profile", "siwc",
    "--result-mode", "token",
  ], { SUB_CONVERT_SIWC_SESSION: undefined });
  assert.equal(result.code, 1);
  assert.match(`${result.stdout}\n${result.stderr}`, /SIWC requires --result-mode callback/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /SIWC_SESSION_REQUIRED/);
});

test("SIWC CLI rejects an authorization-base override before proxy preparation", async () => {
  let requestCount = 0;
  const server = http.createServer(() => { requestCount += 1; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const result = await runCli([
      "--oauth-profile", "siwc",
      "--result-mode", "callback",
      "--auth-base", "https://evil.example",
      "--proxy", `http://127.0.0.1:${address.port}`,
      "--tls-profile", "chrome131",
    ], { SUB_CONVERT_SIWC_SESSION: JSON.stringify(makeSession()) });
    assert.equal(result.code, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /SIWC_AUTH_BASE_MISMATCH/);
    assert.equal(requestCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function runCli(args, overrides = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...overrides };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
    }
    const child = spawn(process.execPath, [ENTRY, ...args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function makeSession() {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: "dynamic_agent_client",
    resource: "https://api.openai.com/v1",
    scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    redirect_uri: "http://127.0.0.1:1455/auth/callback",
    state: "state-0123456789",
    nonce: "nonce-0123456789",
    code_challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    code_challenge_method: "S256",
    ext_agent_host_id: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
  });
  query.set("agent_name_hint", "Fixture Agent");
  return {
    session_id: "fixture-session-01",
    authorization_url: `https://auth.openai.com/api/accounts/authorize?${query}`,
    redirect_uri: "http://127.0.0.1:1455/auth/callback",
  };
}
