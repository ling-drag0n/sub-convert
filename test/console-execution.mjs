import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createJobExecution } from "../src/console/application/job-execution.mjs";
import { createJobQueue } from "../src/console/application/job-queue.mjs";
import { isActiveStatus, occupiesActiveSlot } from "../src/console/domain/job-state.mjs";
import { selectFingerprintProfile } from "../src/fingerprint-profiles.mjs";

test("缺少代理时执行器拒绝启动协议进程", async (t) => {
  const fixture = await createFixture({ getProxyPoolImpl: () => null });
  t.after(fixture.cleanup);
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  assert.equal(fixture.runner.calls.length, 0);
  assert.equal(fixture.job.status, "failed");
  assert.match(fixture.job.lastError, /请填写授权代理/);
  assert.equal(fixture.job.environmentAttemptId, null);
});

test("恢复环境缺少冻结代理时拒绝启动，不重新分配代理", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  fixture.job.environmentAttemptId = "checkpoint-attempt";
  fixture.job.environmentProfileId = "chrome146";
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  assert.equal(fixture.runner.calls.length, 0);
  assert.equal(fixture.calls.fingerprintSelections, 0);
  assert.match(fixture.job.lastError, /请填写授权代理/);
});

test("执行器启动完整授权，合并 stdout/stderr 并原子发布新结果", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, runner, calls, child, job } = fixture;

  await execution.prepare(job, "full", "queue-1");

  assert.equal(runner.calls[0].args[0], fixture.config.protocolScript);
  assert.deepEqual(runner.calls[0].args[1], [
    "--email",
    job.email,
    "--output-mode",
    "sub2api",
    "--sub2api-out",
    job.runOutputPath,
    "--checkpoint",
    job.checkpointPath,
    "--resume-checkpoint",
    job.checkpointPath,
    "--verbose",
  ]);
  assert.equal(runner.calls[0].options.cwd, fixture.config.workspaceRoot);
  assert.equal(runner.calls[0].options.env.CHATGPT_LOGIN_PASSWORD, "");
  assert.equal(runner.calls[0].options.env.TOSUB2_TLS_PROFILE, "chrome146");
  assert.equal(runner.calls[0].options.env.SUB_CONVERT_ENVIRONMENT_PROFILE_ID, "chrome146");
  assert.equal(
    runner.calls[0].options.env.SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID,
    job.environmentAttemptId,
  );

  child.stdout.emit("data", Buffer.from("[3/5] Email OTP page reached.\n"));
  child.stderr.emit("data", Buffer.from("[5/5] Select workspace\n"));
  assert.equal(job.status, "finalizing");
  assert.match(job.logs, /\[3\/5\] Email OTP page reached/);
  assert.match(job.logs, /\[5\/5\] Select workspace/);

  await writeOutput(job.runOutputPath, job.email);
  child.emit("close", 0, null);
  await fixture.succeeded;

  assert.equal(job.status, "completed");
  assert.equal(job.prompt, "授权完成，可以下载导入文件");
  assert.equal(job.resultSaved, true);
  assert.equal(job.runMode, null);
  assert.equal(job.runId, null);
  assert.equal(await fs.stat(job.outputPath).then(() => true), true);
  await assert.rejects(fs.stat(job.runOutputPath), { code: "ENOENT" });
  assert.equal(calls.success.length, 1);
  assert.equal(calls.failure.length, 0);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.ok(calls.persistenceSaves >= 1);

});

test("密码优先的实际提交日志同步到自动授权记录，不依赖密码页提示", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  job.password = "fixture-password";

  await execution.prepare(job, "full", "queue-1");
  child.stdout.emit("data", Buffer.from("[login] Password-first: submitting configured "));
  child.stdout.emit("data", Buffer.from("password on the current authentication session.\n"));

  assert.equal(job.authAutomationAttempt.requirements.password, true);
  assert.equal(job.authAutomationAttempt.automatic.password, true);
  assert.equal(job.authAutomationAttempt.requirements.emailOtp, false);
});

test("自动 TOTP 后转邮箱验证码时保持可输入，stderr 不破坏分块提示", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  job.mailApiUrl = "";
  job.totpSecret = "FIXTURE_TOTP_SECRET";
  await execution.prepare(job, "full", "queue-1");

  child.stdout.emit("data", Buffer.from(
    "[mfa] TOTP 2FA challenge reached.\n"
    + "[mfa] Generated a 6-digit code from the configured 2FA key.\n"
    + "[login] Upstream requires email verification after the TOTP submission.\n"
    + "[email-otp-requested-at] 2026-12-19T22:34:30.740Z\n"
    + "[3/5] Email OTP page reached. Enter code, or type r to resend.\n"
    + "Email OTP (r=resend, ",
  ));
  child.stderr.emit("data", Buffer.from("[info] fixture diagnostic\n"));
  child.stdout.emit("data", Buffer.from("q=quit): "));

  assert.equal(job.status, "email_otp");
  assert.equal(job.prompt, "请输入邮箱验证码");
  assert.equal(job.mailOtpRequestedAt, Date.parse("2026-12-19T22:34:30.740Z"));
  assert.equal(job.authAutomationAttempt.requirements.emailOtp, true);
  assert.equal(job.authAutomationAttempt.automatic.mfa, true);
  child.stderr.emit("data", Buffer.from("[info] waiting for user input\n"));
  assert.equal(job.status, "email_otp");
});

test("固定邮件集成没有账号级 URL 时，启动前仍执行邮箱基线读取", async (t) => {
  let baselineCalls = 0;
  const fixture = await createFixture({
    baseline: async () => { baselineCalls += 1; },
  });
  t.after(fixture.cleanup);
  fixture.job.mailApiUrl = "";
  fixture.job.mailIntegration = {
    source: "personal",
    config: { method: "GET", url: "https://mail.fixture.test/inbox", headers: {} },
  };

  await fixture.execution.prepare(fixture.job, "full", "queue-1");

  assert.equal(baselineCalls, 1);
});

test("协议退出时处理没有末尾换行的完整错误，不丢失失败原因", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from("[error] fixture unterminated failure"));
  child.emit("close", 1, null);
  await fixture.failed;
  assert.equal(job.status, "failed");
  assert.equal(job.lastError, "fixture unterminated failure");
});

test("账号删除或停用失败直接清理进程且不改成用户取消", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  const message = "You do not have an account because it has been deleted or deactivated.";
  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from(`[error] ${message}\n`));

  await fixture.failed;
  await waitForRunFinalization(execution, job);
  assert.equal(child.killed, "SIGTERM");
  assert.equal(execution.hasRun(job), false);
  assert.equal(job.status, "failed");
  assert.equal(job.prompt, "流程失败");
  assert.equal(job.lastError, message);
  assert.equal(job.autoRepairBlocked, true);
  assert.equal(job.autoRepairBlockedReason, message);
  assert.equal(fixture.calls.failure.length, 1);
});

