import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const projectRoot = path.resolve(import.meta.dirname, "..");

test("真实 CLI 子进程：混合 WEB/OAuth/RT 24 任务并发且状态隔离", { timeout: 60_000 }, async (t) => {
  const fixture = await createFixtureServer();
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-protocol-concurrency-"));
  const tasks = [];
  const taskKinds = ["oauth", "web", "refresh"];

  try {
    for (let index = 0; index < 24; index += 1) {
      const kind = taskKinds[index % taskKinds.length];
      const email = `concurrency-${String(index + 1).padStart(2, "0")}@example.test`;
      const taskRoot = path.join(tempRoot, kind, String(index + 1));
      await fs.mkdir(taskRoot, { recursive: true });
      tasks.push(await createTask({ kind, email, taskRoot, baseUrl: fixture.baseUrl }));
    }
    assert.equal(new Set(tasks.map((task) => task.outPath)).size, 24);
    assert.equal(new Set(tasks.map((task) => task.sub2apiPath)).size, 24);
    assert.equal(new Set(tasks.map((task) => task.checkpointPath)).size, 24);

    const startedAt = performance.now();
    const { results, maxActive } = await runWithConcurrency(tasks, 8, t.signal);
    const wallClockMs = performance.now() - startedAt;
    const durations = results.map((result) => result.durationMs).sort((a, b) => a - b);
    const p50 = percentile(durations, 0.50);
    const p95 = percentile(durations, 0.95);
    const failures = results.filter((result) => result.code !== 0);

    console.log(JSON.stringify({
      test: "protocol-concurrency",
      tasks: tasks.length,
      concurrency_limit: 8,
      actual_active_peak: maxActive,
      wall_clock_ms: Math.round(wallClockMs),
      p50_ms: Math.round(p50),
      p95_ms: Math.round(p95),
      errors: failures.length,
    }));

    assert.equal(failures.length, 0, formatFailures(failures));
    assert.equal(results.length, 24);
    assert.equal(maxActive, 8, "并发调度器没有实际拉起 8 个同时运行的 CLI 子进程");

    for (const task of tasks) {
      const result = results.find((item) => item.task.id === task.id);
      assert.ok(result, `缺少任务结果：${task.id}`);
      if (task.kind === "oauth") await assertOAuthResult(task, result);
      if (task.kind === "web") await assertWebResult(task, result);
      if (task.kind === "refresh") await assertRefreshResult(task, result);
    }

    assertProtocolRequests(fixture.requests, tasks);
    assertSessionIsolation(fixture.sessions);
    assertOAuthStateIsolation(fixture.oauthStates);
  } finally {
    await fixture.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

async function createTask({ kind, email, taskRoot, baseUrl }) {
  const outPath = path.join(taskRoot, `${kind}-session.json`);
  const sub2apiPath = path.join(taskRoot, `${kind}-sub2api.json`);
  const checkpointPath = path.join(taskRoot, `${kind}-checkpoint.json`);
  const sourcePath = path.join(taskRoot, "refresh-source.json");
  const args = [
    "--native-http",
    "--email", email,
    "--auth-base", baseUrl,
    "--chatgpt-base", baseUrl,
    "--checkpoint", checkpointPath,
  ];

  if (kind === "oauth") {
    args.push(
      "--output-mode", "sub2api",
      "--out", outPath,
      "--sub2api-out", sub2apiPath,
    );
  } else if (kind === "web") {
    args.push(
      "--authorization-mode", "web",
      "--out", outPath,
      "--sub2api-out", sub2apiPath,
    );
  } else if (kind === "refresh") {
    const accountId = `acct-${email.split("@")[0]}`;
    const refreshToken = `fixture-refresh-${email.split("@")[0]}`;
    const idToken = jwt({
      email,
      sub: `user-${email.split("@")[0]}`,
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        user_id: `user-${email.split("@")[0]}`,
      },
    });
    await fs.writeFile(sourcePath, `${JSON.stringify({
      type: "sub2api-data",
      version: 1,
      proxies: [],
      accounts: [{
        name: email,
        platform: "openai",
        type: "oauth",
        credentials: {
          email,
          access_token: `fixture-access-old-${email}`,
          refresh_token: refreshToken,
          id_token: idToken,
          chatgpt_account_id: accountId,
        },
        extra: {
          email,
          account_id: accountId,
          chatgpt_account_id: accountId,
          client_id: "fixture-client-id",
        },
      }],
    }, null, 2)}\n`, "utf8");
    args.splice(
      args.indexOf("--chatgpt-base"),
      2,
      "--chatgpt-base", "",
    );
    args.push(
      "--out", outPath,
      "--refresh-sub2api", sourcePath,
      "--sub2api-out", sub2apiPath,
    );
  } else {
    throw new Error(`unknown task kind: ${kind}`);
  }

  return {
    id: `${kind}:${email}`,
    kind,
    email,
    outPath,
    sub2apiPath,
    resultPath: kind === "web" ? outPath : sub2apiPath,
    checkpointPath,
    sourcePath: kind === "refresh" ? sourcePath : null,
    args,
  };
}

async function runWithConcurrency(tasks, limit, signal) {
  let next = 0;
  let active = 0;
  let maxActive = 0;
  const results = new Array(tasks.length);

  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      const task = tasks[index];
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        results[index] = await runTask(task, signal);
      } finally {
        active -= 1;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return { results, maxActive };
}

async function runTask(task, signal) {
  signal.throwIfAborted();
  const environment = cleanEnvironment();
  const startedAt = performance.now();
  const child = spawn(process.execPath, [
    path.join(projectRoot, "src", "protocol-login.mjs"),
    ...task.args,
  ], {
    cwd: projectRoot,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    signal,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-80_000); });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-80_000); });

  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
  }).finally(() => clearTimeout(timeout));
  return {
    task,
    ...result,
    stdout,
    stderr,
    durationMs: performance.now() - startedAt,
  };
}

