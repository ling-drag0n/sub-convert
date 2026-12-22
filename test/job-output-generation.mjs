import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDatabaseFixture, seedAuthorizationProxy, seedPublicAccess } from "./helpers/database-fixture.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-job-output-"));
const behaviorFile = path.join(outputRoot, "behavior.txt");
const masterKeyFile = path.join(outputRoot, "master-key");
const protocolWrapper = path.join(outputRoot, "mock-protocol-wrapper.mjs");
const databaseFixture = await createDatabaseFixture(null, { poolMax: 4, startDatabase: false });
const masterKey = Buffer.alloc(32, 0x2a);
await fs.writeFile(masterKeyFile, masterKey.toString("base64url"));
await seedPublicAccess(databaseFixture.pool);
await seedAuthorizationProxy(databaseFixture.pool, masterKey);
await databaseFixture.releaseSetup();
await fs.writeFile(behaviorFile, "valid:initial\n");
await fs.writeFile(
  protocolWrapper,
  `process.env.MOCK_OUTPUT_BEHAVIOR_FILE = ${JSON.stringify(behaviorFile)};\n`
    + `await import(${JSON.stringify(pathToFileURL(path.join(projectRoot, "test", "mock-output-generation-protocol.mjs")).href)});\n`,
);

const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [
  path.join(projectRoot, "src", "console-server.mjs"),
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    ...databaseFixture.env,
    SUB_CONVERT_MASTER_KEY_FILE: masterKeyFile,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    ONBOARDING_PROTOCOL_SCRIPT: protocolWrapper,
    TOSUB2_MAC_CREDENTIAL_ROOT: path.join(outputRoot, "credentials"),
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let logs = "";
let cookie = "";
let csrf = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => { logs = `${logs}${chunk}`.slice(-20_000); });
child.stderr.on("data", (chunk) => { logs = `${logs}${chunk}`.slice(-20_000); });
const childExit = new Promise((resolve) => child.once("exit", resolve));

