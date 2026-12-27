import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobLocks } from "../src/console/application/job-locks.mjs";
import { createJobService } from "../src/console/application/job-service.mjs";

test("真实巡检定时器终止超时启动态进程，并让排队任务接替槽位", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture(t, { timeoutMs: 50, initialPrompt: "协议仍在启动\n" });
  const first = await fixture.addJob("first", { resultSaved: true });
  const second = await fixture.addJob("second");
  const originalResult = await fs.readFile(first.outputPath, "utf8");
  fixture.service.start();
  await until(() => first.status === "starting");
  assert.equal(second.status, "queued");

  // 不直接调用 reconcile，证明 start() 的定时巡检仍能清理无进展的非交互启动态。
  await until(() => first.status === "canceled" && second.status === "starting");
  assert.deepEqual(fixture.children.get(first.id).signals, ["SIGTERM"]);
  assert.equal(first.child, null);
  assert.match(first.lastError, /没有有效进展/);
  assert.match(first.prompt, /超时/);
  assert.equal(first.resultSaved, true);
  assert.equal(await fs.readFile(first.outputPath, "utf8"), originalResult);
  assert.equal(fixture.service.countActive(), 1);
  assert.ok(fixture.stops.mail.includes(first.id));
  assert.ok(fixture.stops.sms.includes(first.id));
  assert.ok(fixture.stops.released.includes(first.id));
});

test("有效验证码续期，无效输入及持续诊断日志不续期，交互等待不被闲置巡检取消", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture(t);
  const job = await fixture.addJob("input");
  fixture.service.start();
  await until(() => job.status === "email_otp");
  const child = fixture.children.get(job.id);
  job.lastProgressAt = expiredAt();
  const expiredProgress = job.lastProgressAt;
  await assert.rejects(
    fixture.service.submitLocked(job, { action: "email_otp", value: "invalid" }, fixture.principal),
    /6 digits/,
  );
  assert.equal(job.lastProgressAt, expiredProgress);
  await fixture.service.submitLocked(job, { action: "email_otp", value: "123456" }, fixture.principal);
  assert.deepEqual(child.writes, ["123456\n"]);
  assert.notEqual(job.lastProgressAt, expiredProgress);
  await fixture.service.reconcile();
  assert.deepEqual(child.signals, []);

  child.stdout.emit("data", Buffer.from("Email OTP (r=resend, q=quit): "));
  job.lastProgressAt = expiredAt();
  child.stderr.emit("data", Buffer.from("[info] still waiting for input\n"));
  assert.ok(Date.parse(job.updatedAt) > Date.parse(job.lastProgressAt));
  await fixture.service.reconcile();
  assert.equal(job.status, "email_otp");
  assert.equal(job.child, child);
  assert.deepEqual(child.signals, []);
  await fixture.service.cancelScope(job.scope);
  await until(() => job.status === "canceled");
  child.stdout.emit("data", Buffer.from("[5/5] Select workspace\n[ok] Saved sub2api import: fixture.json\n"));
  child.emit("close", 0, null);
  await turn();
  assert.equal(job.status, "canceled");
  assert.equal(job.resultSaved, false);
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("邮箱锁被占用时仍先停止超时进程，解锁后完成取消", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture(t, { initialPrompt: "协议仍在启动\n" });
  const job = await fixture.addJob("locked");
  fixture.service.start();
  await until(() => job.status === "starting");
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const blocked = fixture.service.withLock(job.email, async () => {
    entered();
    await gate;
  });
  await started;
  try {
    job.lastProgressAt = expiredAt();
    await fixture.service.reconcile();
    await until(() => fixture.children.get(job.id).signals.length === 1);
    assert.equal(job.status, "canceling");
  } finally {
    release();
    await blocked;
  }
  await until(() => job.status === "canceled");
  assert.equal(fixture.service.countActive(), 0);
});

test("结果保存收尾阶段不被闲置看门狗打断", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture(t);
  const job = await fixture.addJob("finalizing");
  fixture.service.start();
  await until(() => job.status === "email_otp");
  const child = fixture.children.get(job.id);
  child.stdout.emit("data", Buffer.from("[5/5] Select workspace\n"));
  job.lastProgressAt = expiredAt();
  await fixture.service.reconcile();
  assert.equal(job.status, "finalizing");
  assert.deepEqual(child.signals, []);
});