test("刷新令牌成功生成新结果时释放环境", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job, calls } = fixture;
  job.resultSaved = true;

  await execution.prepare(job, "refresh", "queue-1");
  await writeOutput(job.runOutputPath, job.email);
  child.emit("close", 0, null);
  await fixture.succeeded;

  assert.equal(job.status, "completed");
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
});

test("完成元数据保存期间取消，不触发成功通知且 stop 不等待已退出进程", { timeout: 5_000 }, async (t) => {
  let entered;
  let release;
  const saving = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const fixture = await createFixture({
    saveMetadataImpl: async (job) => {
      if (job.status === "completed") {
        entered();
        await gate;
      }
    },
  });
  t.after(async () => { release(); await fixture.cleanup(); });
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  await writeOutput(fixture.job.runOutputPath, fixture.job.email);
  fixture.child.emit("close", 0, null);
  await saving;
  const previousOutput = fixture.job.outputPath;
  assert.equal(fixture.execution.hasRun(fixture.job), true);
  fixture.job.runId = "canceling-run";
  fixture.job.queueRunId = null;
  fixture.job.status = "canceling";
  await fixture.execution.stop(fixture.job);
  release();
  await waitForRunFinalization(fixture.execution, fixture.job);
  assert.equal(fixture.calls.success.length, 0);
  assert.equal(fixture.job.status, "canceling");
  assert.equal(fixture.job.outputPath, previousOutput);
  assert.equal(fixture.job.resultSaved, false);
  assert.equal((await fs.readdir(path.dirname(previousOutput)))
    .filter((filename) => filename.includes(".published-")).length, 0);
  assert.equal(fixture.execution.hasRun(fixture.job), false);
});

test("执行器为 refresh、totp_setup、password_add 生成独立协议参数", async () => {
  const cases = [
    {
      mode: "refresh",
      expected: (job) => [
        "--refresh-sub2api",
        job.outputPath,
        "--sub2api-out",
        job.runOutputPath,
        "--verbose",
      ],
    },
    {
      mode: "totp_setup",
      expected: (job) => [
        "--email",
        job.email,
        "--setup-totp",
        "--totp-result",
        job.totpResultPath,
        "--resume-checkpoint",
        job.checkpointPath,
        "--verbose",
      ],
    },
    {
      mode: "password_add",
      expected: (job) => [
        "--email",
        job.email,
        "--add-password",
        "--password-add-result",
        job.passwordAddResultPath,
        "--resume-checkpoint",
        job.checkpointPath,
        "--verbose",
      ],
    },
  ];

  for (const { mode, expected } of cases) {
    const fixture = await createFixture();
    fixture.job.runMode = null;
    fixture.job.resultSaved = mode === "refresh";
    fixture.job.runOutputSaved = false;
    fixture.job.totpSetupResumesAuthorization = mode === "totp_setup";
    fixture.job.passwordAddResumesAuthorization = mode === "password_add";
    await fixture.execution.prepare(fixture.job, mode, "queue-1");
    assert.deepEqual(fixture.runner.calls[0].args[1], expected(fixture.job));
    await fixture.cleanup();
  }
});

test("全部活跃任务准备失败后仍自动推进剩余排队任务", { timeout: 5_000 }, async (t) => {
  let releaseFailures;
  const failureGate = new Promise((resolve) => { releaseFailures = resolve; });
  let queue;
  const fixture = await createFixture({
    baseline: async (job) => {
      if (job.id === "capacity-20") return;
      await failureGate;
      throw new Error("fixture preparation failure");
    },
    scheduleImpl: () => queue.schedule(),
  });
  t.after(() => { releaseFailures(); });
  t.after(fixture.cleanup);
  const jobs = new Map(Array.from({ length: 21 }, (_, index) => {
    const id = `capacity-${index}`;
    return [id, {
      ...fixture.job, id, email: `${id}@example.test`, status: "queued", queueRunId: null,
      queuedAt: new Date(index * 1000).toISOString(),
    }];
  }));
  const preparations = [];
  queue = createJobQueue({
    jobs, isActive: isActiveStatus, occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob: (...args) => {
      const preparation = fixture.execution.prepare(...args);
      preparations.push(preparation);
      return preparation;
    },
    getLimits: () => ({ protocol: 20 }),
    checkScope: () => ({
      kind: "key",
      id: "capacity-key",
      scope: "key:capacity-key",
      maxConcurrency: 20,
      modules: ["authorization"],
    }),
    networkCount: () => 0,
  });
  queue.schedule();
  while (preparations.length < 20) await new Promise((resolve) => setImmediate(resolve));
  assert.equal([...jobs.values()].filter(occupiesActiveSlot).length, 20);
  assert.equal(jobs.get("capacity-20").status, "queued");
  const failedPreparations = [...preparations];
  releaseFailures();
  await Promise.all(failedPreparations);
  assert.equal(fixture.calls.failure.length, 20);
  assert.equal(jobs.get("capacity-20").status, "starting");
  while (fixture.runner.started.length < 1) await new Promise((resolve) => setImmediate(resolve));
  await Promise.all(preparations);
  assert.equal(fixture.runner.started.length, 1);
});

test("协议启动同步抛错后释放槽位并继续调度", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  fixture.runner.start = () => { throw new Error("fixture spawn failure"); };
  await fixture.execution.prepare(fixture.job, "refresh", "queue-1");
  assert.equal(fixture.job.status, "failed");
  assert.equal(fixture.calls.failure.length, 1);
  assert.equal(fixture.calls.schedules, 1);
});

test("协议启动异步报错并关闭后仍继续调度", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  fixture.child.emit("error", new Error("fixture asynchronous spawn failure"));
  fixture.child.emit("close", -2, null);
  await fixture.failed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.job.status, "failed");
  assert.equal(fixture.calls.failure.length, 1);
  assert.equal(fixture.calls.schedules, 1);
});

test("旧准备任务晚失败不改写或重新调度新代次", { timeout: 5_000 }, async (t) => {
  let enteredBaseline;
  let rejectBaseline;
  const entered = new Promise((resolve) => { enteredBaseline = resolve; });
  const baseline = new Promise((_resolve, reject) => { rejectBaseline = reject; });
  const fixture = await createFixture({
    baseline: () => { enteredBaseline(); return baseline; },
  });
  t.after(fixture.cleanup);
  const preparing = fixture.execution.prepare(fixture.job, "full", "queue-1");
  await entered;
  fixture.job.queueRunId = "queue-2";
  rejectBaseline(new Error("fixture stale preparation failure"));
  await preparing;
  assert.equal(fixture.job.status, "starting");
  assert.equal(fixture.job.queueRunId, "queue-2");
  assert.equal(fixture.calls.failure.length, 0);
  assert.equal(fixture.calls.schedules, 0);
});

