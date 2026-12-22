import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { requestOAuthTokenResponse } from "../src/oauth-token-request.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const protocolScript = path.join(projectRoot, "src", "protocol-login.mjs");

test("单次 refresh 轮换成功，失败时保留旧输出", { timeout: 15_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-single-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));

  const email = "refresh-single@example.test";
  const sourcePath = path.join(directory, "source.json");
  const outputPath = path.join(directory, "output.json");
  await fs.writeFile(sourcePath, JSON.stringify(createExport({
    email,
    accountId: "acct-refresh-single",
    refreshToken: "RT-0",
  }), null, 2));

  const fixture = await startTokenFixture(({ refreshToken }) => {
    if (refreshToken !== "RT-0") return invalidGrant();
    return tokenResponse({
      email,
      accountId: "acct-refresh-single",
      accessToken: "AT-1",
      refreshToken: "RT-1",
    });
  });
  t.after(() => fixture.close());

  const first = await runRefresh(fixture.baseUrl, sourcePath, outputPath, email);
  assert.equal(first.code, 0, `${first.output}\n${first.errorOutput}`);
  const refreshed = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assert.equal(refreshed.accounts[0].credentials.access_token, "AT-1");
  assert.equal(refreshed.accounts[0].credentials.refresh_token, "RT-1");
  assert.equal(refreshed.accounts[0].credentials.email, email);
  assert.equal(refreshed.accounts[0].extra.chatgpt_account_id, "acct-refresh-single");
  assert.equal(fixture.state.requests.length, 1);

  const previous = await fs.readFile(outputPath, "utf8");
  const failedFixture = await startTokenFixture(() => invalidGrant());
  t.after(() => failedFixture.close());
  const failed = await runRefresh(failedFixture.baseUrl, sourcePath, outputPath, email);
  assert.notEqual(failed.code, 0, `${failed.output}\n${failed.errorOutput}`);
  assert.match(`${failed.output}\n${failed.errorOutput}`, /REFRESH_TOKEN_INVALID/);
  assert.equal(await fs.readFile(outputPath, "utf8"), previous);
});

test("同一 RT 并发只发一次刷新请求，其余进程在本地拒绝", { timeout: 15_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-race-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const email = "refresh-race@example.test";
  const sourcePath = path.join(directory, "source.json");
  const outputA = path.join(directory, "output-a.json");
  const outputB = path.join(directory, "output-b.json");
  await fs.writeFile(sourcePath, JSON.stringify(createExport({
    email,
    accountId: "acct-refresh-race",
    refreshToken: "RT-RACE",
  }), null, 2));

  let releaseFirst;
  const firstPending = new Promise((resolve) => { releaseFirst = resolve; });
  const fixture = await startTokenFixture(async ({ refreshToken, index }) => {
    if (refreshToken !== "RT-RACE") return invalidGrant();
    if (index === 0) {
      await firstPending;
      return tokenResponse({
        email,
        accountId: "acct-refresh-race",
        accessToken: "AT-RACE-1",
        refreshToken: "RT-RACE-1",
      });
    }
    return invalidGrant();
  });
  t.after(() => fixture.close());

  const firstPromise = runRefresh(fixture.baseUrl, sourcePath, outputA, email);
  await waitFor(() => fixture.state.requests.length >= 1);
  let second;
  try {
    second = await runRefresh(fixture.baseUrl, sourcePath, outputB, email);
  } finally {
    releaseFirst();
  }
  const first = await firstPromise;

  assert.equal(fixture.state.requests.length, 1);
  assert.equal(first.code, 0, formatResult(first));
  assert.notEqual(second.code, 0, formatResult(second));
  assert.match(
    `${first.output}\n${first.errorOutput}\n${second.output}\n${second.errorOutput}`,
    /OAUTH_REFRESH_IN_PROGRESS/,
  );
});

