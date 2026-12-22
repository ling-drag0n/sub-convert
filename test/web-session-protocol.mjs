import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-web-protocol-"));

function protocolEnvironment() {
  const env = { ...process.env, NODE_ENV: "test", CHATGPT_PROXY_URL: "" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SUB_CONVERT_")
      || /^(CHATGPT_LOGIN_PASSWORD|CHATGPT_TOTP_SECRET|CHATGPT_NEW_PASSWORD|TOSUB2_TLS_PROFILE)$/.test(key)) {
      delete env[key];
    }
  }
  return env;
}

async function startServer(scenario) {
  const child = spawn(process.execPath, [
    path.join(projectRoot, "test", "mock-web-session-server.mjs"),
    "0",
    scenario,
  ], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const baseUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`mock server timeout: ${stdout}\n${stderr}`)), 5000);
    child.stdout.on("data", () => {
      const match = /READY\s+(\d+)/.exec(stdout);
      if (!match) return;
      clearTimeout(timeout);
      resolve(`http://127.0.0.1:${match[1]}`);
    });
    child.once("error", reject);
  });
  return { child, baseUrl };
}

async function runProtocol(baseUrl, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, "src", "protocol-login.mjs"),
      "--email", "web@example.test",
      "--chatgpt-base", baseUrl,
      "--auth-base", baseUrl,
      "--native-http",
      ...args,
    ], {
      cwd: projectRoot,
      env: protocolEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let errorOutput = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errorOutput += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, output, errorOutput }));
    child.stdin.end(input);
  });
}

async function stopServer(child) {
  child.kill();
  await new Promise((resolve) => child.once("exit", resolve));
}

