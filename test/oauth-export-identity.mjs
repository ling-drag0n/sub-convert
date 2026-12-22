import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { publishRunOutput, validateSub2ApiOutput } from "../src/job-output.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-oauth-identity-"));
const email = "identity-refresh@example.com";
const accountId = "mock-account-id";
const initialSid = "authsess-identity-initial";
const initialRefreshToken = "fixture-refresh-token";
const initialIdToken = jwt({
  email,
  sid: initialSid,
  sub: "mock-user-id",
  "https://api.openai.com/auth": {
    user_id: "mock-user-id",
    chatgpt_account_id: accountId,
  },
});
const sourceData = {
  type: "sub2api-data",
  version: 1,
  proxies: [],
  accounts: [{
    name: email,
    platform: "openai",
    type: "oauth",
    credentials: {
      access_token: jwt({
        email,
        sid: "authsess-access-initial",
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      }),
      chatgpt_account_id: accountId,
      email,
      id_token: initialIdToken,
      refresh_token: initialRefreshToken,
    },
    extra: {
      account_id: accountId,
      chatgpt_account_id: accountId,
      chatgpt_user_id: "mock-user-id",
      client_id: "fixture-client-id",
      email,
    },
  }],
};

let mode = "normal";
const requests = [];
const server = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.method !== "POST" || new URL(req.url || "/", "http://127.0.0.1").pathname !== "/oauth/token") {
    return sendJson(res, 404, { error: "not found" });
  }

  const form = new URLSearchParams(body);
  requests.push({ grantType: form.get("grant_type"), refreshToken: form.get("refresh_token"), mode });
  if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== initialRefreshToken) {
    return sendJson(res, 400, { error: "invalid refresh request" });
  }

  if (mode === "omit-id-token") {
    return sendJson(res, 200, {
      access_token: jwt({
        email,
        sid: "authsess-identity-omit-id",
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      }),
      refresh_token: "fixture-refresh-omit-id",
    });
  }
  if (mode === "conflict") {
    return sendJson(res, 200, {
      access_token: jwt({
        email,
        sid: "authsess-identity-conflict",
        "https://api.openai.com/auth": { chatgpt_account_id: "other-account-id" },
      }),
      refresh_token: "fixture-refresh-conflict",
      id_token: jwt({
        email,
        sid: "authsess-identity-conflict",
        "https://api.openai.com/auth": { chatgpt_account_id: "other-account-id" },
      }),
    });
  }
  return sendJson(res, 200, {
    access_token: jwt({
      email,
      sid: "authsess-identity-refresh-access",
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
    }),
    refresh_token: "fixture-refresh-refreshed",
    id_token: jwt({
      email,
      sid: "authsess-identity-refresh",
      sub: "mock-user-id",
      "https://api.openai.com/auth": {
        user_id: "mock-user-id",
        chatgpt_account_id: accountId,
      },
    }),
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const authBase = `http://127.0.0.1:${address.port}`;

try {
  const sourcePath = path.join(tempRoot, "source.json");
  await writeSource(sourcePath);

  const normalTarget = path.join(tempRoot, "normal-refresh.json");
  mode = "normal";
  const normal = await runRefresh(sourcePath, normalTarget);
  assert.equal(normal.code, 0, formatFailure("normal refresh", normal));
  const normalData = JSON.parse(await fs.readFile(normalTarget, "utf8"));
  assertIdentity(normalData, "normal refresh");
  validateSub2ApiOutput(normalData, email);
  assert.notEqual(normalData.accounts[0].credentials.id_token, initialIdToken);
  assert.notEqual(decodeJwt(normalData.accounts[0].credentials.id_token).sid, initialSid);

  const runId = crypto.randomUUID();
  const runTempPath = path.join(tempRoot, `normal-refresh.run-${runId}.json`);
  const publishTarget = path.join(tempRoot, "published", "normal-refresh.json");
  await fs.copyFile(normalTarget, runTempPath);
  const published = await publishRunOutput({
    tempPath: runTempPath,
    outputPath: publishTarget,
    runId,
    expectedEmail: email,
    isCurrent: () => true,
  });
  assert.ok(published?.outputPath);
  assert.equal(await fileExists(published.outputPath), true);
  assertIdentity(published.data, "published normal refresh");
  validateSub2ApiOutput(published.data, email);

  await writeSource(sourcePath);
  const omitIdTarget = path.join(tempRoot, "omit-id-refresh.json");
  mode = "omit-id-token";
  const omitId = await runRefresh(sourcePath, omitIdTarget);
  assert.equal(omitId.code, 0, formatFailure("refresh without id_token", omitId));
  const omitIdData = JSON.parse(await fs.readFile(omitIdTarget, "utf8"));
  assertIdentity(omitIdData, "refresh without id_token");
  assert.equal(omitIdData.accounts[0].credentials.id_token, initialIdToken);
  validateSub2ApiOutput(omitIdData, email);

  await writeSource(sourcePath);
  const conflictTarget = path.join(tempRoot, "conflict-target.json");
  const preservedTarget = "preserve-target-before-conflicting-refresh\n";
  await fs.writeFile(conflictTarget, preservedTarget, "utf8");
  mode = "conflict";
  const conflict = await runRefresh(sourcePath, conflictTarget);
  assert.notEqual(conflict.code, 0, "账号 ID 冲突的刷新必须失败");
  assert.match(conflict.output, /账号 ID/);
  assert.equal(await fs.readFile(conflictTarget, "utf8"), preservedTarget);

  assert.deepEqual(requests.map((request) => request.mode), ["normal", "omit-id-token", "conflict"]);
  console.log("oauth export identity tests passed");
} finally {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tempRoot, { recursive: true, force: true });
}

async function writeSource(filePath) {
  validateSub2ApiOutput(sourceData, email);
  await fs.writeFile(filePath, `${JSON.stringify(sourceData, null, 2)}\n`, { mode: 0o600 });
}

function assertIdentity(data, label) {
  const account = data.accounts?.[0];
  assert.equal(account?.credentials?.email, email, `${label}: email`);
  assert.equal(account?.credentials?.chatgpt_account_id, accountId, `${label}: credentials ID`);
  assert.equal(account?.extra?.account_id, accountId, `${label}: extra.account_id`);
  assert.equal(account?.extra?.chatgpt_account_id, accountId, `${label}: extra.chatgpt_account_id`);
  assert.notEqual(decodeJwt(account?.credentials?.id_token).sid, accountId, `${label}: sid must not be account ID`);
}

function jwt(claims) {
  return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

function decodeJwt(token) {
  return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
}

async function runRefresh(sourcePath, targetPath) {
  const child = spawn(process.execPath, [
    path.join(projectRoot, "src", "protocol-login.mjs"),
    "--refresh-sub2api",
    sourcePath,
    "--sub2api-out",
    targetPath,
    "--auth-base",
    authBase,
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      CHATGPT_PROXY_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-20_000); });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-20_000); });
  let timer;
  try {
    const result = await Promise.race([
      new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 20_000); }),
    ]);
    if (!result) {
      child.kill("SIGKILL");
      throw new Error(`refresh timed out: ${stdout}\n${stderr}`);
    }
    return { ...result, output: `${stdout}\n${stderr}` };
  } finally {
    clearTimeout(timer);
  }
}

function formatFailure(label, result) {
  return `${label} failed with code ${result.code} and signal ${result.signal || "none"}:\n${result.output}`;
}

function fileExists(filePath) {
  return fs.access(filePath).then(() => true, () => false);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}