test("旧授权进程的事件不能覆盖新 run，未变化的 seed 输出不能发布", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, runner, job } = fixture;
  const oldOutput = await writeOutput(job.outputPath, job.email);
  job.status = "starting";
  job.resultSaved = true;
  job.queueRunId = "queue-1";

  await execution.prepare(job, "full", "queue-1");
  const firstChild = runner.started[0];
  const firstRunId = job.runId;
  const firstTempPath = job.runOutputPath;

  job.queueRunId = "queue-2";
  job.runMode = null;
  await execution.prepare(job, "full", "queue-2");
  const secondChild = runner.started[1];
  assert.notEqual(job.runId, firstRunId);
  assert.notEqual(job.runOutputPath, firstTempPath);

  firstChild.stdout.emit("data", Buffer.from("[error] stale process output\n"));
  firstChild.emit("close", 0, null);
  await fixture.flush();
  assert.notEqual(job.lastError, "stale process output");

  secondChild.emit("close", 0, null);
  await fixture.failed;

  assert.equal(job.status, "failed");
  assert.match(job.lastError, /授权结果校验失败：协议进程退出时没有生成新的导入文件/);
  assert.equal(await fs.readFile(job.outputPath, "utf8"), oldOutput);
  assert.equal(fixture.calls.failure.length, 1);

});

test("旧 run 延迟写入旧输出并退出成功时不能发布到新 run", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, runner, job } = fixture;
  const originalOutput = await writeOutput(job.outputPath, job.email);
  job.status = "starting";
  job.resultSaved = true;
  job.queueRunId = "queue-1";

  await execution.prepare(job, "full", "queue-1");
  const firstChild = runner.started[0];
  const firstRunId = job.runId;
  const firstTempPath = job.runOutputPath;

  job.queueRunId = "queue-2";
  job.runMode = null;
  await execution.prepare(job, "full", "queue-2");
  const secondChild = runner.started[1];
  const secondRunId = job.runId;
  const secondTempPath = job.runOutputPath;
  assert.notEqual(job.runId, firstRunId);
  assert.notEqual(secondTempPath, firstTempPath);

  await fs.writeFile(firstTempPath, "stale-old-run-output");
  firstChild.emit("close", 0, null);
  await fixture.flush();

  assert.equal(job.status, "starting");
  assert.equal(job.runId, secondRunId);
  assert.equal(await fs.readFile(job.outputPath, "utf8"), originalOutput);
  await assert.rejects(fs.stat(firstTempPath), { code: "ENOENT" });
  assert.equal(await fs.readFile(secondTempPath, "utf8"), originalOutput);

  secondChild.emit("close", 0, null);
  await fixture.failed;
  assert.equal(job.status, "failed");
  assert.match(job.lastError, /授权结果校验失败：协议进程退出时没有生成新的导入文件/);

});

test("旧 run 的 seed 写入完成后不覆盖新 run 的指纹或临时文件", async () => {
  const fixture = await createFixture();
  const { execution, job } = fixture;
  const previous = await writeOutput(job.outputPath, job.email);
  job.resultSaved = true;
  let releaseSeed;
  let reportSeed;
  const seedBlocked = new Promise((resolve) => { reportSeed = resolve; });
  const seedReleased = new Promise((resolve) => { releaseSeed = resolve; });
  const writeFile = fs.writeFile;
  let firstSeed = true;
  fs.writeFile = async (file, ...args) => {
    if (String(file).includes(".run-") && firstSeed) {
      firstSeed = false;
      reportSeed();
      await seedReleased;
    }
    return writeFile.call(fs, file, ...args);
  };
  const first = execution.prepare(job, "full", "queue-1");
  try {
    await seedBlocked;
    const stalePath = job.runOutputPath;
    await writeFile.call(fs, job.outputPath, previous.replace("access-token", "newer-access-token"));
    job.operationId = "new-operation";
    job.queueRunId = "queue-2";
    await execution.prepare(job, "full", "queue-2");
    const currentPath = job.runOutputPath;
    const currentHash = job.runOutputSeedHash;
    releaseSeed();
    await first;
    assert.notEqual(currentPath, stalePath);
    assert.equal(job.runOutputSeedHash, currentHash);
    assert.match(await fs.readFile(currentPath, "utf8"), /newer-access-token/);
    await assert.rejects(fs.access(stalePath), { code: "ENOENT" });
    assert.equal(fixture.runner.started.length, 1);
  } finally {
    fs.writeFile = writeFile;
    releaseSeed();
    await first;
    await fixture.cleanup();
  }
});

test("短信发送失败后重新出现手机号提示时保留换号文案和错误", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from(
    "[warn] Could not send SMS to +60111111111: suspicious behavior\n",
  ));
  child.stdout.emit("data", Buffer.from("Phone number, E.164 format (p=quit): "));
  assert.equal(job.status, "phone");
  assert.match(job.prompt, /更换手机号/);
  assert.match(job.phoneError, /手机号触发了风控/);
  assert.equal(job.currentPhone, "+60111111111");
});

test("协议观察器将手机号失效提交通过邮箱锁转发到命令层", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;
  job.status = "phone_otp";
  job.currentPhone = "+60123456789";
  job.smsStatus = "submitted";
  job.smsOrderId = "order-1";
  job.smsNumber = job.currentPhone;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit(
    "data",
    Buffer.from("[warn] Phone OTP validation failed: phone_recently_used\n"),
  );
  await fixture.flush();

  assert.deepEqual(calls.submissions, [{
    email: job.email,
    body: { action: "change_phone", value: "" },
    options: { preservePhoneError: true },
  }]);
  assert.equal(job.phoneError, "该手机号近期已被使用，已停止重复提交，请更换手机号");

  await fixture.cleanup();
});

test("代理重试终止时旧 close 不会恢复检查点或重复失败通知", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;
  job.proxyUrl = "http://user:password@proxy.example:8080";
  await execution.prepare(job, "full", "queue-1");
  await fs.writeFile(job.checkpointPath, JSON.stringify({ stage: "email_verified" }));
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_RISK_CONTROL\n"));
  await fixture.flush();
  assert.equal(job.status, "failed");
  assert.match(job.lastError, /未配置 \{sid\} 会话模板/);
  assert.equal(calls.failure.length, 1);
  assert.equal(calls.enqueues.length, 0);
  assert.equal(calls.schedules, 1);
  await fixture.cleanup();
});

test("安全校验重建结算旧 Attempt 并在下一轮选择新 Profile", async () => {
  const profiles = ["chrome146", "chrome145"];
  const fixture = await createFixture({
    selectProfileImpl: async () => profiles.shift(),
  });
  const { execution, child, job, calls } = fixture;

  await execution.prepare(job, "full", "queue-1");
  const firstAttempt = job.environmentAttemptId;
  job.loginCheckpointAvailable = true;
  await fs.writeFile(job.checkpointPath, JSON.stringify({ stage: "email_verified" }));
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_RISK_CONTROL\n"));
  await fixture.flush();

  assert.equal(calls.enqueues.length, 1);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.equal(job.loginCheckpointAvailable, false);
  await assert.rejects(fs.access(job.checkpointPath));

  job.status = "starting";
  job.queueRunId = "queue-2";
  await execution.prepare(job, "full", "queue-2");

  assert.notEqual(job.environmentAttemptId, firstAttempt);
  assert.equal(job.environmentProfileId, "chrome145");
  assert.equal(calls.fingerprintSelections, 2);
  await fixture.cleanup();
});