for (const mode of ["password_add", "totp_setup"]) {
  test(`${mode} 交互等待不触发闲置取消，显式取消仍保存已生效资料`, { timeout: 5_000 }, async (t) => {
    const fixture = await createFixture(t, mode === "totp_setup" ? {
      initialPrompt: "2FA setup OTP (6 digits, q=quit): ",
    } : {});
    const job = await fixture.addJob(mode, { queuedMode: mode, resultSaved: true });
    fixture.service.start();
    await until(() => job.status === (mode === "totp_setup" ? "totp_setup_otp" : "email_otp"));
    const originalResult = await fs.readFile(job.outputPath, "utf8");
    const resultPath = await writeSetupResult(job, mode);
    job.lastProgressAt = expiredAt();
    await fixture.service.reconcile();
    assert.equal(job.status, mode === "totp_setup" ? "totp_setup_otp" : "email_otp");
    assert.deepEqual(fixture.children.get(job.id).signals, []);
    await fixture.service.cancelScope(job.scope);
    await until(() => job.status === "completed" && job.child === null && job.runMode === null);
    await fixture.service.close();

    assert.deepEqual(fixture.children.get(job.id).signals, ["SIGTERM"]);
    assert.equal(fixture.credentials.length, 1);
    assert.equal(job.resultSaved, true);
    assert.equal(await fs.readFile(job.outputPath, "utf8"), originalResult);
    assert.equal(job.lastError, null);
    assert.doesNotMatch(job.logs, /idle-timeout/);
    assert.equal(fixture.service.countActive(), 0);
    if (mode === "password_add") {
      assert.equal(job.password, "fixture-new-password");
      assert.equal(job.passwordAddError, null);
    } else {
      assert.equal(job.totpSecret, "NB2W45DFOIZAQWER");
      assert.equal(job.totpKnownEnabled, true);
      assert.match(job.totpSetupError, /密钥已保留/);
    }
    await assert.rejects(fs.access(resultPath), { code: "ENOENT" });
  });
}

for (const [status, prompt] of [
  ["password", "Password (q=quit): "],
  ["mfa_otp", "2FA OTP (6 digits, q=quit): "],
  ["phone", "Phone number, E.164 format (p=quit): "],
  ["phone_otp", "Phone OTP (r=resend, p=change phone, q=quit): "],
]) {
  test(`${status} 验证停留不会被闲置巡检终止协议进程`, { timeout: 5_000 }, async (t) => {
    const fixture = await createFixture(t, { timeoutMs: 50, initialPrompt: prompt });
    const job = await fixture.addJob(status);
    fixture.service.start();
    await until(() => job.status === status);
    job.lastProgressAt = expiredAt();
    await fixture.service.reconcile();
    assert.equal(job.status, status);
    assert.equal(job.child, fixture.children.get(job.id));
    assert.deepEqual(fixture.children.get(job.id).signals, []);
    await fixture.service.cancelScope(job.scope);
    await until(() => job.status === "canceled");
    assert.deepEqual(fixture.children.get(job.id).signals, ["SIGTERM"]);
    assert.equal(job.child, null);
    assert.equal(fixture.service.countActive(), 0);
    assert.equal(job.lastError, null);
  });
}

for (const stage of ["credentials", "metadata"]) {
  test(`辅助 ${stage} 保存失败时保留超时恢复文件`, { timeout: 5_000 }, async (t) => {
    let rejectSave = true;
    const fixture = await createFixture(t, {
      initialPrompt: "协议仍在运行\n",
      saveCredentials: async () => {
        if (rejectSave && stage === "credentials") throw new Error("fixture save unavailable");
      },
      saveMetadata: async (job) => {
        if (rejectSave && stage === "metadata" && job.status === "completed") {
          throw new Error("fixture save unavailable");
        }
      },
    });
    const job = await fixture.addJob("save-failure", { queuedMode: "password_add", resultSaved: true });
    fixture.service.start();
    await until(() => job.status === "password_add_starting");
    const resultPath = await writeSetupResult(job, "password_add");
    job.lastProgressAt = expiredAt();
    await fixture.service.reconcile();
    await until(() => job.status === "finalizing" && /恢复材料已保留/.test(job.prompt));
    assert.equal(job.child, null);
    assert.equal(job.runMode, "password_add");
    assert.equal(job.pendingNewPassword, "fixture-new-password");
    assert.match(job.lastError, /fixture save unavailable/);
    assert.equal(JSON.parse(await fs.readFile(resultPath, "utf8")).password, "fixture-new-password");
    rejectSave = false;
  });
}

