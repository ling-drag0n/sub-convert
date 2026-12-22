import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const projectRoot = path.resolve(import.meta.dirname, "..");

test("直达 OAuth：已有会话直接 callback，不访问 ChatGPT Web bootstrap", { timeout: 60_000 }, async () => {
  const fixture = await createFixtureServer();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-oauth-direct-"));
  try {
    const result = await runLogin(fixture, root, {
      scenario: "existing",
      email: "direct-existing@example.test",
    });
    assert.equal(result.code, 0, formatFailure(result));
    assert.equal(result.state.challengeStopped, false);
    assert.equal(result.state.tokenCalls, 1);
    assert.equal(result.state.requests.filter((item) => item.path.startsWith("/api/auth/")).length, 0);
    assert.deepEqual(result.state.requests.map((item) => item.path), [
      "/oauth/authorize",
      "/oauth/token",
    ]);
    assertDirectAuthorizeRequest(result.state, {
      email: "direct-existing@example.test",
      connection: "",
    });
    await assertOutput(result.outputPath, "direct-existing@example.test", "existing");
  } finally {
    await fixture.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("直达 OAuth：自定义 redirect_uri 在导航边界截获并保持原值换票", { timeout: 60_000 }, async () => {
  const fixture = await createFixtureServer();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-oauth-direct-redirect-"));
  const redirectUri = "https://callback.example.test/complete?fixture=1";
  try {
    const result = await runLogin(fixture, root, {
      scenario: "existing",
      email: "direct-custom-redirect@example.test",
      redirectUri,
    });
    assert.equal(result.code, 0, formatFailure(result));
    await assertOutput(result.outputPath, "direct-custom-redirect@example.test", "custom-redirect");
    const authorize = result.state.requests.find((item) => item.path === "/oauth/authorize");
    const token = result.state.requests.find((item) => item.path === "/oauth/token");
    assert.equal(authorize.query.redirect_uri, redirectUri);
    assert.equal(token.form?.redirect_uri, redirectUri);
    assert.equal(result.state.requests.some((item) => item.path === "/complete"), false);
  } finally {
    await fixture.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("直达 OAuth：同一事务支持密码、邮箱 OTP、TOTP MFA", { timeout: 60_000 }, async () => {
  for (const scenario of ["password", "email", "mfa"]) {
    const fixture = await createFixtureServer();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `sub-convert-oauth-direct-${scenario}-`));
    const email = `direct-${scenario}@example.test`;
    try {
      const result = await runLogin(fixture, root, {
        scenario,
        email,
        password: scenario === "email" ? "" : "fixture-password",
        totpSecret: scenario === "mfa" ? "JBSWY3DPEHPK3PXP" : "",
        input: scenario === "email" ? [{ pattern: /Email OTP/, value: "123456" }] : [],
      });
      assert.equal(result.code, 0, `${scenario}\n${formatFailure(result)}`);
      assert.equal(result.state.challengeStopped, false);
      assert.equal(result.state.tokenCalls, 1);
      assert.equal(result.state.requests.filter((item) => item.path.startsWith("/api/auth/")).length, 0);
      assertDirectAuthorizeRequest(result.state, {
        email,
        connection: scenario === "email" ? "" : "password",
      });
      assert.equal(result.state.requests.some((item) => item.path === "/oauth/authorize"), true);
      assert.equal(result.state.requests.some((item) => item.path === "/oauth/token"), true);
      if (scenario === "password") {
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/authorize/continue"), true);
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/password/verify"), true);
      }
      if (scenario === "email") {
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/email-otp/validate"), true);
      }
      if (scenario === "mfa") {
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/password/verify"), true);
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/mfa/issue_challenge"), true);
        assert.equal(result.state.requests.some((item) => item.path === "/api/accounts/mfa/verify"), true);
      }
      await assertOutput(result.outputPath, email, scenario);
    } finally {
      await fixture.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("直达 OAuth：安全挑战立即停止，不换票、不写成功输出", { timeout: 30_000 }, async () => {
  const fixture = await createFixtureServer();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-oauth-direct-challenge-"));
  try {
    const result = await runLogin(fixture, root, {
      scenario: "challenge",
      email: "direct-challenge@example.test",
    });
    assert.notEqual(result.code, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /security|安全验证|challenge/i);
    assert.equal(result.state.challengeStopped, true);
    assert.equal(result.state.tokenCalls, 0);
    assert.equal(result.state.requests.some((item) => item.path === "/oauth/token"), false);
    assert.equal(result.state.requests.filter((item) => item.path.startsWith("/api/auth/")).length, 0);
    assert.equal(await fileExists(result.outputPath), false);
    const checkpoint = JSON.parse(await fs.readFile(result.checkpointPath, "utf8"));
    assert.equal(checkpoint.stage, "oauth_authorizing");
    assert.equal(checkpoint.oauth?.redirectUri, `${fixture.baseUrl.replace("127.0.0.1", "localhost")}/auth/callback`);
    assert.doesNotMatch(JSON.stringify(checkpoint), /fixture-password|123456/);
  } finally {
    await fixture.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("直达 OAuth：oauth_auth checkpoint 恢复不重发 authorize、不重放认证", {
  timeout: 60_000,
}, async () => {
  const fixture = await createFixtureServer();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-oauth-direct-resume-"));
  const email = "direct-resume-email@example.test";
  try {
    const first = await runLogin(fixture, root, {
      scenario: "resume-email",
      email,
      password: "fixture-password",
      input: [{ pattern: /Email OTP/, value: "q" }],
    });
    assert.notEqual(first.code, 0, formatFailure(first));
    assert.equal(await fileExists(first.checkpointPath), true);
    const checkpoint = JSON.parse(await fs.readFile(first.checkpointPath, "utf8"));
    assert.equal(checkpoint.stage, "oauth_auth");
    assert.equal(checkpoint.email, email);
    assert.equal(typeof checkpoint.device_id, "string");
    assert.ok(checkpoint.oauth?.authState?.payload);
    assert.ok(checkpoint.oauth?.authState?.currentPageUrl);
    assert.doesNotMatch(JSON.stringify(checkpoint), /fixture-password|123456/);

    const authorizeCountBeforeResume = fixture.state.requests
      .filter((request) => request.path === "/oauth/authorize").length;
    const resumed = await runLogin(fixture, root, {
      scenario: "resume-email",
      email,
      password: "fixture-password",
      resumeCheckpoint: first.checkpointPath,
      input: [{ pattern: /Email OTP/, value: "123456" }],
    });
    assert.equal(resumed.code, 0, formatFailure(resumed));
    await assertOutput(resumed.outputPath, email, "resume-email");
    assert.equal(
      fixture.state.requests.filter((request) => request.path === "/oauth/authorize").length,
      authorizeCountBeforeResume,
      "恢复 oauth_auth checkpoint 不应重新 GET /oauth/authorize",
    );
    assert.equal(fixture.state.requests.filter((request) =>
      request.path === "/api/accounts/authorize/continue").length, 0);
    assert.equal(fixture.state.requests.filter((request) =>
      request.path === "/api/accounts/password/verify").length, 0);
    assert.equal(fixture.state.requests.filter((request) =>
      request.path === "/api/accounts/email-otp/validate").length, 1);
    assert.equal(fixture.state.tokenCalls, 1);
    assert.equal(await fileExists(first.checkpointPath), false);
  } finally {
    await fixture.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("直达 OAuth：identify 后直接 callback/workspace/MFA 不重放密码，错误 state 零换票", {
  timeout: 60_000,
}, async () => {
  const cases = [
    {
      scenario: "identify-callback",
      password: "fixture-password",
      expected: {
        identify: 1,
        password: 0,
        mfaIssue: 0,
        mfaVerify: 0,
        workspaceSelect: 0,
        token: 1,
      },
    },
    {
      scenario: "initial-email",
      password: "fixture-password",
      input: [{ pattern: /Email OTP/, value: "123456" }],
      expected: {
        identify: 0,
        password: 0,
        mfaIssue: 0,
        mfaVerify: 0,
        workspaceSelect: 0,
        token: 1,
      },
    },
    {
      scenario: "initial-password",
      password: "fixture-password",
      expected: {
        identify: 0,
        password: 1,
        mfaIssue: 0,
        mfaVerify: 0,
        workspaceSelect: 0,
        token: 1,
      },
    },
    {
      scenario: "identify-mfa",
      password: "fixture-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
      expected: {
        identify: 1,
        password: 0,
        mfaIssue: 1,
        mfaVerify: 1,
        workspaceSelect: 0,
        token: 1,
      },
    },
    {
      scenario: "workspace",
      password: "fixture-password",
      workspaceId: "workspace-target",
      expected: {
        identify: 1,
        password: 0,
        mfaIssue: 0,
        mfaVerify: 0,
        workspaceSelect: 1,
        token: 1,
      },
    },
    {
      scenario: "error-state",
      password: "",
      expected: {
        identify: 0,
        password: 0,
        mfaIssue: 0,
        mfaVerify: 0,
        workspaceSelect: 0,
        token: 0,
      },
      failure: true,
    },
  ];

  for (const item of cases) {
    const fixture = await createFixtureServer();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `sub-convert-oauth-direct-${item.scenario}-`));
    const email = `direct-${item.scenario}@example.test`;
    try {
      const result = await runLogin(fixture, root, {
        scenario: item.scenario,
        email,
        password: item.password,
        totpSecret: item.totpSecret || "",
        workspaceId: item.workspaceId || "",
        input: item.input || [],
      });
      if (item.failure) {
        assert.notEqual(result.code, 0, formatFailure(result));
        assert.match(`${result.stdout}\n${result.stderr}`, /state|回调|callback/i);
        assert.equal(await fileExists(result.outputPath), false);
      } else {
        assert.equal(result.code, 0, `${item.scenario}\n${formatFailure(result)}`);
        await assertOutput(result.outputPath, email, item.scenario);
      }
      assert.equal(result.state.requests.filter((request) =>
        request.path === "/api/accounts/authorize/continue").length, item.expected.identify);
      assert.equal(result.state.requests.filter((request) =>
        request.path === "/api/accounts/password/verify").length, item.expected.password);
      assert.equal(result.state.requests.filter((request) =>
        request.path === "/api/accounts/mfa/issue_challenge").length, item.expected.mfaIssue);
      assert.equal(result.state.requests.filter((request) =>
        request.path === "/api/accounts/mfa/verify").length, item.expected.mfaVerify);
      assert.equal(result.state.requests.filter((request) =>
        request.path === "/api/accounts/workspace/select").length, item.expected.workspaceSelect);
      assert.equal(result.state.tokenCalls, item.expected.token);
      assert.equal(result.state.requests.filter((request) =>
        request.path.startsWith("/api/auth/")).length, 0);
      if (item.scenario === "workspace") {
        const selections = result.state.requests.filter((request) =>
          request.path === "/api/accounts/workspace/select");
        assert.deepEqual(selections.map((request) => request.json?.workspace_id), ["workspace-target"]);
      }
    } finally {
      await fixture.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

async function runLogin(fixture, root, {
  scenario,
  email,
  password = "",
  totpSecret = "",
  workspaceId = "",
  resumeCheckpoint = "",
  redirectUri = "",
  input = [],
}) {
  const outputPath = path.join(root, "oauth-sub2api.json");
  const checkpointPath = path.join(root, "oauth-checkpoint.json");
  redirectUri ||= `${fixture.baseUrl.replace("127.0.0.1", "localhost")}/auth/callback`;
  const args = [
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--native-http",
    "--email", email,
    "--auth-base", fixture.baseUrl,
    "--chatgpt-base", fixture.baseUrl,
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--codex-redirect-uri", redirectUri,
    "--verbose",
    ...(workspaceId ? ["--workspace-id", workspaceId] : []),
    ...(resumeCheckpoint
      ? ["--resume-checkpoint", resumeCheckpoint]
      : ["--checkpoint", checkpointPath]),
  ];
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env: cleanEnvironment({
      CHATGPT_LOGIN_PASSWORD: password,
      CHATGPT_TOTP_SECRET: totpSecret,
      DIRECT_OAUTH_SCENARIO: scenario,
    }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let interactionTail = "";
  let inputIndex = 0;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout = `${stdout}${chunk}`.slice(-80_000);
    interactionTail = `${interactionTail}${chunk}`.slice(-8_000);
    const step = input[inputIndex];
    if (step?.pattern.test(interactionTail)) {
      child.stdin.write(`${step.value}\n`);
      inputIndex += 1;
      interactionTail = "";
    }
  });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-80_000); });
  if (!input.length) child.stdin.end();

  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  let timeoutId;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(null), 50_000);
  });
  let exit;
  try {
    exit = await Promise.race([exitPromise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
  if (!exit) {
    if (!child.killed) child.kill("SIGKILL");
    await exitPromise;
    throw new Error([
      `OAuth direct test timed out: ${scenario}`,
      `stdout:\n${redactFailureText(stdout, email)}`,
      `stderr:\n${redactFailureText(stderr, email)}`,
    ].join("\n"));
  }
  if (inputIndex >= input.length && !child.stdin.destroyed) child.stdin.end();
  return {
    ...exit,
    stdout,
    stderr,
    outputPath,
    checkpointPath,
    state: fixture.state,
  };
}

function redactFailureText(value, email = "") {
  let result = String(value || "");
  if (email) result = result.split(email).join("<redacted-email>");
  result = result
    .replace(/([?&](?:code|token|state|csrf|nonce|otp|email|phone|login_hint|device_id|ext-oai-did)=)[^&\s]*/gi, "$1<redacted>")
    .replace(/((?:access_token|refresh_token|id_token|password|secret)\s*[:=]\s*)["']?[^"',\s]+/gi, "$1<redacted>");
  return result.slice(-8_000);
}

function cleanEnvironment(overrides = {}) {
  const environment = { ...process.env, NODE_ENV: "test" };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("SUB_CONVERT_")) delete environment[key];
  }
  for (const key of [
    "CHATGPT_LOGIN_PASSWORD",
    "CHATGPT_TOTP_SECRET",
    "CHATGPT_NEW_PASSWORD",
    "CHATGPT_PROXY_URL",
    "TOSUB2_TLS_PROFILE",
  ]) delete environment[key];
  return {
    ...environment,
    TOSUB2_TEST_SENTINEL_TOKEN: "fixture-sentinel-token",
    TOSUB2_TEST_SENTINEL_SO_TOKEN: "fixture-sentinel-so-token",
    ...overrides,
  };
}

function assertDirectAuthorizeRequest(state, { email, connection }) {
  const request = state.requests.find((item) => item.path === "/oauth/authorize");
  assert.ok(request, "缺少 /oauth/authorize 请求");
  assert.equal(request.query.login_hint, email);
  assert.equal(request.query.connection || "", connection);
  assert.ok(request.query.device_id, "直达 OAuth 必须带 device_id");
  assert.ok(request.query.state, "直达 OAuth 必须带 state");
  assert.ok(request.query.code_challenge, "直达 OAuth 必须带 PKCE code_challenge");
}

async function assertOutput(outputPath, email, scenario) {
  const document = JSON.parse(await fs.readFile(outputPath, "utf8"));
  const account = document.accounts?.[0];
  assert.equal(document.type, "sub2api-data", scenario);
  assert.equal(account?.credentials?.email, email);
  assert.equal(account?.extra?.email, email);
    assert.equal(
      account?.credentials?.chatgpt_account_id,
      scenario === "workspace" ? "workspace-target" : `acct-${scenario}`,
    );
  assert.equal(decodeJwt(account.credentials.id_token).email, email);
}

function formatFailure(result) {
  return [
    `code=${result.code}`,
    result.signal ? `signal=${result.signal}` : "",
    result.stdout,
    result.stderr,
  ].filter(Boolean).join("\n");
}

function decodeJwt(token) {
  const [, payload] = String(token).split(".");
  assert.ok(payload, "id_token 缺少 payload");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function jwt(claims) {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function createFixtureServer() {
  const state = {
    requests: [],
    tokenCalls: 0,
    challengeStopped: false,
    transactions: new Map(),
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const cookies = parseCookies(req.headers.cookie || "");
    const transactionId = cookies.get("login_session") || url.searchParams.get("txn") || "";
    const body = await readBody(req);
    const transaction = state.transactions.get(transactionId) || null;
    const request = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      transactionId,
      email: transaction?.email || "",
      json: body ? parseJson(body) : null,
      form: req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")
        ? Object.fromEntries(new URLSearchParams(body)) : null,
    };
    state.requests.push(request);

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const email = url.searchParams.get("login_hint") || "";
      const scenario = email.split("@")[0].replace(/^direct-/, "");
      const id = `txn-${scenario}`;
      const item = {
        id,
        email,
        scenario,
        state: url.searchParams.get("state") || "",
        redirectUri: url.searchParams.get("redirect_uri") || "",
      };
      state.transactions.set(id, item);
      request.transactionId = id;
      request.email = email;
      request.scenario = scenario;
      if (scenario === "challenge") {
        state.challengeStopped = true;
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><title>Cloudflare challenge</title><body>Just a moment</body></html>");
        return;
      }
      if (["existing", "custom-redirect", "error-state"].includes(scenario)) {
        return finishTransaction(res, item);
      }
      res.setHeader("set-cookie", [`login_session=${id}; Path=/`]);
      if (scenario === "initial-email" || scenario === "resume-email") {
        return redirect(res, `/email-verification?txn=${encodeURIComponent(id)}`);
      }
      if (scenario === "initial-password") {
        return redirect(res, `/log-in/password?txn=${encodeURIComponent(id)}`);
      }
      return redirect(res, `/log-in?txn=${encodeURIComponent(id)}`);
    }

    if (req.method === "GET" && ["/log-in", "/log-in/password", "/email-verification"].includes(url.pathname)) {
      return sendHtml(res, 200, `<html><body>${url.pathname}</body></html>`);
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/authorize/continue") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      const scenario = transaction.scenario;
      if (scenario === "identify-callback") return finishPayload(transaction);
      if (scenario === "identify-mfa") return sendJson(res, 200, mfaPayload(transaction));
      if (scenario === "workspace") return sendJson(res, 200, workspacePayload(transaction));
      if (scenario === "initial-email") return sendJson(res, 200, {
        page: { type: "email_verification" },
        continue_url: `${baseUrlFor(req)}/email-verification?txn=${transaction.id}`,
      });
      if (scenario === "email") return sendJson(res, 200, {
        page: { type: "email_verification" },
        continue_url: `${baseUrlFor(req)}/email-verification?txn=${transaction.id}`,
      });
      if (scenario === "mfa") return sendJson(res, 200, {
        page: { type: "password" },
        continue_url: `${baseUrlFor(req)}/log-in/password?txn=${transaction.id}`,
      });
      return sendJson(res, 200, {
        page: { type: "password" },
        continue_url: `${baseUrlFor(req)}/log-in/password?txn=${transaction.id}`,
      });
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/password/verify") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      const form = parseJson(body);
      if (form.password !== "fixture-password") {
        return sendJson(res, 401, { error: { code: "invalid_password", message: "invalid password" } });
      }
      if (transaction.scenario === "mfa") {
        return sendJson(res, 200, mfaPayload(transaction));
      }
      return finishPayload(transaction);
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/workspace/select") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      assert.equal(request.json?.workspace_id, "workspace-target");
      return finishPayload(transaction);
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/mfa/issue_challenge") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      return sendJson(res, 200, mfaPayload(transaction));
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/mfa/verify") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      const form = parseJson(body);
      assert.match(String(form.code || ""), /^\d{6}$/, "MFA fixture 收到非 6 位验证码");
      return finishPayload(transaction);
    }

    if (req.method === "POST" && url.pathname === "/api/accounts/email-otp/validate") {
      if (!transaction) return sendJson(res, 409, { error: { code: "invalid_state" } });
      const form = parseJson(body);
      if (form.code !== "123456") {
        return sendJson(res, 400, { error: { code: "wrong_email_otp_code", message: "wrong code" } });
      }
      return finishPayload(transaction);
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("grant_type"), "authorization_code");
      const entry = [...state.transactions.values()].find((item) =>
        item.state === state.transactions.get(transactionId)?.state
        || item.redirectUri === form.get("redirect_uri"),
      );
      const code = form.get("code") || "";
      const scenario = code.replace(/^code-/, "");
      const email = entry?.email || `direct-${scenario}@example.test`;
      state.tokenCalls += 1;
      const accountId = scenario === "workspace" ? "workspace-target" : `acct-${scenario}`;
      const token = jwt({
        email,
        sub: `user-${scenario}`,
        "https://api.openai.com/auth": {
          chatgpt_account_id: accountId,
          user_id: `user-${scenario}`,
        },
      });
      request.email = email;
      return sendJson(res, 200, {
        access_token: token,
        refresh_token: `refresh-${scenario}`,
        id_token: token,
      });
    }

    return sendJson(res, 404, { error: `not found: ${req.method} ${url.pathname}` });

    function finishTransaction(response, item) {
      response.setHeader("set-cookie", [`login_session=${item.id}; Path=/`]);
      return redirect(response, callbackUrl(item));
    }

    function finishPayload(item) {
      return sendJson(res, 200, {
        continue_url: callbackUrl(item),
        "oai-client-auth-session": { email_verified: true },
      });
    }

    function workspacePayload(item) {
      return {
        continue_url: `${baseUrlFor(req)}/workspace?txn=${item.id}`,
        "oai-client-auth-session": {
          workspaces: [
            { id: "workspace-target", name: "Fixture Target", kind: "team" },
            { id: "workspace-other", name: "Fixture Other", kind: "organization" },
          ],
        },
      };
    }

    function mfaPayload(item) {
      return {
        page: { type: "mfa_challenge" },
        continue_url: `${baseUrlFor(req)}/mfa-challenge/totp-1`,
        mfa_factors: [{ factor_type: "totp", id: "totp-1" }],
      };
    }

    function callbackUrl(item) {
      const value = new URL(item.redirectUri);
      value.searchParams.set("code", `code-${item.scenario}`);
      value.searchParams.set(
        "state",
        item.scenario === "error-state" ? "fixture-wrong-state" : item.state,
      );
      return value.toString();
    }

    function baseUrlFor(request) {
      return `http://${request.headers.host}`;
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    state,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function parseCookies(value) {
  const cookies = new Map();
  for (const part of String(value || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
}

function parseJson(value) {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

function sendHtml(res, status, body) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(body);
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