function cleanEnvironment() {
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
    "SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID",
    "SUB_CONVERT_ENVIRONMENT_PROFILE_ID",
    "SUB_CONVERT_PROXY_ID",
    "SUB_CONVERT_PROXY_SID",
    "SUB_CONVERT_PROXY_URL",
  ]) {
    delete environment[key];
  }
  return environment;
}

async function assertOAuthResult(task, result) {
  const document = JSON.parse(await fs.readFile(task.resultPath, "utf8"));
  const account = document.accounts?.[0];
  assert.equal(document.type, "sub2api-data");
  assert.equal(account?.credentials?.email, task.email);
  assert.equal(account?.extra?.email, task.email);
  assert.equal(account?.credentials?.chatgpt_account_id, `acct-${task.email.split("@")[0]}`);
  const claims = decodeJwt(account.credentials.id_token);
  assert.equal(claims.email, task.email);
  assert.equal(
    claims["https://api.openai.com/auth"]?.chatgpt_account_id,
    account.credentials.chatgpt_account_id,
  );
  assert.equal(await fileExists(task.checkpointPath), false, "OAuth 完成后不应残留一次性 checkpoint");
  assert.equal(await fileExists(task.outPath), false, "OAuth 子任务不应写入 WEB session 输出");
}

async function assertWebResult(task, result) {
  const document = JSON.parse(await fs.readFile(task.resultPath, "utf8"));
  assert.equal(document.type, "chatgpt-web-session");
  assert.equal(document.authorization_mode, "web");
  assert.equal(document.credentials?.email, task.email);
  assert.equal(document.session?.user?.email, task.email);
  assert.equal(document.credentials?.access_token, `web-token-${task.email.split("@")[0]}`);
  assert.equal(await fileExists(task.checkpointPath), false, "WEB 完成后不应残留 checkpoint");
  assert.equal(await fileExists(task.sub2apiPath), false, "WEB 子任务不应写入 OAuth sub2api 输出");
}

async function assertRefreshResult(task, result) {
  const document = JSON.parse(await fs.readFile(task.resultPath, "utf8"));
  const account = document.accounts?.[0];
  assert.equal(document.type, "sub2api-data");
  assert.equal(account?.credentials?.email, task.email);
  assert.equal(account?.extra?.email, task.email);
  assert.equal(account?.credentials?.chatgpt_account_id, `acct-${task.email.split("@")[0]}`);
  assert.equal(account?.credentials?.access_token, `refresh-access-${task.email.split("@")[0]}`);
  const claims = decodeJwt(account.credentials.id_token);
  assert.equal(claims.email, task.email);
  assert.equal(await fileExists(task.checkpointPath), false, "RT refresh 不应创建 WEB/OAuth checkpoint");
  assert.equal(await fileExists(task.outPath), false, "RT refresh 不应写入 WEB session 输出");
}