test("不同 refresh token 可以并发刷新，两个本地子进程同时占用上游请求", { timeout: 15_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-parallel-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const accounts = [
    { email: "refresh-a@example.test", accountId: "acct-refresh-a", refreshToken: "RT-A" },
    { email: "refresh-b@example.test", accountId: "acct-refresh-b", refreshToken: "RT-B" },
  ];
  const paths = await Promise.all(accounts.map(async (account, index) => {
    const sourcePath = path.join(directory, `source-${index}.json`);
    const outputPath = path.join(directory, `output-${index}.json`);
    await fs.writeFile(sourcePath, JSON.stringify(createExport(account), null, 2));
    return { ...account, sourcePath, outputPath };
  }));

  const fixture = await startTokenFixture(({ refreshToken }) => {
    const account = accounts.find((item) => item.refreshToken === refreshToken);
    if (!account) return invalidGrant();
    return tokenResponse({
      email: account.email,
      accountId: account.accountId,
      accessToken: `AT-${account.refreshToken}`,
      refreshToken: `${account.refreshToken}-NEXT`,
      delayMs: 200,
    });
  });
  t.after(() => fixture.close());

  const results = await Promise.all(paths.map((item) =>
    runRefresh(fixture.baseUrl, item.sourcePath, item.outputPath, item.email),
  ));
  assert.ok(results.every((result) => result.code === 0), results.map(formatResult).join("\n"));
  assert.equal(fixture.state.maxInflight, 2);
  for (const item of paths) {
    const output = JSON.parse(await fs.readFile(item.outputPath, "utf8"));
    assert.equal(output.accounts[0].credentials.email, item.email);
    assert.equal(output.accounts[0].credentials.refresh_token, `${item.refreshToken}-NEXT`);
  }
});

test("不同 RT 写相同目标也互斥，禁止迟到覆盖", { timeout: 15_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-late-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const email = "refresh-late@example.test";
  const sourcePath = path.join(directory, "source.json");
  const sourceOther = path.join(directory, "source-other.json");
  const outputPath = path.join(directory, "output.json");
  await fs.writeFile(sourcePath, JSON.stringify(createExport({
    email,
    accountId: "acct-refresh-late",
    refreshToken: "RT-LATE",
  }), null, 2));
  await fs.writeFile(sourceOther, JSON.stringify(createExport({
    email,
    accountId: "acct-refresh-late",
    refreshToken: "RT-LATE-OTHER",
  }), null, 2));

  let releaseFirst;
  const firstPending = new Promise((resolve) => { releaseFirst = resolve; });
  const fixture = await startTokenFixture(async ({ index }) => {
    if (index === 0) await firstPending;
    return tokenResponse({
      email,
      accountId: "acct-refresh-late",
      accessToken: `AT-LATE-${index + 1}`,
      refreshToken: `RT-LATE-${index + 1}`,
    });
  });
  t.after(() => fixture.close());

  const firstPromise = runRefresh(fixture.baseUrl, sourcePath, outputPath, email);
  await waitFor(() => fixture.state.requests.length >= 1);
  let second;
  try {
    second = await runRefresh(fixture.baseUrl, sourceOther, outputPath, email);
  } finally {
    releaseFirst();
  }
  const first = await firstPromise;
  assert.equal(first.code, 0, `${first.output}\n${first.errorOutput}`);
  assert.notEqual(second.code, 0, formatResult(second));
  assert.match(`${second.output}\n${second.errorOutput}`, /OAUTH_REFRESH_IN_PROGRESS/);
  assert.equal(fixture.state.requests.length, 1);
  const output = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assert.equal(output.accounts[0].credentials.access_token, "AT-LATE-1");
  assert.equal(output.accounts[0].credentials.refresh_token, "RT-LATE-1");
});

test("非协作写入发生后，刷新结果不覆盖目标的新内容", { timeout: 15_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-refresh-external-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const email = "refresh-external@example.test";
  const sourcePath = path.join(directory, "source.json");
  const outputPath = path.join(directory, "output.json");
  await fs.writeFile(sourcePath, JSON.stringify(createExport({
    email, accountId: "acct-refresh-external", refreshToken: "RT-EXTERNAL",
  })));
  const fixture = await startTokenFixture(async () => {
    await fs.writeFile(outputPath, '{"newer":"preserved"}\n');
    return tokenResponse({
      email, accountId: "acct-refresh-external",
      accessToken: "AT-EXTERNAL-NEXT", refreshToken: "RT-EXTERNAL-NEXT",
    });
  });
  t.after(() => fixture.close());
  const result = await runRefresh(fixture.baseUrl, sourcePath, outputPath, email);
  assert.notEqual(result.code, 0, formatResult(result));
  assert.match(`${result.output}\n${result.errorOutput}`, /OAUTH_REFRESH_OUTPUT_CHANGED/);
  assert.equal(await fs.readFile(outputPath, "utf8"), '{"newer":"preserved"}\n');
});

