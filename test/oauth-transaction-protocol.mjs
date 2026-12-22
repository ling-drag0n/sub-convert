import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const email = "transaction@example.test";
const state = "fixture-transaction-state";
const redirectUri = "http://localhost:1455/auth/callback";

test("OAuth 恢复事务在交换令牌和写结果前核对回调与任务身份", { timeout: 60_000 }, async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-oauth-transaction-"));
  const requests = [];
  let tokenStatus = 200;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, body: new URLSearchParams(body) });
    res.setHeader("content-type", "application/json");
    if (req.url !== "/oauth/token") {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: "unexpected request" }));
    }
    if (tokenStatus !== 200) {
      res.writeHead(tokenStatus);
      return res.end(JSON.stringify({ error: "fixture-token-exchange-failed" }));
    }
    res.end(JSON.stringify({
      access_token: "fixture-access-token",
      refresh_token: "fixture-refresh-token",
      id_token: `e30.${Buffer.from(JSON.stringify({
        email,
        sub: "fixture-user",
        "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
      })).toString("base64url")}.signature`,
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function scenario(name, overrides = {}) {
    requests.length = 0;
    tokenStatus = overrides.tokenStatus || 200;
    const directory = path.join(tempRoot, name);
    await fs.mkdir(directory);
    const checkpointPath = path.join(directory, "checkpoint.json");
    const sessionPath = path.join(directory, "session.json");
    const outputPath = path.join(directory, "output.json");
    const sessionTarget = overrides.blockSession ? path.join(directory, "blocked-session") : sessionPath;
    const previous = '{"previous":"preserve"}\n';
    const checkpoint = {
      version: 1,
      stage: "callback_ready",
      email,
      chatgpt_base: base,
      auth_base: base,
      cookies: [],
      web: { deviceId: "fixture-device" },
      oauth: {
        state,
        codeVerifier: "fixture-code-verifier",
        callbackUrl: `${redirectUri}?code=fixture-code&state=${state}`,
        ...overrides.oauth,
      },
      ...overrides.checkpoint,
    };
    const checkpointText = overrides.rawCheckpoint ?? JSON.stringify(checkpoint);
    await fs.writeFile(checkpointPath, checkpointText);
    await fs.writeFile(sessionPath, previous);
    await fs.writeFile(outputPath, previous);
    if (overrides.blockSession) await fs.mkdir(sessionTarget);
    const env = { ...process.env, CHATGPT_PROXY_URL: "", NODE_ENV: "test" };
    for (const key of Object.keys(env)) {
      if (/^SUB_CONVERT_/.test(key)
        || /^(CHATGPT_LOGIN_PASSWORD|CHATGPT_TOTP_SECRET|CHATGPT_NEW_PASSWORD|TOSUB2_TLS_PROFILE)$/.test(key)) {
        delete env[key];
      }
    }
    const child = spawn(process.execPath, [
      path.join(projectRoot, "src", "protocol-login.mjs"),
      "--native-http",
      "--chatgpt-base", base,
      "--auth-base", base,
      ...(overrides.noEmail ? [] : ["--email", overrides.email || email]),
      "--resume-checkpoint", checkpointPath,
      "--out", sessionTarget,
      "--sub2api-out", outputPath,
      ...(overrides.args || []),
    ], { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    let timer;
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`OAuth fixture timed out: ${output}`));
      }, 8_000);
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    }).finally(() => clearTimeout(timer));
    if (overrides.error) {
      assert.notEqual(result.code, 0, `${name}: ${output}`);
      assert.match(output, new RegExp(overrides.error));
      assert.equal(requests.length, overrides.requestCount || 0, "请求数必须符合事务失败阶段");
      assert.equal(await fs.readFile(sessionPath, "utf8"), previous);
      if (overrides.outputPublished) {
        assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).accounts[0].credentials.email, email);
        await assert.rejects(fs.readFile(checkpointPath, "utf8"), { code: "ENOENT" });
      } else {
        assert.equal(await fs.readFile(outputPath, "utf8"), previous);
        const savedCheckpoint = await fs.readFile(checkpointPath, "utf8");
        if (overrides.checkpointRestart) {
          assert.equal(JSON.parse(savedCheckpoint).stage, "oauth_ready");
          assert.equal(Object.hasOwn(JSON.parse(savedCheckpoint), "oauth"), false);
        } else {
          assert.equal(savedCheckpoint, checkpointText);
        }
      }
    } else {
      assert.equal(result.code, 0, `${name}: ${output}`);
      const savedSession = JSON.parse(await fs.readFile(sessionPath, "utf8"));
      assert.equal(savedSession.codex.state, state);
      if (overrides.unverifiedWorkspace) {
        assert.equal(savedSession.codex.workspaceId, null);
        assert.equal(savedSession.codex.workspaceVerified, false);
        assert.equal(savedSession.codex.requestedWorkspaceId, overrides.unverifiedWorkspace);
      }
      if (overrides.noToken) {
        assert.equal(requests.length, 0);
        assert.equal(await fs.readFile(outputPath, "utf8"), previous);
      } else {
        assert.equal(requests.length, 1);
        assert.equal(requests[0].path, "/oauth/token");
        assert.equal(requests[0].body.get("grant_type"), "authorization_code");
        assert.equal(requests[0].body.get("code"), "fixture-code");
        assert.equal(JSON.parse(await fs.readFile(outputPath, "utf8")).accounts[0].credentials.email, email);
      }
      assert.doesNotMatch(output, /fixture-code|fixture-transaction-state/);
    }
    overrides.assertOutput?.(output);
  }

  try {
    await t.test("state 不匹配时保留已有结果", () => scenario("wrong-state", {
      oauth: { callbackUrl: `${redirectUri}?code=fixture-code&state=another-transaction` },
      error: "OAUTH_STATE_MISMATCH",
    }));
    await t.test("回调端口必须匹配 redirect_uri", () => scenario("wrong-port", {
      oauth: { callbackUrl: `http://localhost:1555/auth/callback?code=fixture-code&state=${state}` },
      error: "OAUTH_CALLBACK_INVALID",
    }));
    await t.test("重复 state 不得被首个参数掩盖", () => scenario("duplicate-state", {
      oauth: { callbackUrl: `${redirectUri}?code=fixture-code&state=${state}&state=another` },
      error: "OAUTH_STATE_MISMATCH",
    }));
    await t.test("缺少 code 时不提前覆盖 Session 文件", () => scenario("missing-code", {
      oauth: { callbackUrl: `${redirectUri}?state=${state}` },
      error: "OAUTH_CALLBACK_INVALID",
    }));
    await t.test("恢复事务不能换用另一 OAuth client", () => scenario("wrong-client", {
      oauth: { clientId: "fixture-another-client" },
      error: "CHECKPOINT_OAUTH_MISMATCH",
    }));
    await t.test("恢复事务不能换用另一 redirect_uri", () => scenario("wrong-redirect-config", {
      oauth: { redirectUri: "http://localhost:1555/auth/callback" },
      error: "CHECKPOINT_OAUTH_MISMATCH",
    }));
    await t.test("显式任务邮箱不得被 checkpoint 覆盖", () => scenario("wrong-email", {
      email: "another@example.test",
      error: "CHECKPOINT_EMAIL_MISMATCH",
    }));
    await t.test("无显式邮箱时 checkpoint 也必须包含账号", () => scenario("missing-email", {
      noEmail: true,
      checkpoint: { email: "" },
      error: "CHECKPOINT_EMAIL_INVALID",
    }));
    await t.test("空间参数不匹配时保留原 checkpoint，不重新登录", () => scenario("wrong-workspace", {
      checkpoint: { requested_workspace_id: "workspace-original" },
      args: ["--workspace-id", "workspace-another"],
      error: "CHECKPOINT_WORKSPACE_MISMATCH",
    }));
    await t.test("不支持的 checkpoint 版本保留原文件且不发请求", () => scenario("wrong-checkpoint-version", {
      checkpoint: { version: 2 },
      error: "CHECKPOINT_INVALID",
    }));
    await t.test("损坏 checkpoint 不删原文件、不输出原文", () => scenario("invalid-checkpoint-json", {
      rawCheckpoint: '{"cookies":[{"value":"PRIVATE_CHECKPOINT_SECRET"}],',
      error: "CHECKPOINT_INVALID",
      assertOutput: (output) => assert.doesNotMatch(output, /PRIVATE_CHECKPOINT_SECRET/),
    }));
    for (const key of ["auth_base", "chatgpt_base"]) {
      await t.test(`${key} 必须属于当前配置`, () => scenario(`wrong-${key}`, {
        checkpoint: { [key]: "http://127.0.0.1:1" },
        error: "CHECKPOINT_BASE_MISMATCH",
      }));
    }
    await t.test("匹配的事务只交换一次且日志不暴露回调凭据", () => scenario("valid"));
    await t.test("邮箱大小写和 base 末尾斜线不改变事务", () => scenario("normalized-context", {
      email: email.toUpperCase(),
      checkpoint: { auth_base: `${base}/`, chatgpt_base: `${base}/` },
    }));
    await t.test("换票失败时保留旧 Session 和 OAuth 结果", () => scenario("token-failure", {
      tokenStatus: 503,
      requestCount: 1,
      checkpointRestart: true,
      error: "Token exchange failed with HTTP 503",
    }));
    await t.test("换票成功后 Session 写失败也不保留已消费 code", () => scenario("session-write-failure", {
      blockSession: true,
      requestCount: 1,
      outputPublished: true,
      error: "EPERM|EISDIR|EACCES|ENOTEMPTY",
    }));
    await t.test("仅 Session 输出不触发换票", () => scenario("session-only", {
      args: ["--output-mode", "session"],
      noToken: true,
    }));
    await t.test("Session-only 不把请求空间 ID 当成上游确认", () => scenario("session-unverified-workspace", {
      args: ["--output-mode", "session", "--workspace-id", "workspace-requested"],
      checkpoint: { requested_workspace_id: "workspace-requested" },
      oauth: { workspaceId: "workspace-requested" },
      unverifiedWorkspace: "workspace-requested",
      noToken: true,
    }));
    await t.test("禁用导出时保留 Session-only 行为", () => scenario("no-export", {
      args: ["--no-sub2api-export"],
      noToken: true,
    }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