try {
  const fixture = await startServer("success");
  try {
    const outputPath = path.join(tempRoot, "web-session.json");
    const result = await runProtocol(fixture.baseUrl, [
      "--authorization-mode", "web",
      "--out", outputPath,
    ]);
    assert.equal(result.code, 0, `${result.output}\n${result.errorOutput}`);
    const document = JSON.parse(await fs.readFile(outputPath, "utf8"));
    assert.equal(document.type, "chatgpt-web-session");
    assert.equal(document.authorization_mode, "web");
    assert.equal(document.credentials.email, "web@example.test");
    assert.equal(document.credentials.access_token, "web-access-token-fixture");
    assert.deepEqual(document.session.unknown_nested, { preserved: ["yes", { value: 1 }] });
    assert.deepEqual(
      document.cookies.filter((cookie) => /^session-token\./.test(cookie.name)).map((cookie) => cookie.name).sort(),
      ["session-token.1", "session-token.2", "session-token.3"],
    );
    assert.doesNotMatch(result.output, /Codex OAuth/);
    assert.doesNotMatch(`${result.output}\n${result.errorOutput}`, /web-access-token-fixture|web-session-fixture|part-three/);
    const state = await fetch(`${fixture.baseUrl}/__test/state`).then((response) => response.json());
    assert.deepEqual(document.session, state.session, "完整 Session 响应必须原样保存");
    assert.equal(state.callbackCompleted, true);
    assert.deepEqual(state.requests, [
      "GET /",
      "GET /api/auth/providers",
      "GET /api/auth/csrf",
      "POST /api/auth/signin/openai",
      "GET /auth/authorize",
      "GET /api/auth/callback/openai",
      "GET /",
      "GET /",
      "GET /api/auth/session",
    ], "完成回调后只读取一次 Session，然后结束请求");
    assert.equal(Object.hasOwn(document.credentials, "refresh_token"), false);
    assert.equal(Object.hasOwn(document.credentials, "id_token"), false);

    const legacyPath = path.join(tempRoot, "web-only.json");
    const legacy = await runProtocol(fixture.baseUrl, ["--web-only", "--out", legacyPath]);
    assert.equal(legacy.code, 0, `${legacy.output}\n${legacy.errorOutput}`);
    assert.equal(JSON.parse(await fs.readFile(legacyPath, "utf8")).type, "chatgpt-web-session");

    const consolePath = path.join(tempRoot, "console-web.json");
    const consoleResult = await runProtocol(fixture.baseUrl, [
      "--authorization-mode", "web",
      "--output-mode", "sub2api",
      "--sub2api-out", consolePath,
    ]);
    assert.equal(consoleResult.code, 0, `${consoleResult.output}\n${consoleResult.errorOutput}`);
    assert.deepEqual(JSON.parse(await fs.readFile(consolePath, "utf8")).session, state.session);
  } finally {
    await stopServer(fixture.child);
  }

  {
    const fixture = await startServer("chunked-session");
    try {
      const outputPath = path.join(tempRoot, "chunked-session.json");
      const result = await runProtocol(fixture.baseUrl, [
        "--authorization-mode", "web",
        "--out", outputPath,
      ]);
      assert.equal(result.code, 0, `合法分片 Session 应被识别：${result.output}\n${result.errorOutput}`);
      const document = JSON.parse(await fs.readFile(outputPath, "utf8"));
      assert.deepEqual(document.cookies
        .filter((cookie) => cookie.name.startsWith("__Secure-next-auth.session-token"))
        .map((cookie) => cookie.name).sort(), [
        "__Secure-next-auth.session-token.0",
        "__Secure-next-auth.session-token.1",
      ]);
      assert.match(result.output, /\[ok\] ChatGPT web session cookie received/);
      assert.doesNotMatch(`${result.output}\n${result.errorOutput}`, /web-part-zero|web-part-one/);
    } finally {
      await stopServer(fixture.child);
    }
  }

  for (const [scenario, expected] of [
    ["missing-token", "缺少可识别的 access_token"],
    ["email-mismatch", "邮箱与当前任务不一致"],
    ["workspace-mismatch", "空间 ID 与指定空间不一致"],
    ["empty-session", "返回了空响应"],
    ["session-failure", "HTTP 503"],
    ["invalid-session-json", "返回了无效 JSON"],
  ]) {
    const fixture = await startServer(scenario);
    try {
      const previousPath = path.join(tempRoot, `${scenario}.json`);
      const previousResult = '{"previous":"valid-result"}\n';
      await fs.writeFile(previousPath, previousResult);
      const args = [
        "--authorization-mode", "web",
        "--out", previousPath,
      ];
      if (scenario === "workspace-mismatch") args.push("--workspace-id", "acct-web");
      const result = await runProtocol(fixture.baseUrl, args);
      assert.notEqual(result.code, 0, `${scenario} unexpectedly succeeded`);
      assert.match(`${result.output}\n${result.errorOutput}`, new RegExp(expected));
      assert.equal(await fs.readFile(previousPath, "utf8"), previousResult, "失败不得覆盖已有结果");
      assert.doesNotMatch(`${result.output}\n${result.errorOutput}`, /SESSION_ERROR_BODY_PRIVATE/);
    } finally {
      await stopServer(fixture.child);
    }
  }

  {
    const fixture = await startServer("initial-challenge");
    try {
      const result = await runProtocol(fixture.baseUrl, [
        "--authorization-mode", "web",
        "--out", path.join(tempRoot, "initial-challenge.json"),
      ]);
      assert.notEqual(result.code, 0);
      assert.match(result.errorOutput, /\[verification-stopped:security_challenge_required\]/);
      assert.doesNotMatch(result.errorOutput, /\[fingerprint-retry-eligible\]/);
    } finally {
      await stopServer(fixture.child);
    }
  }

  {
    const fixture = await startServer("callback-challenge");
    try {
      const result = await runProtocol(fixture.baseUrl, [
        "--authorization-mode", "web",
        "--out", path.join(tempRoot, "callback-challenge.json"),
      ]);
      assert.notEqual(result.code, 0);
      assert.match(result.errorOutput, /\[verification-stopped:security_challenge_required\]/);
      assert.doesNotMatch(result.errorOutput, /\[fingerprint-retry-eligible\]/);
    } finally {
      await stopServer(fixture.child);
    }
  }

  console.log("web session protocol tests passed");
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}