test("刷新 HTTP 层具备内部超时，不以外部强杀冒充请求超时", { timeout: 5_000 }, async (t) => {
  const fixture = await startTokenFixture(() => new Promise(() => {}));
  t.after(() => fixture.close());
  await assert.rejects(requestOAuthTokenResponse({
    url: `${fixture.baseUrl}/oauth/token`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "RT-TIMEOUT" }),
    timeoutMs: 100,
  }), { code: "OAUTH_TOKEN_TIMEOUT" });
  assert.equal(fixture.state.requests.length, 1);
});

function createExport({ email, accountId, refreshToken, accessToken = "AT-OLD" }) {
  return {
    type: "sub2api-data",
    version: 1,
    accounts: [{
      name: `oauth---${email}`,
      credentials: {
        email,
        access_token: accessToken,
        refresh_token: refreshToken,
        id_token: jwt({
          email,
          sub: `${accountId}-user`,
          "https://api.openai.com/auth": {
            account_id: accountId,
            user_id: `${accountId}-user`,
          },
        }),
        chatgpt_account_id: accountId,
      },
      extra: {
        email,
        account_id: accountId,
        chatgpt_account_id: accountId,
        client_id: "client-fixture",
      },
    }],
    proxies: [],
  };
}

function tokenResponse({
  email,
  accountId,
  accessToken,
  refreshToken,
  delayMs = 0,
}) {
  return {
    delayMs,
    status: 200,
    payload: {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: jwt({
        email,
        sub: `${accountId}-user`,
        "https://api.openai.com/auth": {
          account_id: accountId,
          user_id: `${accountId}-user`,
        },
      }),
    },
  };
}

function invalidGrant() {
  return {
    status: 400,
    payload: {
      error: "invalid_grant",
      error_description: "fixture refresh token already consumed",
    },
  };
}

async function startTokenFixture(resolveResponse) {
  const state = {
    requests: [],
    inflight: 0,
    maxInflight: 0,
  };
  const server = http.createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/oauth/token") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const entry = {
      refreshToken: params.get("refresh_token") || "",
      clientId: params.get("client_id") || "",
      index: state.requests.length,
    };
    state.requests.push(entry);
    state.inflight += 1;
    state.maxInflight = Math.max(state.maxInflight, state.inflight);
    try {
      const result = await resolveResponse(entry, state);
      if (result?.delayMs) await delay(result.delayMs);
      response.writeHead(result?.status || 500, { "content-type": "application/json" });
      response.end(JSON.stringify(result?.payload || { error: "empty_fixture_response" }));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "fixture_error", error_description: error.message }));
    } finally {
      state.inflight -= 1;
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function runRefresh(baseUrl, sourcePath, outputPath, email, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      protocolScript,
      "--refresh-sub2api", sourcePath,
      "--sub2api-out", outputPath,
      "--auth-base", baseUrl,
      "--native-http",
      "--email", email,
      "--verbose",
    ], {
      cwd: projectRoot,
      env: cleanEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let errorOutput = "";
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 300).unref?.();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errorOutput += chunk; });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, output, errorOutput, timedOut });
    });
  });
}

function cleanEnvironment() {
  const environment = { ...process.env, NODE_ENV: "test", CHATGPT_PROXY_URL: "" };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("SUB_CONVERT_")
      || /^(CHATGPT_LOGIN_PASSWORD|CHATGPT_TOTP_SECRET|CHATGPT_NEW_PASSWORD|TOSUB2_TLS_PROFILE)$/.test(key)) {
      delete environment[key];
    }
  }
  return environment;
}

function formatResult(result) {
  return `${JSON.stringify({
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
  })}\n${result.output}\n${result.errorOutput}`;
}

function jwt(claims) {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("本地 fixture 未在超时前达到预期状态");
}