function assertProtocolRequests(requests, tasks) {
  const taskByEmail = new Map(tasks.map((task) => [task.email, task]));
  const webRequests = requests.filter((request) => request.kind === "web");
  const oauthRequests = requests.filter((request) => request.kind === "oauth");
  const refreshRequests = requests.filter((request) => request.kind === "refresh");
  assert.equal(webRequests.filter((request) => request.path === "/oauth/token").length, 0);
  assert.equal(webRequests.filter((request) => request.path === "/oauth/authorize").length, 0);
  assert.equal(webRequests.filter((request) => request.path.startsWith("/api/accounts/")).length, 0);
  assert.equal(refreshRequests.filter((request) => request.path.startsWith("/api/auth/")).length, 0);
  assert.equal(refreshRequests.filter((request) => request.path === "/oauth/authorize").length, 0);
  assert.equal(oauthRequests.filter((request) => request.path === "/oauth/token").length, 8);
  assert.equal(oauthRequests.filter((request) => request.path === "/oauth/authorize").length, 8);
  assert.equal(oauthRequests.filter((request) => request.path.startsWith("/api/auth/")).length, 0);
  assert.equal(refreshRequests.filter((request) => request.path === "/oauth/token").length, 8);
  assert.equal(webRequests.filter((request) => request.path === "/api/auth/session").length, 8);
  assert.equal(requests.filter((request) => request.path === "/api/auth/providers").length, 8);
  assert.equal(requests.filter((request) => request.path === "/api/auth/csrf").length, 8);
  assert.equal(requests.filter((request) => request.path === "/api/auth/signin/openai").length, 8);
  assert.equal(requests.filter((request) => request.path === "/api/auth/session").length, 8);
  assert.equal(requests.filter((request) => request.path.startsWith("/api/accounts/")).length, 0);

  for (const request of requests) {
    if (request.email) {
      assert.ok(taskByEmail.has(request.email), `fixture 收到未知邮箱：${request.email}`);
    }
  }
}

function assertSessionIsolation(sessions) {
  assert.equal(sessions.size, 16, "WEB/OAuth 任务应各创建一个独立的 session cookie");
  for (const [sessionId, session] of sessions) {
    assert.equal(session.emails.size, 1, `Cookie session ${sessionId} 绑定了多个邮箱`);
    assert.equal(session.requests.every((request) => request.email === session.email), true);
  }
}

function assertOAuthStateIsolation(oauthStates) {
  assert.equal(oauthStates.length, 8);
  for (const state of oauthStates) {
    assert.equal(state.callbackState, state.state, `OAuth state 串线：${state.email}`);
    assert.equal(state.codeEmail, state.email, `OAuth code 串线：${state.email}`);
  }
}

function formatFailures(failures) {
  return failures.map((result) => [
    `${result.task.kind}/${result.task.email}`,
    `code=${result.code}`,
    result.signal ? `signal=${result.signal}` : "",
    result.stdout,
    result.stderr,
  ].filter(Boolean).join("\n")).join("\n\n");
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  return values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * ratio) - 1))];
}