async function createFixture(t, {
  timeoutMs = 300_000,
  saveCredentials = async () => {},
  saveMetadata = async () => {},
  initialPrompt = "Email OTP (r=resend, q=quit): ",
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-idle-"));
  const jobs = new Map();
  const children = new Map();
  const credentials = [];
  const stops = { mail: [], sms: [], released: [] };
  const principal = { kind: "key", id: "fixture", scope: "key:fixture", maxConcurrency: 1 };
  const noop = () => {};
  const service = createJobService({
    jobs, locks: createJobLocks(),
    config: {
      outputRoot: root, workspaceRoot: root, protocolScript: path.join(root, "protocol.mjs"),
      jobIdleTimeoutMs: timeoutMs, closeGraceMs: 20, protocolCleanupTimeoutMs: 200,
    },
    repository: { ensureJobDirectory: noop, removeJobDirectory: noop },
    persistence: {
      insert: noop,
      saveMetadata,
      async saveCredentials(email, value) {
        await saveCredentials(email, value);
        credentials.push({ email, password: value.password, totpSecret: value.totpSecret });
      },
    },
    input: { normalizeLoginCredentials: (value) => value, normalizeTotpSecret: (value) => value },
    mail: {
      baseline: async () => {}, poll: async () => {}, close: async () => {},
      stop: (job) => stops.mail.push(job.id),
    },
    sms: {
      stop: (job) => stops.sms.push(job.id), release: (job) => stops.released.push(job.id),
      poll: async () => {}, complete: noop, close: async () => {},
    },
    runner: {
      start(_script, args) {
        const email = args[args.indexOf("--email") + 1];
        const job = [...jobs.values()].find((value) => value.email === email);
        assert.ok(job);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.signals = [];
        child.writes = [];
        child.stdin = { write: (value) => child.writes.push(value) };
        child.kill = (signal) => {
          child.signals.push(signal);
          queueMicrotask(() => child.emit("close", null, signal));
          return true;
        };
        children.set(job.id, child);
        queueMicrotask(() => child.stdout.emit("data", Buffer.from(initialPrompt)));
        return child;
      },
      terminate: (child, signal) => child.kill(signal),
      waitForCleanup: async () => {},
    },
    access: {
      require: noop,
      checkScope: async () => principal,
      getSettings: () => ({
        limits: { protocol: 1, network: 10, queue: 10, keyQueue: 10, guestQueue: 5 },
        integrations: { proxyEnabled: true, proxyUrl: "http://proxy.fixture.test:8080" },
      }),
    },
    fingerprints: { select: async () => "chrome146" },
    isClosing: () => false,
  });
  t.after(async () => {
    await service.close();
    const relative = path.relative(os.tmpdir(), root);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    service, children, credentials, stops, principal,
    async addJob(id, overrides = {}) {
      const directory = path.join(root, id);
      await fs.mkdir(directory);
      const createdAt = new Date().toISOString();
      const job = {
        id, email: `${id}@example.test`, scope: principal.scope, authorizationMode: "oauth",
        status: "queued", prompt: "已加入任务队列", createdAt, updatedAt: createdAt,
        queuedAt: createdAt, queuedMode: "full", queueRunId: null, operationId: `operation-${id}`,
        runMode: null, runId: null, child: null, logs: "", parserTail: "", resultSaved: false,
        outputPath: path.join(directory, "result.json"),
        checkpointPath: path.join(directory, "checkpoint.json"),
        totpResultPath: path.join(directory, "totp.json"),
        passwordAddResultPath: path.join(directory, "password.json"),
        password: "", totpSecret: "", pendingNewPassword: "fixture-new-password",
        mailApiUrl: "", mailSeenCandidateKeys: new Set(), mailCandidateCounts: new Map(),
        proxyUrl: "http://proxy.fixture.test:8080", smsStatus: "idle",
        environmentAttemptId: `environment-${id}`, environmentProfileId: "chrome146",
        environmentProxyTemplate: "http://proxy.fixture.test:8080",
        ...overrides,
      };
      if (job.resultSaved) {
        await fs.writeFile(job.outputPath, JSON.stringify({
          type: "sub2api-data", accounts: [{ credentials: {
            email: job.email, access_token: "fixture-access", refresh_token: "fixture-refresh", id_token: "fixture-id",
          } }],
        }));
      }
      jobs.set(job.id, job);
      return job;
    },
  };
}

async function writeSetupResult(job, mode) {
  const resultPath = mode === "password_add" ? job.passwordAddResultPath : job.totpResultPath;
  await fs.writeFile(resultPath, JSON.stringify({
    version: 1, email: job.email, scope: job.scope, operation_id: job.operationId,
    ...(mode === "password_add" ? { password: job.pendingNewPassword } : {
      secret: "NB2W45DFOIZAQWER", otpauth_uri: "otpauth://totp/fixture?secret=NB2W45DFOIZAQWER",
      activation_succeeded: true, activation_mode: "automatic",
    }),
  }));
  return resultPath;
}

function expiredAt() {
  return new Date(Date.now() - 300_001).toISOString();
}

function turn() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function until(predicate) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("fixture did not reach expected state within 3000ms");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
