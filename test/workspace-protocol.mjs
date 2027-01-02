import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-workspace-switch-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const outputPath = path.join(tempRoot, "workspace-switch-sub2api.json");
const missingOutputPath = path.join(tempRoot, "workspace-switch-missing.json");
const sessionPath = path.join(tempRoot, "workspace-switch-session.json");
const changedSessionPath = path.join(tempRoot, "workspace-switch-changed-session.json");
const directOutputPath = path.join(tempRoot, "workspace-switch-direct.json");
const checkpointPath = path.join(tempRoot, "workspace-switch-checkpoint.json");
const mockServer = spawn(process.execPath, [
  path.join(projectRoot, "test", "mock-password-mfa-server.mjs"),
  String(port),
], {
  cwd: projectRoot,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let serverLogs = "";
mockServer.stdout.setEncoding("utf8");
mockServer.stderr.setEncoding("utf8");
mockServer.stdout.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
mockServer.stderr.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
const serverExit = new Promise((resolve) => mockServer.once("exit", resolve));

try {
  await waitForServer();

  const defaultLogin = await runNode([
    "--email", "workspace-switch@example.test",
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.equal(defaultLogin.code, 0, processFailure("default first workspace login", defaultLogin));
  assert.match(defaultLogin.output, /\[5\/5\] Select workspace/);
  assert.match(defaultLogin.output, /Saved sub2api import/);
  const defaultExport = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assertWorkspaceExport(defaultExport, "workspace-switch-personal", [
    "workspace-switch-personal",
    "workspace-switch-organization",
    "workspace-switch-team",
  ]);
  assert.equal(await fileExists(checkpointPath), false);

  const selectedLogin = await runNode([
    "--email", "workspace-switch@example.test",
    "--workspace-id", "workspace-switch-organization",
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.equal(selectedLogin.code, 0, processFailure("explicit organization workspace login", selectedLogin));
  assert.match(selectedLogin.output, /\[5\/5\] Select workspace/);
  const selectedExport = JSON.parse(await fs.readFile(outputPath, "utf8"));
  assertWorkspaceExport(selectedExport, "workspace-switch-organization", [
    "workspace-switch-personal",
    "workspace-switch-organization",
    "workspace-switch-team",
  ]);
  assert.notDeepEqual(selectedExport.accounts?.[0]?.extra, defaultExport.accounts?.[0]?.extra);

  const selectedBytes = await fs.readFile(outputPath);
  const unknownLogin = await runNode([
    "--email", "workspace-switch@example.test",
    "--workspace-id", "workspace-switch-missing",
    "--output-mode", "sub2api",
    "--sub2api-out", missingOutputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.notEqual(unknownLogin.code, 0);
  assert.match(unknownLogin.output, /WORKSPACE_NOT_FOUND/);
  assert.deepEqual(await fs.readFile(outputPath), selectedBytes);
  assert.equal(await fileExists(missingOutputPath), false);

  const sessionLogin = await runNode([
    "--email", "workspace-switch@example.test",
    "--workspace-id", "workspace-switch-personal",
    "--output-mode", "session",
    "--out", sessionPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.equal(sessionLogin.code, 0, processFailure("session checkpoint login", sessionLogin));
  const sessionExport = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  assert.equal(sessionExport.codex?.workspaceId, "workspace-switch-personal");
  const savedCheckpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
  assert.equal(savedCheckpoint.stage, "callback_ready");
  assert.equal(savedCheckpoint.requested_workspace_id, "workspace-switch-personal");
  assert.deepEqual(savedCheckpoint.workspaces, [
    { id: "workspace-switch-personal", name: "Switch Personal", kind: "personal" },
    { id: "workspace-switch-organization", name: "Switch Organization", kind: "organization" },
    { id: "workspace-switch-team", name: "Switch Team", kind: "team" },
  ]);

  const stateBeforeSameTargetResume = await readState();
  const sameTargetResume = await runNode([
    "--email", "workspace-switch@example.test",
    "--workspace-id", "workspace-switch-personal",
    "--resume-checkpoint", checkpointPath,
    "--output-mode", "session",
    "--out", sessionPath,
    "--verbose",
  ]);
  assert.equal(sameTargetResume.code, 0, processFailure("same-target checkpoint resume", sameTargetResume));
  assert.doesNotMatch(sameTargetResume.output, /Start ChatGPT web login/);
  const sameTargetSession = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  assert.equal(sameTargetSession.codex?.workspaceId, "workspace-switch-personal");
  assert.deepEqual(await readState(), stateBeforeSameTargetResume);

  const changedTargetResume = await runNode([
    "--email", "workspace-switch@example.test",
    "--workspace-id", "workspace-switch-team",
    "--resume-checkpoint", checkpointPath,
    "--output-mode", "session",
    "--out", changedSessionPath,
    "--verbose",
  ]);
  assert.notEqual(changedTargetResume.code, 0);
  assert.match(changedTargetResume.output, /CHECKPOINT_WORKSPACE_MISMATCH/);
  assert.equal(await fileExists(changedSessionPath), false);
  const changedCheckpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
  assert.equal(changedCheckpoint.requested_workspace_id, "workspace-switch-personal");

  const mismatchBytes = await fs.readFile(outputPath);
  const mismatchLogin = await runNode([
    "--email", "workspace-switch-token-mismatch@example.test",
    "--workspace-id", "workspace-switch-personal",
    "--output-mode", "sub2api",
    "--sub2api-out", outputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.notEqual(mismatchLogin.code, 0);
  assert.match(mismatchLogin.output, /账号 ID 与指定账号不一致/);
  assert.deepEqual(await fs.readFile(outputPath), mismatchBytes);

  const directLogin = await runNode([
    "--email", "workspace-switch-direct@example.test",
    "--workspace-id", "workspace-switch-team",
    "--output-mode", "sub2api",
    "--sub2api-out", directOutputPath,
    "--checkpoint", checkpointPath,
    "--verbose",
  ]);
  assert.equal(directLogin.code, 0, processFailure("direct callback workspace login", directLogin));
  const directExport = JSON.parse(await fs.readFile(directOutputPath, "utf8"));
  const directAccount = directExport.accounts?.[0];
  assert.equal(directAccount?.credentials?.chatgpt_account_id, "workspace-switch-team");
  assert.equal(directAccount?.extra?.account_id, "workspace-switch-team");
  assert.equal(directAccount?.extra?.workspace_id, "workspace-switch-team");
  assert.deepEqual(directAccount?.extra?.workspaces, [
    { id: "workspace-switch-personal", name: "Switch Personal", kind: "personal" },
    { id: "workspace-switch-organization", name: "Switch Organization", kind: "organization" },
    { id: "workspace-switch-team", name: "Switch Team", kind: "team" },
  ]);
  const directClaims = decodeJwtPayload(directAccount?.credentials?.id_token);
  assert.notEqual(directClaims.sid, directAccount.credentials.chatgpt_account_id);
  const directState = await readState();
  assert.equal(directState.selectedWorkspaceId, "workspace-switch-team");
  assert.equal(directState.workspaceSelectionCount, 1);

  console.log("workspace helper/protocol tests passed");
} catch (error) {
  error.message = `${error.message}\nMock server output:\n${serverLogs}`;
  throw error;
} finally {
  if (isRunning(mockServer)) mockServer.kill("SIGKILL");
  await Promise.race([serverExit, delay(2_000)]);
  await fs.rm(tempRoot, { recursive: true, force: true });
}

function assertWorkspaceExport(document, workspaceId, workspaceIds) {
  const account = document.accounts?.[0];
  assert.equal(document.type, "sub2api-data");
  assert.equal(account?.credentials?.email, "workspace-switch@example.test");
  assert.equal(account?.credentials?.chatgpt_account_id, workspaceId);
  assert.equal(account?.extra?.account_id, workspaceId);
  assert.equal(account?.extra?.chatgpt_account_id, workspaceId);
  assert.equal(account?.extra?.workspace_id, workspaceId);
  assert.deepEqual(account?.extra?.workspaces?.map((workspace) => workspace.id), workspaceIds);
  assert.deepEqual(account?.extra?.workspaces?.map((workspace) => workspace.name), [
    "Switch Personal",
    "Switch Organization",
    "Switch Team",
  ]);
  const claims = decodeJwtPayload(account?.credentials?.id_token);
  assert.equal(claims["https://api.openai.com/auth"]?.chatgpt_account_id, workspaceId);
  assert.notEqual(claims.sid, workspaceId);
}

async function runNode(argumentsList) {
  const child = spawn(process.execPath, [
    path.join(projectRoot, "src", "protocol-login.mjs"),
    ...argumentsList,
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      TOSUB2_TEST_SENTINEL_TOKEN: "mock-password-verify-challenge",
      TOSUB2_TEST_SENTINEL_SO_TOKEN: "mock-so-token",
      CHATGPT_LOGIN_PASSWORD: "local-test-password",
      CHATGPT_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
      CHATGPT_BASE: baseUrl,
      AUTH_BASE: baseUrl,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-40_000); });
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-40_000); });
  child.stdin.end();
  let timer;
  let result;
  try {
    result = await Promise.race([
      new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }));
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 25_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (!result) {
    child.kill("SIGKILL");
    throw new Error("workspace protocol test timed out");
  }
  return { ...result, output: `${stdout}\n${stderr}` };
}

async function readState() {
  return fetch(`${baseUrl}/__test/state`).then((response) => response.json());
}

async function waitForServer() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (mockServer.exitCode !== null) throw new Error(`mock server exited with code ${mockServer.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`mock server did not start at ${baseUrl}`);
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function decodeJwtPayload(jwt) {
  const [, payload] = String(jwt || "").split(".");
  assert.ok(payload, "fixture id_token must contain a payload");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

function processFailure(label, result) {
  return `${label} failed with code ${result.code} and signal ${result.signal || "none"}:\n${result.output}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileExists(filePath) {
  return fs.access(filePath).then(() => true, () => false);
}

function isRunning(processHandle) {
  return processHandle.exitCode === null && processHandle.signalCode === null;
}