test("代理连接失败复用原 Attempt", async () => {
  const fixture = await createFixture({
    config: { proxyRetryBaseMs: 1, proxyRetryMaxMs: 1 },
  });
  const { execution, child, job, calls } = fixture;
  job.proxyUrl = "http://user-sid-session01:password@proxy.example:8080";

  await execution.prepare(job, "full", "queue-1");
  const attempt = job.environmentAttemptId;
  const profile = job.environmentProfileId;
  await fs.writeFile(job.checkpointPath, JSON.stringify({ stage: "email_verified" }));
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_CONNECTION_RETRY\n"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await fixture.flush();

  assert.equal(job.environmentAttemptId, attempt);
  assert.equal(job.environmentProfileId, profile);
  assert.equal(calls.fingerprintSelections, 1);
  assert.equal(await fs.stat(job.checkpointPath).then(() => true, () => false), true);
  await fixture.cleanup();
});

test("关闭默认代理池不改变已有 Attempt，下一轮新环境则被拒绝", async (t) => {
  let pool = "http://fixture-{sid}:pass@proxy.fixture:8080";
  const fixture = await createFixture({
    getProxyPoolImpl: () => pool,
    config: { proxyRetryBaseMs: 1, proxyRetryMaxMs: 1 },
  });
  t.after(fixture.cleanup);
  const { execution, job, child, runner } = fixture;
  await execution.prepare(job, "full", "queue-1");
  const attempt = job.environmentAttemptId;
  const template = job.environmentProxyTemplate;
  pool = null;
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_CONNECTION_RETRY\n"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  await fixture.flush();
  assert.equal(fixture.calls.enqueues.length, 1);
  job.status = "starting";
  job.queueRunId = "queue-2";
  await execution.prepare(job, "full", "queue-2");
  assert.equal(runner.calls.length, 2);
  assert.equal(job.environmentAttemptId, attempt);
  assert.equal(job.environmentProxyTemplate, template);
  await writeOutput(job.runOutputPath, job.email);
  runner.started[1].emit("close", 0, null);
  await fixture.succeeded;
  assert.equal(job.environmentAttemptId, null);
  job.status = "starting";
  job.queueRunId = "queue-3";
  await execution.prepare(job, "full", "queue-3");
  assert.equal(runner.calls.length, 2);
  assert.match(job.lastError, /请填写授权代理/);
});

test("代理池新 Attempt 选择下一条模板，同一 Attempt 的协议环境保持模板不变", async () => {
  const fixture = await createFixture({
    getProxyPoolImpl: () => [
      "http://user:{sid}@proxy-a.example:8080",
      "http://user:{sid}@proxy-b.example:8080",
    ].join("\n"),
  });
  const { execution, child, job, runner } = fixture;

  await execution.prepare(job, "full", "queue-1");
  const firstTemplate = job.environmentProxyTemplate;
  const firstAttempt = job.environmentAttemptId;
  assert.match(firstTemplate, /proxy-a\.example/);
  assert.equal(runner.calls[0].options.env.CHATGPT_PROXY_URL, firstTemplate);

  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_RISK_CONTROL\n"));
  await fixture.flush();
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProxyTemplate, null);

  job.status = "starting";
  job.queueRunId = "queue-2";
  await execution.prepare(job, "full", "queue-2");
  assert.notEqual(job.environmentAttemptId, firstAttempt);
  assert.match(job.environmentProxyTemplate, /proxy-b\.example/);
  assert.notEqual(runner.calls.at(-1).options.env.CHATGPT_PROXY_URL, firstTemplate);
  await fixture.cleanup();
});

test("取消期间延迟返回的指纹选择不会绑定环境或启动协议进程", async () => {
  let resolveProfile;
  const profilePending = new Promise((resolve) => { resolveProfile = resolve; });
  const fixture = await createFixture({
    selectProfileImpl: () => profilePending,
    getProxyPoolImpl: () => "http://user:{sid}@proxy-a.example:8080",
  });
  const { execution, job, runner } = fixture;

  const preparing = execution.prepare(job, "full", "queue-1");
  await new Promise((resolve) => setImmediate(resolve));
  job.status = "canceled";
  job.queueRunId = null;
  resolveProfile("chrome146");
  await preparing;

  assert.equal(runner.calls.length, 0);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.equal(job.environmentProxyTemplate, null);
  await fixture.cleanup();
});

test("旧队列代次的延迟指纹选择不会覆盖新 Attempt，也不会消耗代理池节点", async () => {
  let resolveOldProfile;
  const oldProfilePending = new Promise((resolve) => { resolveOldProfile = resolve; });
  let selections = 0;
  const fixture = await createFixture({
    selectProfileImpl: () => {
      selections += 1;
      return selections === 1 ? oldProfilePending : "chrome145";
    },
    getProxyPoolImpl: () => [
      "http://user:{sid}@proxy-a.example:8080",
      "http://user:{sid}@proxy-b.example:8080",
    ].join("\n"),
  });
  const { execution, job, runner } = fixture;

  const oldPreparing = execution.prepare(job, "full", "queue-1");
  await new Promise((resolve) => setImmediate(resolve));
  job.status = "starting";
  job.queueRunId = "queue-2";

  await execution.prepare(job, "full", "queue-2");
  const newAttempt = job.environmentAttemptId;
  assert.equal(job.environmentProfileId, "chrome145");
  assert.match(job.environmentProxyTemplate, /proxy-a\.example/);
  assert.equal(runner.calls.length, 1);

  resolveOldProfile("chrome146");
  await oldPreparing;

  assert.equal(job.environmentAttemptId, newAttempt);
  assert.equal(job.environmentProfileId, "chrome145");
  assert.match(job.environmentProxyTemplate, /proxy-a\.example/);
  assert.equal(runner.calls.length, 1);
  await fixture.cleanup();
});

test("TLS_PROFILE_UNSUPPORTED 明确失败并销毁旧环境", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;

  await execution.prepare(job, "full", "queue-1");
  await fs.writeFile(job.checkpointPath, JSON.stringify({ stage: "email_verified" }));
  child.stderr.emit("data", Buffer.from(
    "[error] TLS_PROFILE_UNSUPPORTED: TLS profile chrome999 is not supported\n",
  ));
  child.stderr.emit("data", Buffer.from(
    "[error] TLS_PROFILE_UNSUPPORTED: TLS profile chrome999 is not supported\n",
  ));
  child.emit("close", 1, null);
  await fixture.failed;
  await fixture.flush();

  assert.equal(job.status, "failed");
  assert.equal(job.loginCheckpointAvailable, false);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.equal(await fs.stat(job.checkpointPath).then(() => true, () => false), false);
  await fixture.cleanup();
});

test("TLS_PROFILE_MISMATCH 明确失败", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from(
    "[error] TLS_PROFILE_MISMATCH: TLS worker selected chrome145 instead of requested chrome146\n",
  ));
  child.emit("close", 1, null);
  await fixture.failed;
  await fixture.flush();

  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  await fixture.cleanup();
});