function jwt(claims) {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

function decodeJwt(token) {
  const [, payload] = String(token).split(".");
  assert.ok(payload, "fixture JWT 缺少 payload");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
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
  const sessions = new Map();
  const oauthStates = [];
  const requests = [];
  const codes = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const cookies = parseCookies(req.headers.cookie || "");
    const sessionId = cookies.get("__Secure-next-auth.session-token") || "";
    const currentSession = sessions.get(sessionId) || null;
    const body = await readBody(req);
    const request = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      sessionId,
      email: currentSession?.email || "",
      kind: currentSession?.kind || "",
    };
    requests.push(request);
    await delay(25);

    if (req.method === "GET" && url.pathname === "/") {
      setCookies(res, [
        "__Host-next-auth.csrf-token=csrf-bootstrap; Path=/",
      ]);
      return sendHtml(res, 200, "<html><body>fixture</body></html>");
    }

    if (req.method === "GET" && url.pathname === "/api/auth/providers") {
      return sendJson(res, 200, { openai: { id: "openai", type: "oauth" } });
    }

    if (req.method === "GET" && url.pathname === "/api/auth/csrf") {
      setCookies(res, [
        "__Host-next-auth.csrf-token=csrf-token; Path=/",
      ]);
      return sendJson(res, 200, { csrfToken: "csrf-token" });
    }

    if (req.method === "POST" && url.pathname === "/api/auth/signin/openai") {
      const email = url.searchParams.get("login_hint") || "";
      assert.match(email, /^[^@]+@example\.test$/, "signin 请求缺少 login_hint");
      const id = `session-${email.split("@")[0]}-${Math.random().toString(36).slice(2)}`;
      sessions.set(id, {
        id,
        email,
        kind: "web",
        emails: new Set([email]),
        requests: [],
      });
      return sendJson(res, 200, {
        url: `${baseUrlFor(req)}/__web-complete?sid=${encodeURIComponent(id)}`,
      });
    }

    if (req.method === "GET" && url.pathname === "/__web-complete") {
      const id = url.searchParams.get("sid") || "";
      const session = sessions.get(id);
      if (!session) return sendJson(res, 404, { error: "unknown session" });
      setCookies(res, [
        `__Secure-next-auth.session-token=${encodeURIComponent(id)}; Path=/`,
      ]);
      return redirect(res, "/");
    }

    if (req.method === "GET" && url.pathname === "/api/auth/session") {
      const session = sessions.get(sessionId);
      if (!session) return sendJson(res, 401, { error: "no session" });
      session.requests.push(request);
      return sendJson(res, 200, {
        user: { email: session.email },
        accessToken: `web-token-${session.email.split("@")[0]}`,
        account_id: `acct-${session.email.split("@")[0]}`,
        expires: "2099-01-01T00:00:00.000Z",
      });
    }

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const email = url.searchParams.get("login_hint") || "";
      assert.match(email, /^[^@]+@example\.test$/, "OAuth authorize 请求缺少 login_hint");
      const id = `session-${email.split("@")[0]}-${Math.random().toString(36).slice(2)}`;
      const session = {
        id,
        email,
        kind: "oauth",
        emails: new Set([email]),
        requests: [],
      };
      sessions.set(id, session);
      request.sessionId = id;
      request.email = email;
      session.kind = "oauth";
      request.kind = "oauth";
      session.requests.push(request);
      const state = url.searchParams.get("state") || "";
      const code = `code-${email.split("@")[0]}-${Math.random().toString(36).slice(2)}`;
      const redirectUri = url.searchParams.get("redirect_uri") || "http://localhost:1455/auth/callback";
      codes.set(code, { email, state, redirectUri });
      oauthStates.push({
        email,
        state,
        code,
        codeEmail: email,
        callbackState: state,
      });
      return redirect(res, `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const code = form.get("code") || "";
        const entry = codes.get(code);
        if (!entry) return sendJson(res, 400, { error: "invalid_grant" });
        codes.delete(code);
        const expectedRedirectUri = entry.redirectUri;
        if (form.get("redirect_uri") !== expectedRedirectUri) {
          return sendJson(res, 400, { error: "redirect_uri_mismatch" });
        }
        const email = entry.email;
        const accountId = `acct-${email.split("@")[0]}`;
        const token = jwt({
          email,
          sub: `user-${email.split("@")[0]}`,
          "https://api.openai.com/auth": {
            chatgpt_account_id: accountId,
            user_id: `user-${email.split("@")[0]}`,
          },
        });
        request.email = email;
        request.kind = "oauth";
        return sendJson(res, 200, {
          access_token: token,
          refresh_token: `refresh-${email.split("@")[0]}`,
          id_token: token,
        });
      }
      if (form.get("grant_type") === "refresh_token") {
        const refreshToken = form.get("refresh_token") || "";
        const match = /^fixture-refresh-(.+)$/.exec(refreshToken);
        if (!match) return sendJson(res, 400, { error: "invalid_refresh_token" });
        const email = `${match[1]}@example.test`;
        const accountId = `acct-${match[1]}`;
        const token = jwt({
          email,
          sub: `user-${match[1]}`,
          "https://api.openai.com/auth": {
            chatgpt_account_id: accountId,
            user_id: `user-${match[1]}`,
          },
        });
        request.email = email;
        request.kind = "refresh";
        return sendJson(res, 200, {
          access_token: `refresh-access-${match[1]}`,
          refresh_token: `refresh-next-${match[1]}`,
          id_token: token,
        });
      }
      return sendJson(res, 400, { error: "unsupported_grant_type" });
    }

    return sendJson(res, 404, { error: `not found: ${req.method} ${url.pathname}` });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const close = async () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { baseUrl, requests, sessions, oauthStates, close };

  function baseUrlFor(request) {
    return `http://${request.headers.host}`;
  }
}

function parseCookies(value) {
  const cookies = new Map();
  for (const part of String(value || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
}

function setCookies(res, cookies) {
  res.setHeader("set-cookie", cookies);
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
