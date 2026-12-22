import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createDatabaseFixture,
  seedAuthorizationProxy,
  seedPublicAccess,
  writeMasterKeyFile,
} from "./helpers/database-fixture.mjs";
import { createSessionClient } from "./helpers/admin-fixture.mjs";

const root = path.resolve(import.meta.dirname, "..");
const clientId = "fixture-client-0000000000000001";

test("Session Studio 兼容接口连接真实本地队列、验证码与下载", { timeout: 60_000 }, async (t) => {
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-compat-"));
  const databaseFixture = await createDatabaseFixture(null, { startDatabase: false });
  await seedPublicAccess(databaseFixture.pool);
  await seedAuthorizationProxy(databaseFixture.pool, databaseFixture.masterKey);
  await databaseFixture.releaseSetup();
  const masterKeyFile = await writeMasterKeyFile(outputRoot, databaseFixture.masterKey);
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [
    path.join(root, "test", "console-test-entry.mjs"), "--port", String(port),
  ], {
    cwd: root,
    env: {
      ...process.env,
      ...databaseFixture.env,
      SUB_CONVERT_MASTER_KEY_FILE: masterKeyFile,
      ONBOARDING_OUTPUT_ROOT: outputRoot,
      ONBOARDING_PROTOCOL_SCRIPT: path.join(root, "test", "mock-protocol-login.mjs"),
      TOSUB2_TLS_PROFILE: "chrome142",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const client = createSessionClient(() => base);
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const response = await fetch(`${base}/api/bootstrap`);
        if (response.ok) break;
      } catch {}
      await delay(100);
    }
    const session = await client.guest();
    assert.equal(session.status, 201, `本地服务启动失败：${logs}`);
    const headers = () => ({
      "content-type": "application/json",
      cookie: client.cookie,
      "x-csrf-token": client.csrf,
      "x-session-studio-client": clientId,
    });
    async function post(body, { client = clientId, signal } = {}) {
      const response = await fetch(`${base}/api/v1/relogin`, {
        method: "POST", headers: { ...headers(), "x-session-studio-client": client },
        body: JSON.stringify(body), signal,
      });
      const text = await response.text();
      const data = response.headers.get("content-type").includes("ndjson")
        ? text.trim().split("\n").map((line) => JSON.parse(line))
        : JSON.parse(text);
      if (Array.isArray(data)) {
        assert.equal(data.filter((event) => event.type === "result").length, 1);
        assert.equal(data.at(-1).type, "result");
        return { response, result: data.at(-1).payload, events: data };
      }
      return { response, result: data };
    }
    await t.test("新路由沿用 Cookie Session 鉴权", async () => {
      const response = await fetch(`${base}/api/v1/relogin`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      assert.equal(response.status, 401);
      const capabilities = await fetch(`${base}/api/v1/studio/capabilities`, { headers: headers() });
      assert.equal(capabilities.status, 200);
      assert.equal((await capabilities.json()).mfa.local, true);
    });
    await t.test("密码重登 NDJSON 最终返回真实 mock 导出三项凭据", async () => {
      const { result, events } = await post({
        action: "start", email: "reference-login@example.test", auth_mode: "password", password: "FIXTURE_PASSWORD",
      });
      assert.equal(result.status, "completed");
      assert.equal(result.credential.email, "reference-login@example.test");
      assert.equal(result.credential.access_token, "test-access-reference-login@example.test");
      assert.ok(result.credential.refresh_token);
      assert.ok(result.credential.id_token);
      assert.ok(events.some((event) => event.type === "progress"));
      const jobs = await (await fetch(`${base}/api/jobs`, { headers: headers() })).json();
      assert.ok(jobs.jobs.some((job) => job.id === result.job_id && job.canDownload));
      assert.equal(JSON.stringify(jobs).includes("FIXTURE_PASSWORD"), false);
    });
    await t.test("邮箱 challenge 支持同一会话两次输入与客户端绑定", async () => {
      const started = await post({
        action: "start", email: "wrong-email-otp-console@example.com", auth_mode: "email_otp",
      });
      const id = started.result.challenge.id;
      assert.equal(started.result.challenge.type, "email_otp");
      const stranger = await post({ action: "resume", challenge_id: id, email_code: "123456" }, {
        client: "fixture-stranger-0000000000001",
      });
      assert.equal(stranger.response.status, 410);
      const first = await post({ action: "resume", challenge_id: id, email_code: "123456" });
      assert.equal(first.result.challenge.id, id);
      const second = await post({ action: "resume", challenge_id: id, email_code: "654321" });
      assert.equal(second.result.status, "completed");
      assert.match(second.result.credential.access_token, /^email-otp-retried-access-/);
    });
    await t.test("手机 challenge 顺序返回号码和验证码并继续同一任务", async () => {
      const started = await post({
        action: "start", email: "manual-phone-automation@example.com", auth_mode: "password", password: "FIXTURE_PASSWORD",
      });
      const id = started.result.challenge.id;
      assert.equal(started.result.challenge.type, "phone_number");
      const sent = await post({
        action: "resume", challenge_id: id, challenge_type: "phone_number",
        phone_number: "+14155552671", phone_channel: "sms",
      });
      assert.equal(sent.result.challenge.type, "phone_otp");
      assert.equal(sent.result.challenge.id, id);
      const validated = await post({
        action: "resume", challenge_id: id, challenge_type: "phone_otp", phone_code: "123456",
      });
      assert.equal(validated.result.status, "completed");
    });
    await t.test("密码 MFA 当前码自动提交，清空接口不删已保存任务", async () => {
      const { result } = await post({
        action: "start", email: "mfa-prompt@example.com", auth_mode: "password_mfa",
        password: "FIXTURE_PASSWORD", mfa_code: "123456",
      });
      assert.equal(result.status, "completed");
      assert.match(result.credential.access_token, /^mfa-login-access-/);
      const reset = await fetch(`${base}/privacy-reset`);
      assert.equal(reset.status, 204);
      const jobs = await (await fetch(`${base}/api/jobs`, { headers: headers() })).json();
      assert.ok(jobs.jobs.some((job) => job.id === result.job_id));
    });
    await t.test("取消登录会终止任务并使 challenge 失效", async () => {
      const { result } = await post({
        action: "start", email: "wrong-email-otp-console@example.com", auth_mode: "email_otp",
      });
      const id = result.challenge.id;
      const cancelled = await post({ action: "cancel", challenge_id: id });
      assert.equal(cancelled.result.status, "cancelled");
      const expired = await post({ action: "resume", challenge_id: id, email_code: "123456" });
      assert.equal(expired.response.status, 410);
      const jobs = await (await fetch(`${base}/api/jobs`, { headers: headers() })).json();
      assert.equal(jobs.jobs.find((job) => job.id === result.job_id).status, "canceled");
    });
    await t.test("无 MFA 密钥与上游时明确返回未找到", async () => {
      const response = await fetch(`${base}/api/v1/mfa/lookup`, {
        method: "POST", headers: headers(), body: JSON.stringify({ email: "missing@example.test" }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).found, false);
    });
  } finally {
    if (child.connected) child.send({ type: "test-shutdown" });
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 8000);
    await exited;
    clearTimeout(timer);
    const absoluteRoot = path.resolve(outputRoot);
    assert.ok(absoluteRoot.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    await fs.rm(absoluteRoot, { recursive: true, force: true });
    await databaseFixture.close();
  }
});