test("Sentinel 环境构造失败销毁环境", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from(
    "[profile-security-check-required] Could not generate the Sentinel security token: loader failed\n",
  ));
  await fixture.flush();
  child.emit("close", 1, null);
  await fixture.failed;
  await fixture.flush();

  assert.equal(calls.enqueues.length, 0);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  await fixture.cleanup();
});

test("安全校验信息不完整时终止本轮，不自动恢复检查点或发布迟到结果", async (t) => {
  const fixture = await createFixture({ childOptions: { closeOnSigterm: false } });
  t.after(() => fixture.cleanup());
  const { execution, child, job, calls } = fixture;
  await execution.prepare(job, "full", "queue-1");
  await fs.writeFile(job.checkpointPath, "fixture");
  child.stderr.emit("data", Buffer.from("[verification-stop"));
  child.stderr.emit("data", Buffer.from("ped:security_verification_incomplete] Review required\n"));
  child.emit("close", 0, null);
  await waitForRunFinalization(execution, job);
  assert.equal(job.status, "failed");
  assert.equal(job.verificationFailure, "security_verification_incomplete");
  assert.equal(job.prompt, "登录安全校验未完成");
  assert.match(job.lastError, /官方登录页/);
  assert.equal(calls.enqueues.length, 0);
  assert.equal(calls.failure.length, 1);
  assert.equal(calls.success.length, 0);
  assert.equal(job.resultSaved, false);
  assert.equal(job.environmentAttemptId, null);
});

test("普通认证错误销毁临时环境", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from("[error] Password verification failed\n"));
  child.emit("close", 1, null);
  await fixture.failed;
  await fixture.flush();

  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  await fixture.cleanup();
});

test("明确浏览器安全验证时自动重建 SID 和指纹并重新排队", async (t) => {
  const code = "security_challenge_required";
  const fixture = await createFixture({
    selectProfileImpl: async (options = {}) => selectFingerprintProfile({
      settings: { mode: "fixed", fixedProfile: "chrome146" },
      supportedProfiles: ["chrome145", "chrome146"],
      excludeProfile: options.excludeProfile,
    }),
  });
  t.after(() => fixture.cleanup());
  const { execution, job, child, calls } = fixture;
  await execution.prepare(job, "full", "queue-1");
  const firstAttempt = job.environmentAttemptId;
  job.status = "email_otp";
  job.loginCheckpointAvailable = true;
  await fs.writeFile(job.checkpointPath, JSON.stringify({ stage: "email_verified" }));
  child.stderr.emit("data", Buffer.from(`[verification-stopped:${code}] fixture\n`));
  assert.equal(job.status, "starting");
  await fixture.flush();

  assert.equal(calls.enqueues.length, 1);
  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  assert.equal(job.loginCheckpointAvailable, false);
  assert.equal(job.verificationFailure, null);
  assert.match(job.logs, /正在建立第 1\/10 个新环境/);
  await assert.rejects(fs.access(job.checkpointPath));

  job.status = "starting";
  job.queueRunId = "queue-2";
  await execution.prepare(job, "full", "queue-2");

  assert.notEqual(job.environmentAttemptId, firstAttempt);
  assert.equal(job.environmentProfileId, "chrome145");
  assert.equal(calls.fingerprintSelections, 2);
  assert.equal(calls.fingerprintSelectionOptions[0].excludeProfile, null);
  assert.equal(calls.fingerprintSelectionOptions[1].excludeProfile, "chrome146");
  await fixture.cleanup();
});

test("安全验证没有第二个指纹时终止且不启动第二个授权进程", async (t) => {
  const fixture = await createFixture({
    selectProfileImpl: async (options = {}) => selectFingerprintProfile({
      settings: { mode: "fixed", fixedProfile: "chrome146" },
      supportedProfiles: ["chrome146"],
      excludeProfile: options.excludeProfile,
    }),
  });
  t.after(fixture.cleanup);
  const { execution, job, child, calls, failed } = fixture;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from("[verification-stopped:security_challenge_required]\n"));
  await fixture.flush();
  assert.equal(calls.enqueues.length, 1);

  job.status = "starting";
  job.queueRunId = "queue-2";
  await execution.prepare(job, "full", "queue-2");
  await failed;

  assert.equal(job.status, "failed");
  assert.equal(calls.failure.length, 1);
  assert.equal(calls.enqueues.length, 1);
  assert.equal(calls.fingerprintSelections, 2);
  assert.equal(calls.runnerStarts, 1);
  assert.equal(job.environmentAttemptId, null);
});

test("安全验证达到环境重建上限后停止，不再重新排队", async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, job, child, calls, failed } = fixture;
  job.proxyRiskRetryCount = 10;

  await execution.prepare(job, "full", "queue-1");
  child.stderr.emit("data", Buffer.from("[verification-stopped:security_challenge_required]\n"));
  await failed;

  assert.equal(job.status, "failed");
  assert.match(job.lastError, /10/);
  assert.equal(calls.enqueues.length, 0);
  assert.equal(calls.failure.length, 1);
  assert.equal(calls.runnerStarts, 1);
  assert.equal(job.environmentAttemptId, null);
});

test("辅助任务 Sentinel 环境构造失败销毁环境", async () => {
  const fixture = await createFixture({
    auxiliaryImpl: {
      async finishPassword(job) {
        job.status = "completed";
        job.runMode = null;
        job.runId = null;
      },
    },
  });
  const { execution, child, job, calls } = fixture;
  job.resultSaved = true;
  job.queuedMode = "password_add";

  await execution.prepare(job, "password_add", "queue-1");
  child.stderr.emit("data", Buffer.from(
    "[profile-security-check-required] Could not generate the Sentinel security token: loader failed\n",
  ));
  child.emit("close", 1, null);
  await fixture.flush();

  assert.equal(job.environmentAttemptId, null);
  assert.equal(job.environmentProfileId, null);
  await fixture.cleanup();
});

test("代理重试遇到不能确认退出的进程时显示失败并停止调度", async () => {
  const fixture = await createFixture({
    config: { closeGraceMs: 1 },
    childOptions: { closeOnSigterm: false, closeOnSigkill: false },
  });
  const { execution, child, job, calls } = fixture;
  job.proxyUrl = "http://user:password@proxy.example:8080";
  await execution.prepare(job, "full", "queue-1");
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_RISK_CONTROL\n"));
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(job.status, "failed");
    assert.match(job.lastError, /协议进程终止失败/);
    assert.equal(calls.failure.length, 1);
    assert.equal(calls.enqueues.length, 0);
  } finally {
    child.emit("close", null, "SIGKILL");
    await fixture.cleanup();
  }
});

test("关闭执行器会中止代理连接退避，并阻止再次入队", async () => {
  const fixture = await createFixture({
    config: { proxyRetryBaseMs: 200, proxyRetryMaxMs: 200 },
  });
  const { execution, child, job, calls } = fixture;
  job.proxyUrl = "http://user-sid-session01:password@proxy.example:8080";

  await execution.prepare(job, "full", "queue-1");
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_CONNECTION_RETRY\n"));
  await fixture.flush();
  assert.equal(job.status, "starting");
  assert.equal(calls.enqueues.length, 0);

  await execution.close();
  await fixture.flush();
  assert.equal(child.killed, "SIGTERM");
  assert.equal(calls.enqueues.length, 0);

  await fixture.cleanup();
});