try {
  await waitForJson(`${baseUrl}/api/bootstrap`);
  const sessionResponse = await fetch(`${baseUrl}/api/auth/guest-session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const sessionText = await sessionResponse.text();
  assert.equal(sessionResponse.status, 201, sessionText);
  const session = JSON.parse(sessionText);
  cookie = sessionResponse.headers.get("set-cookie")?.split(";", 1)[0] || "";
  csrf = session.csrf;
  assert.ok(cookie);
  assert.ok(csrf);
  csrf = (await waitForJson(`${baseUrl}/api/bootstrap`, { cookie })).csrf;

  const valid = await createJob("valid@example.com");
  await waitForJob(valid.id, (job) => job.status === "completed");
  assert.equal((await download(valid.id)).status, 200);
  const validOutputDirectory = path.join(outputRoot, valid.id);
  const validPublished = await publishedFiles(validOutputDirectory);
  assert.equal(validPublished.length, 1, "首次完成必须只发布一个不可变版本");
  assert.match(validPublished[0], /\.published-[0-9a-f-]{36}\.json$/i);
  assert.equal(await runFiles(validOutputDirectory).then((files) => files.length), 0);

  await setBehavior("none");
  const empty = await createJob("empty@example.com");
  await waitForJob(empty.id, (job) => job.status === "failed");
  assert.equal((await download(empty.id)).status, 409);

  await setBehavior("truncated");
  const truncated = await createJob("truncated@example.com");
  await waitForJob(truncated.id, (job) => job.status === "failed");
  assert.equal((await download(truncated.id)).status, 409);

  await setBehavior("valid:old");
  const relogin = await createJob("relogin@example.com");
  await waitForJob(relogin.id, (job) => job.status === "completed");
  await setBehavior("none");
  const reloginOutputDirectory = path.join(outputRoot, relogin.id);
  let reloginPublished = await publishedFiles(reloginOutputDirectory);
  assert.equal(reloginPublished.length, 1);
  const firstPublishedPath = path.join(reloginOutputDirectory, reloginPublished[0]);
  const firstPublishedContent = await fs.readFile(firstPublishedPath, "utf8");
  const reloginResponse = await post(`/api/jobs/${relogin.id}/relogin`);
  assert.equal(reloginResponse.status, 200, await reloginResponse.text());
  const reloginFailed = await waitForJob(relogin.id, (job) => job.status === "failed");
  assert.equal(reloginFailed.canDownload, true, "旧正式文件仍可下载，但不能使本次重登成功");
  const oldPayload = await (await download(relogin.id)).json();
  assert.equal(oldPayload.accounts[0].credentials.access_token, "old-access");
  assert.deepEqual(await publishedFiles(reloginOutputDirectory), reloginPublished);
  assert.equal(await fs.readFile(firstPublishedPath, "utf8"), firstPublishedContent);
  assert.deepEqual(await runFiles(reloginOutputDirectory), []);

  await setBehavior("valid:new");
  const validRelogin = await post(`/api/jobs/${relogin.id}/relogin`);
  assert.equal(validRelogin.status, 200, await validRelogin.text());
  await waitForJob(relogin.id, (job) => job.status === "completed");
  const newPayload = await (await download(relogin.id)).json();
  assert.equal(newPayload.accounts[0].credentials.access_token, "new-access");
  reloginPublished = await publishedFiles(reloginOutputDirectory);
  assert.equal(reloginPublished.length, 2, "重新授权成功必须产生第二个不可变版本");
  assert.equal(await fs.readFile(firstPublishedPath, "utf8"), firstPublishedContent);
  assert.deepEqual(await runFiles(reloginOutputDirectory), []);

  await setBehavior("valid:refresh");
  const refreshResponse = await post(`/api/jobs/${relogin.id}/regenerate`);
  assert.equal(refreshResponse.status, 200, await refreshResponse.text());
  await waitForJob(relogin.id, (job) => job.status === "completed");
  const refreshPayload = await (await download(relogin.id)).json();
  assert.equal(refreshPayload.accounts[0].credentials.access_token, "refresh-access");
  const afterRefreshPublished = await publishedFiles(reloginOutputDirectory);
  assert.equal(afterRefreshPublished.length, 3);
  assert.equal(await fs.readFile(firstPublishedPath, "utf8"), firstPublishedContent);

  await setBehavior("none");
  const staleRefresh = await post(`/api/jobs/${relogin.id}/regenerate`);
  assert.equal(staleRefresh.status, 200, await staleRefresh.text());
  await waitForJob(relogin.id, (job) => job.status === "failed");
  const preserved = await (await download(relogin.id)).json();
  assert.equal(preserved.accounts[0].credentials.access_token, "refresh-access");
  assert.deepEqual(await publishedFiles(reloginOutputDirectory), afterRefreshPublished);
  assert.equal(await fs.readFile(firstPublishedPath, "utf8"), firstPublishedContent);
  assert.deepEqual(await runFiles(reloginOutputDirectory), []);

  const selection = [relogin.id, valid.id];
  const combined = await post("/api/jobs/download-batch", { ids: selection });
  assert.equal(combined.status, 200);
  assert.deepEqual((await combined.json()).accounts.map((account) => account.credentials.email), [
    "relogin@example.com", "valid@example.com",
  ]);
  const publishedPath = path.join(validOutputDirectory, validPublished[0]);
  const original = JSON.parse(await fs.readFile(publishedPath, "utf8"));
  const mixed = structuredClone(original);
  mixed.accounts.push({ credentials: { email: "unrelated@example.test" } });
  const substituted = structuredClone(original);
  substituted.accounts[0].credentials.chatgpt_account_id = "other-workspace";
  for (const raw of [JSON.stringify(mixed), JSON.stringify(substituted), "PRIVATE_FIXTURE not JSON"]) {
    await fs.writeFile(publishedPath, raw);
    for (const response of [await download(valid.id), await post("/api/jobs/download-batch", { ids: selection })]) {
      assert.equal(response.status, 409);
      assert.doesNotMatch(await response.text(), /unrelated@example\.test|other-workspace|PRIVATE_FIXTURE|initial-access/);
    }
  }

  console.log("job output generation tests passed");
} catch (error) {
  error.message = `${error.message}\nConsole output:\n${logs}`;
  throw error;
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.race([childExit, delay(2_000)]);
  await fs.rm(outputRoot, { recursive: true, force: true });
  await databaseFixture.close();
}

function requestHeaders(method = "GET") {
  const headers = { cookie };
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["x-csrf-token"] = csrf;
  }
  return headers;
}

async function createJob(email) {
  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: requestHeaders("POST"),
    body: JSON.stringify({ email }),
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  return JSON.parse(text).job;
}

async function post(pathname, body = {}) {
  return fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: requestHeaders("POST"),
    body: JSON.stringify(body),
  });
}

async function setBehavior(value) {
  await fs.writeFile(behaviorFile, `${value}\n`);
}

async function download(jobId) {
  return fetch(`${baseUrl}/api/jobs/${jobId}/download`, { headers: requestHeaders() });
}

async function waitForJson(url, options = {}) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`console exited before startup with code ${child.exitCode}`);
    try {
      const response = await fetch(url, {
        headers: options.cookie ? { cookie: options.cookie } : undefined,
      });
      if (response.ok) return response.json();
    } catch {}
    await delay(100);
  }
  throw new Error(`console did not start at ${url}`);
}

async function waitForJob(jobId, predicate) {
  const deadline = Date.now() + 12_000;
  let lastPage = null;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/jobs`, { headers: requestHeaders() });
    const page = await response.json();
    lastPage = page;
    const job = page.jobs.find((item) => item.id === jobId);
    if (job && predicate(job)) return job;
    await delay(100);
  }
  const logsResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/logs`, { headers: requestHeaders() });
  const logsBody = await logsResponse.json().catch(() => ({}));
  throw new Error(`job ${jobId} did not reach the expected state: ${JSON.stringify(lastPage)} logs=${JSON.stringify(logsBody)}`);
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

async function publishedFiles(directory) {
  return (await fs.readdir(directory))
    .filter((filename) => /\.published-[0-9a-f-]{36}\.json$/i.test(filename))
    .sort();
}

async function runFiles(directory) {
  return (await fs.readdir(directory))
    .filter((filename) => /\.run-[^.]+\.tmp$/i.test(filename))
    .sort();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
