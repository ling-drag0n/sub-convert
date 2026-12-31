import assert from "node:assert/strict";
import test from "node:test";
import { createJobExecution } from "../src/console/application/job-execution.mjs";

test("重登在收件箱基线读取期间立即暴露可见阶段，不长期停留在强制重登文案", async () => {
  let releaseBaseline;
  const baselineEntered = new Promise((resolve) => {
    releaseBaseline = resolve;
  });
  let baselineStarted;
  const baseline = async (job) => {
    baselineStarted = true;
    // 生产实现应在进入这个 await 前更新 job.prompt/mailStatus；测试用
    // 可控挂起模拟收件箱接口尚未返回的真实场景。
    await baselineEntered;
    job.mailStatus = "ready";
  };
  const job = {
    id: "650a8a99",
    email: "cavils.steeper.2d@icloud.com",
    status: "starting",
    prompt: "正在强制重新登录并完成授权",
    queueRunId: "queue-1",
    queuedMode: "full",
    runMode: null,
    runId: null,
    operationId: "operation-1",
    mailApiUrl: "https://mail.fixture.test/inbox",
    mailIntegration: null,
    mailStatus: "manual",
    mailPollRunning: false,
    mailCandidateCounts: new Map(),
    mailSeenCandidateKeys: new Set(),
    mailOtpRequestedAt: null,
    outputPath: "fixture-output.json",
    checkpointPath: "fixture-checkpoint.json",
    totpResultPath: "fixture-totp.json",
    passwordAddResultPath: "fixture-password.json",
    password: "fixture-password",
    totpSecret: "fixture-totp",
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
    loginCheckpointAvailable: false,
    securityCheckRequired: false,
    restartRequired: false,
    completedAt: null,
    lastError: null,
    child: null,
  };
  let startedChild = false;
  const execution = createJobExecution({
    config: { protocolScript: "fixture-protocol.mjs" },
    persistence: { async saveMetadata() {} },
    mail: {
      baseline,
      hasMailbox: () => true,
      stop() {},
      async poll() {},
    },
    sms: {
      release() {},
      stop() {},
      async poll() {},
      complete() {},
    },
    auxiliary: {
      async loadTotp() {},
      async finishTotp() {},
      async finishPassword() {},
      restoreTotp() {},
      restorePassword() {},
    },
    runner: {
      start() {
        startedChild = true;
        return { stdout: null, stderr: null, on() {}, stdin: { write() {} } };
      },
      terminate() {},
    },
    commands: {
      async fallback() {},
      async submitLocked() {},
      requestCancel() {},
      async cancel() {},
    },
    withLock: async (_email, operation) => operation(),
    enqueue() {},
    schedule() {},
  });

  const pending = execution.prepare(job, "full", "queue-1");
  for (let i = 0; i < 20 && !baselineStarted; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(baselineStarted, true);
  assert.notEqual(job.prompt, "正在强制重新登录并完成授权");
  assert.match(String(job.prompt), /收件箱|邮箱|验证码/);
  assert.equal(startedChild, false, "收件箱基线未完成前不应启动协议进程");

  releaseBaseline();
  await pending;
  await execution.close();
});