test("取消后的旧 run 晚写会清理其捕获的临时输出", async () => {
  const fixture = await createFixture();
  const { execution, child, job } = fixture;
  await execution.prepare(job, "full", "queue-1");
  const oldTempPath = job.runOutputPath;

  job.status = "canceled";
  job.runId = "replacement-run";
  await fs.writeFile(oldTempPath, "late-canceled-output");
  child.emit("close", 0, null);
  await waitForRunFinalization(execution, job);

  assert.equal(job.status, "canceled");
  await assert.rejects(fs.stat(oldTempPath), { code: "ENOENT" });
  await fixture.cleanup();
});

test("关机期间旧 run 晚写会清理其捕获的临时输出", async () => {
  const fixture = await createFixture({
    config: { closeGraceMs: 100 },
    childOptions: { closeOnSigterm: false, closeOnSigkill: true },
  });
  const { execution, child, job } = fixture;
  await execution.prepare(job, "full", "queue-1");
  const oldTempPath = job.runOutputPath;

  const closing = execution.close();
  await fixture.flush();
  await fs.writeFile(oldTempPath, "late-shutdown-output");
  child.emit("close", 0, null);
  await closing;

  await assert.rejects(fs.stat(oldTempPath), { code: "ENOENT" });
  await fixture.cleanup();
});

test("旧辅助 run 的收尾异常不能恢复新的辅助操作", async () => {
  let restoreCalls = 0;
  const fixture = await createFixture({
    withLockImpl: async () => {
      throw new Error("stale auxiliary finalization");
    },
    auxiliaryImpl: {
      restoreTotp: () => {
        restoreCalls += 1;
      },
    },
  });
  const { execution, child, job } = fixture;
  await execution.prepare(job, "totp_setup", "queue-1");
  const oldTempPath = job.runOutputPath;
  await fs.writeFile(oldTempPath, "late-auxiliary-output");

  child.emit("close", 1, null);
  job.runId = null;
  job.queueRunId = "queue-2";
  job.operationId = "new-operation";
  job.status = "totp_starting";
  await waitForRunFinalization(execution, job);

  assert.equal(restoreCalls, 0);
  assert.equal(job.status, "totp_starting");
  await assert.rejects(fs.stat(oldTempPath), { code: "ENOENT" });
  await fixture.cleanup();
});

test("完整授权在缺失旧尝试状态时会建立并完成自动化记录", { timeout: 5_000 }, async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const { execution, child, job } = fixture;
  job.authAutomationAttempt = null;

  await execution.prepare(job, "full", "queue-1");
  await writeOutput(job.runOutputPath, job.email);
  child.emit("close", 0, null);
  await fixture.succeeded;

  assert.equal(job.lastAuthAutomated, true);
  assert.equal(job.authAutomationAttempt, null);
  assert.notEqual(job.lastAuthAutomationReason, "尚未完成可验证的全自动登录");
});

test("过期 run 的 close 仍会删除运行记录，不会让 close 等待三秒", async () => {
  const fixture = await createFixture();
  const { execution, runner, job } = fixture;
  await execution.prepare(job, "full", "queue-1");
  const child = runner.started[0];
  job.runId = "new-run";

  child.emit("close", 1, null);
  await fixture.flush();
  const startedAt = Date.now();
  await execution.close();

  assert.ok(Date.now() - startedAt < 500);
  await fixture.cleanup();
});

test("关闭会等待 close 回调占用的邮箱锁完成", async () => {
  let releaseLock;
  let lockStartedResolve;
  const lockStarted = new Promise((resolve) => { lockStartedResolve = resolve; });
  const fixture = await createFixture({
    withLockImpl: async (_email, fn) => new Promise((resolve, reject) => {
      releaseLock = () => Promise.resolve(fn()).then(resolve, reject);
      lockStartedResolve();
    }),
  });
  const { execution, child } = fixture;
  await execution.prepare(fixture.job, "full", "queue-1");
  child.emit("close", 1, null);
  await lockStarted;

  let closed = false;
  const closing = execution.close().then(() => { closed = true; });
  await fixture.flush();
  assert.equal(closed, false);
  await releaseLock();
  await closing;
  assert.equal(closed, true);
  await fixture.cleanup();
});

test("关闭会等待刷新回退 Promise，并阻止关闭后的旧回写", async () => {
  let releaseFallback;
  let fallbackStartedResolve;
  const fallbackStarted = new Promise((resolve) => { fallbackStartedResolve = resolve; });
  const fixture = await createFixture({
    commandsImpl: {
      fallback: async () => new Promise((resolve) => {
        fallbackStartedResolve();
        releaseFallback = resolve;
      }),
    },
  });
  const { execution, child, calls, job } = fixture;
  await execution.prepare(job, "refresh", "queue-1");
  child.stderr.emit("data", Buffer.from("REFRESH_TOKEN_INVALID\n"));
  await fallbackStarted;

  let closed = false;
  const closing = execution.close().then(() => { closed = true; });
  await fixture.flush();
  assert.equal(closed, false);
  releaseFallback();
  await closing;
  assert.equal(closed, true);
  assert.equal(calls.enqueues.length, 0);
  await fixture.cleanup();
});

test("关闭等待真实子进程退出，超时后升级 SIGKILL", async () => {
  const fixture = await createFixture({
    config: { closeGraceMs: 20 },
    childOptions: { closeOnSigterm: false, closeOnSigkill: true },
  });
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  const startedAt = Date.now();
  await fixture.execution.close();

  assert.equal(fixture.child.killed, "SIGKILL");
  assert.ok(Date.now() - startedAt >= 15);
  await fixture.cleanup();
});

test("stop 只停止指定任务，并可在邮箱锁内等待进程退出", async () => {
  let lockBusy = false;
  const lockWaiters = [];
  const withLockImpl = async (_email, fn) => {
    while (lockBusy) {
      await new Promise((resolve) => lockWaiters.push(resolve));
    }
    lockBusy = true;
    try {
      return await fn();
    } finally {
      lockBusy = false;
      lockWaiters.shift()?.();
    }
  };
  const fixture = await createFixture({
    config: { closeGraceMs: 200 },
    childOptions: { closeOnSigterm: false, closeOnSigkill: true },
    withLockImpl,
  });
  const { execution, runner, job, withLock } = fixture;
  const otherJob = createJob(fixture.root);
  Object.assign(otherJob, {
    id: "job-2",
    email: "other@example.com",
    outputPath: path.join(fixture.root, "other.json"),
    checkpointPath: path.join(fixture.root, "other.checkpoint"),
    totpResultPath: path.join(fixture.root, "other.totp.json"),
    passwordAddResultPath: path.join(fixture.root, "other.password.json"),
    queueRunId: "queue-2",
  });

  await execution.prepare(job, "full", "queue-1");
  await execution.prepare(otherJob, "full", "queue-2");
  const firstChild = runner.started[0];
  const secondChild = runner.started[1];
  const stopPromise = withLock(job.email, () => execution.stop(job));
  await fixture.flush();

  assert.equal(firstChild.killed, "SIGTERM");
  assert.equal(secondChild.killed, undefined);
  let stopped = false;
  void stopPromise.then(() => { stopped = true; });
  await fixture.flush();
  assert.equal(stopped, false);

  firstChild.emit("close", 1, null);
  await stopPromise;
  assert.equal(stopped, true);
  assert.equal(secondChild.killed, undefined);

  await execution.close();
  await fixture.cleanup();
});

test("取消后的进程错误不会把 canceled 任务改回 failed", async () => {
  const fixture = await createFixture();
  const { execution, child, job, calls } = fixture;
  await execution.prepare(job, "full", "queue-1");
  job.status = "canceled";
  child.emit("error", new Error("late spawn error"));
  await fixture.flush();

  assert.equal(job.status, "canceled");
  assert.equal(calls.failure.length, 0);
  await fixture.cleanup();
});

test("停止未确认退出的进程会失败，不能继续重用其检查点", async () => {
  const fixture = await createFixture({
    config: { closeGraceMs: 1 },
    childOptions: { closeOnSigterm: false, closeOnSigkill: false },
  });
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  try {
    await assert.rejects(fixture.execution.stop(fixture.job), { code: "ERR_PROTOCOL_STOP_TIMEOUT" });
    assert.equal(fixture.child.killed, "SIGKILL");
  } finally {
    fixture.child.emit("close", null, "SIGKILL");
    await fixture.cleanup();
  }
});

test("代理退避期间操作代次变化后不会再次入队", async () => {
  const fixture = await createFixture({
    config: { proxyRetryBaseMs: 40, proxyRetryMaxMs: 40 },
  });
  const { execution, child, job, calls } = fixture;
  job.proxyUrl = "http://user-sid-session01:password@proxy.example:8080";
  await execution.prepare(job, "full", "queue-1");
  child.stdout.emit("data", Buffer.from("[proxy-risk-retry] PROXY_CONNECTION_RETRY\n"));
  await fixture.flush();
  job.runId = "new-operation-run";
  job.operationId = "new-operation";
  job.status = "starting";
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(calls.enqueues.length, 0);
  await fixture.cleanup();
});

test("terminate 延迟超过 closeGraceMs 时仍等待真实退出，不误报超时", { timeout: 2_000 }, async () => {
  let terminateCalls = 0;
  const fixture = await createFixture({
    config: { closeGraceMs: 20 },
    terminateImpl: async (target) => {
      terminateCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 500));
      target.emit("close", 0, null);
    },
  });

  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  await fixture.execution.close();

  assert.equal(terminateCalls, 1);
  assert.equal(fixture.child.killed, undefined);
  await fixture.cleanup();
});

test("root close 后仍等待 runner 的进程树清理完成", async () => {
  let releaseCleanup;
  const cleanup = new Promise((resolve) => { releaseCleanup = resolve; });
  const fixture = await createFixture({
    waitForCleanupImpl: () => cleanup,
  });
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  fixture.child.emit("close", 1, null);

  let settled = false;
  const closing = fixture.execution.close().then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);

  releaseCleanup();
  await closing;
  assert.equal(settled, true);
  await fixture.cleanup();
});

test("terminate 或 cleanup 永不 settle 时按最终 deadline 结束关机", { timeout: 2_000 }, async () => {
  for (const phase of ["terminate", "cleanup"]) {
    const fixture = await createFixture({
      config: { closeGraceMs: 10, protocolCleanupTimeoutMs: 30 },
      ...(phase === "terminate" ? {
        terminateImpl: (target) => {
          target.emit("close", 1, null);
          return new Promise(() => {});
        },
      } : { waitForCleanupImpl: () => new Promise(() => {}) }),
    });
    await fixture.execution.prepare(fixture.job, "full", "queue-1");
    if (phase === "cleanup") fixture.child.emit("close", 1, null);
    await assert.rejects(fixture.execution.close(), {
      code: phase === "terminate" ? "ERR_PROTOCOL_TERMINATE_TIMEOUT" : "ERR_PROTOCOL_CLEANUP_TIMEOUT",
    });
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("后代清理未验证时显式保留诊断，不把 root 退出冒充整树确认", async () => {
  const fixture = await createFixture({
    waitForCleanupImpl: async () => ({ status: "root-exited", cleanupVerified: false, descendantsVerified: false }),
  });
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  fixture.child.emit("close", 1, null);
  await waitForRunFinalization(fixture.execution, fixture.job);
  assert.match(fixture.job.logs, /\[process-cleanup\].*cleanupVerified=false/);
  await fixture.cleanup();
});

test("进程树清理失败会让 stop 和 close 显式失败", async () => {
  for (const operation of ["stop", "close"]) {
    const fixture = await createFixture({
      waitForCleanupImpl: () => Promise.reject(new Error("fixture cleanup failed")),
    });
    await fixture.execution.prepare(fixture.job, "full", "queue-1");
    fixture.child.emit("close", 1, null);

    const action = operation === "stop"
      ? fixture.execution.stop(fixture.job)
      : fixture.execution.close();
    await assert.rejects(action, /fixture cleanup failed/);
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("重复 stop 和 close 只调用一次 terminate", async () => {
  let terminateCalls = 0;
  const stopFixture = await createFixture({
    terminateImpl: async (target) => {
      terminateCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      target.emit("close", 1, null);
    },
  });
  await stopFixture.execution.prepare(stopFixture.job, "full", "queue-1");
  await Promise.all([
    stopFixture.execution.stop(stopFixture.job),
    stopFixture.execution.stop(stopFixture.job),
  ]);
  assert.equal(terminateCalls, 1);
  await stopFixture.cleanup();

  terminateCalls = 0;
  const closeFixture = await createFixture({
    terminateImpl: async (target) => {
      terminateCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      target.emit("close", 1, null);
    },
  });
  await closeFixture.execution.prepare(closeFixture.job, "full", "queue-1");
  await Promise.all([
    closeFixture.execution.close(),
    closeFixture.execution.close(),
  ]);
  assert.equal(terminateCalls, 1);
  await closeFixture.cleanup();
});

test("SIGABRT 诊断记录包含退出上下文并限制脱敏 stderr", async () => {
  const password = "fixture-password-with-secrets";
  const fixture = await createFixture();
  fixture.job.password = password;
  await fixture.execution.prepare(fixture.job, "full", "queue-1");
  const noisyTail = `${"x".repeat(5_000)} password=${password} https://fixture.test/login?token=query-secret&next=1`;
  fixture.child.stderr.emit("data", Buffer.from(noisyTail));
  fixture.child.emit("close", 134, "SIGABRT");
  await waitForRunFinalization(fixture.execution, fixture.job);

  assert.match(fixture.job.logs, /\[process-diagnostic\]/);
  assert.match(fixture.job.logs, /mode=full/);
  assert.match(fixture.job.logs, /stage=starting/);
  assert.match(fixture.job.logs, /signal=SIGABRT/);
  assert.match(fixture.job.logs, /code=134/);
  assert.ok(fixture.job.logs.length <= 80_000);
  assert.doesNotMatch(fixture.job.logs, /fixture-password-with-secrets|query-secret/);
  await fixture.cleanup();
});

async function createFixture({
  config = {},
  baseline = async () => {},
  commandsImpl = {},
  auxiliaryImpl = {},
  withLockImpl = null,
  scheduleImpl = null,
  childOptions = {},
  saveMetadataImpl = async () => {},
  selectProfileImpl = async () => "chrome146",
  getProxyPoolImpl = (job) => job.proxyUrl || "http://fixture-{sid}:password@proxy.example:8080",
  terminateImpl = null,
  waitForCleanupImpl = null,
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub2api-execution-"));
  const child = createChild(childOptions);
  let resolveSuccess;
  const succeeded = new Promise((resolve) => { resolveSuccess = resolve; });
  let resolveFailure;
  const failed = new Promise((resolve) => { resolveFailure = resolve; });
  const calls = {
    success: [],
    failure: [],
    submissions: [],
    enqueues: [],
    schedules: 0,
    persistenceSaves: 0,
    locks: [],
    fingerprintSelections: 0,
    fingerprintSelectionOptions: [],
    runnerStarts: 0,
  };
  const runner = {
    children: [child],
    started: [],
    calls: [],
    start(...args) {
      const next = this.children.shift() || createChild(childOptions);
      this.calls.push({ args, options: args.at(-1) });
      this.started.push(next);
      calls.runnerStarts += 1;
      return next;
    },
    terminate(target, signal) {
      if (terminateImpl) return terminateImpl(target, signal);
      return target.kill(signal);
    },
    waitForCleanup(target) {
      return waitForCleanupImpl ? waitForCleanupImpl(target) : Promise.resolve();
    },
  };
  const persistence = {
    async saveMetadata(job) {
      calls.persistenceSaves += 1;
      calls.savedJob = job;
      await saveMetadataImpl(job);
    },
  };
  const mail = {
    baseline,
    hasMailbox(job) {
      return Boolean(job.mailApiUrl || job.mailIntegration?.config?.url);
    },
    stop(job) {
      calls.mailStop = (calls.mailStop || 0) + 1;
      job.mailStatus = "stopped";
    },
    async poll() {},
  };
  const sms = {
    release(job, status = "idle") {
      calls.smsRelease = (calls.smsRelease || 0) + 1;
      job.smsStatus = status;
    },
    stop() {
      calls.smsStop = (calls.smsStop || 0) + 1;
    },
    async poll() {},
    complete(job) {
      job.smsStatus = "completed";
    },
  };
  const auxiliary = {
    async loadTotp() {},
    async finishTotp() {},
    async finishPassword() {},
    restoreTotp() {},
    restorePassword() {},
    ...auxiliaryImpl,
  };
  const commands = {
    fallback: async () => {},
    requestCancel(job) {
      job.runId = "canceled-run";
      job.queueRunId = null;
      job.status = "canceling";
      return { mode: job.runMode || job.queuedMode };
    },
    async cancel(job) { job.status = "canceled"; },
    async submitLocked(job, body, options) {
      calls.submissions.push({
        email: job.email,
        body,
        options,
      });
    },
    ...commandsImpl,
  };
  const job = createJob(root);
  const withLock = withLockImpl || (async (email, fn) => {
    calls.locks.push(email);
    return fn();
  });
  const execution = createJobExecution({
    config: {
      protocolScript: path.join(root, "protocol-script.mjs"),
      workspaceRoot: root,
      chatgptBase: "https://chatgpt.test",
      ...config,
    },
    persistence,
    mail,
    sms,
    auxiliary,
    runner,
    commands,
    selectFingerprintProfile: async (options = {}) => {
      calls.fingerprintSelections += 1;
      calls.fingerprintSelectionOptions.push({ ...options });
      return selectProfileImpl(options);
    },
    getProxyPool: getProxyPoolImpl,
    withLock,
    enqueue: (...args) => calls.enqueues.push(args),
    schedule: () => { calls.schedules += 1; scheduleImpl?.(); },
    onSuccess: async (value) => {
      calls.success.push(value);
      resolveSuccess(value);
    },
    onFailure: async (value) => {
      calls.failure.push(value);
      resolveFailure(value);
    },
  });

  return {
    root,
    config: {
      protocolScript: path.join(root, "protocol-script.mjs"),
      workspaceRoot: root,
    },
    execution,
    runner,
    calls,
    withLock,
    child,
    job,
    succeeded,
    failed,
    flush,
    cleanup: async () => {
      await execution.close();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function createChild({
  closeOnSigterm = true,
  closeOnSigkill = false,
} = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    writes: [],
    write(value) {
      this.writes.push(value);
    },
  };
  child.kill = (signal) => {
    child.killed = signal;
    if ((signal === "SIGTERM" && closeOnSigterm) || (signal === "SIGKILL" && closeOnSigkill)) {
      queueMicrotask(() => child.emit("close", null, signal));
    }
    return true;
  };
  return child;
}

function createJob(root) {
  return {
    id: "job-1",
    email: "account@example.com",
    status: "starting",
    prompt: "等待启动",
    queueRunId: "queue-1",
    queuedMode: "full",
    runMode: null,
    runId: null,
    mailApiUrl: "https://mail.example/api",
    outputPath: path.join(root, "account.json"),
    checkpointPath: path.join(root, "account.checkpoint"),
    totpResultPath: path.join(root, "account.totp.json"),
    passwordAddResultPath: path.join(root, "account.password.json"),
    password: "",
    pendingNewPassword: "new-password",
    totpSecret: "",
    proxyUrl: null,
    resultSaved: false,
    runOutputPath: null,
    runOutputSaved: false,
    runOutputSeedHash: null,
    parserTail: "",
    proxyAttemptParserTail: "",
    proxySessionAttemptIds: new Set(),
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    proxyRiskRestarting: false,
    environmentAttemptId: null,
    environmentProfileId: null,
    environmentProxyTemplate: null,
    currentPhone: null,
    phoneError: null,
    smsStatus: "idle",
    smsOrderId: null,
    smsNumber: null,
    logs: "",
    mailOtpRequestedAt: null,
    loginCheckpointAvailable: false,
    securityCheckRequired: false,
    restartRequired: false,
    completedAt: null,
    lastError: null,
    child: null,
  };
}

async function writeOutput(filePath, email) {
  const output = JSON.stringify({
    type: "sub2api-data",
    accounts: [{
      name: `oauth---${email}`,
      credentials: {
        email,
        access_token: "access-token",
        refresh_token: "refresh-token",
        id_token: "id-token",
      },
    }],
  });
  await fs.writeFile(filePath, output);
  return output;
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitForRunFinalization(execution, job, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (execution.hasRun(job)) {
    if (Date.now() >= deadline) {
      throw new Error(`run finalization did not finish within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}
