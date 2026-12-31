import assert from "node:assert/strict";
import test from "node:test";

import { createJobService } from "../src/console/application/job-service.mjs";
import { createJobLocks } from "../src/console/application/job-locks.mjs";
import {
  isJobIdle,
  markJobProgress,
  touchJob,
  transitionStage,
} from "../src/console/domain/job-state.mjs";

const TIMEOUT_MS = 5 * 60_000;
const START = "2026-12-22T14:00:00.000Z";

function job(overrides = {}) {
  return {
    status: "email_otp",
    prompt: "请输入邮箱验证码",
    updatedAt: START,
    lastProgressAt: START,
    ...overrides,
  };
}

test("有效阶段变化更新 lastProgressAt，重复阶段和普通日志不续命", () => {
  const value = job();
  transitionStage(value, "email_otp", "请输入邮箱验证码", "2026-12-22T14:01:00.000Z");
  assert.equal(value.lastProgressAt, START);
  assert.equal(value.updatedAt, "2026-12-22T14:01:00.000Z");

  transitionStage(value, "mfa_otp", "请输入 6 位 2FA 验证码", "2026-12-22T14:02:00.000Z");
  assert.equal(value.lastProgressAt, "2026-12-22T14:02:00.000Z");

  touchJob(value, "2026-12-22T14:04:00.000Z");
  assert.equal(value.updatedAt, "2026-12-22T14:04:00.000Z");
  assert.equal(value.lastProgressAt, "2026-12-22T14:02:00.000Z");
});

test("有效输入接受后可单独续期 lastProgressAt", () => {
  const value = job({ updatedAt: START, lastProgressAt: START });
  markJobProgress(value, "2026-12-22T14:03:00.000Z");
  assert.equal(value.lastProgressAt, "2026-12-22T14:03:00.000Z");
  assert.equal(value.updatedAt, "2026-12-22T14:03:00.000Z");
});

test("超过 5 分钟没有有效进展时任务空闲", () => {
  const value = job({ status: "running", lastProgressAt: "2026-12-22T14:00:00.000Z" });
  assert.equal(
    isJobIdle(value, TIMEOUT_MS, Date.parse("2026-12-22T14:04:59.999Z")),
    false,
  );
  assert.equal(
    isJobIdle(value, TIMEOUT_MS, Date.parse("2026-12-22T14:05:00.000Z")),
    true,
  );
});

test("交互验证和收码轮询不会被空闲看门狗提前取消", () => {
  for (const value of [
    job({ status: "email_otp", mailPollRunning: false }),
    job({ status: "email_otp", mailPollRunning: true }),
    job({ status: "phone" }),
    job({ status: "phone_otp", smsStatus: "polling" }),
    job({ status: "mfa_otp" }),
    job({ status: "starting", mailStatus: "baseline" }),
  ]) {
    assert.equal(
      isJobIdle(value, TIMEOUT_MS, Date.parse("2026-12-22T15:00:00.000Z")),
      false,
      `status=${value.status}`,
    );
  }
});

test("排队、终态、取消中和收尾中的任务不触发空闲看门狗", () => {
  for (const status of [
    "queued",
    "completed",
    "failed",
    "canceled",
    "reauth_required",
    "resume_available",
    "canceling",
    "finalizing",
  ]) {
    assert.equal(
      isJobIdle(job({ status }), TIMEOUT_MS, Date.parse("2026-12-22T14:05:00.000Z")),
      false,
      `status=${status}`,
    );
  }
});

test("缺少旧快照 lastProgressAt 时不判定为空闲，由巡检先初始化当前进度", () => {
  const value = job({ lastProgressAt: null, updatedAt: "2026-12-22T14:03:00.000Z" });
  assert.equal(
    isJobIdle(value, TIMEOUT_MS, Date.parse("2026-12-22T14:07:59.999Z")),
    false,
  );
  assert.equal(
    isJobIdle(value, TIMEOUT_MS, Date.parse("2026-12-22T14:08:00.000Z")),
    false,
  );
});

test("服务巡检会取消超时邮箱验证，停止收码并释放活跃槽位", async (t) => {
  const root = process.cwd();
  const jobValue = job({
    id: "idle-email-job",
    scope: "key:idle",
    email: "idle@example.test",
    status: "running",
    runMode: "full",
    queuedMode: "full",
    runId: "run-idle",
    operationId: "operation-idle",
    child: { killed: false },
    lastProgressAt: "2026-12-22T13:55:00.000Z",
    logs: "",
    environmentAttemptId: "attempt-idle",
    environmentProfileId: "chrome146",
    environmentProxyTemplate: "http://proxy.fixture.test:8080",
    mailApiUrl: "",
    mailIntegration: { source: "personal", config: {} },
    mailCandidateCounts: new Map(),
    mailSeenCandidateKeys: new Set(),
    smsStatus: "idle",
    smsOrderId: null,
    smsClient: null,
  });
  const jobs = new Map([[jobValue.id, jobValue]]);
  const calls = { mailStop: 0, smsStop: 0, smsRelease: 0, saves: 0 };
  const noop = () => {};
  const principal = {
    kind: "key",
    id: "idle-key",
    scope: jobValue.scope,
    maxConcurrency: 1,
  };
  const persistence = {
    insert: noop,
    saveCredentials: noop,
    async saveMetadata() { calls.saves += 1; },
    remove: noop,
    get: async () => null,
    find: async () => null,
    query: async () => ({ jobs: [], pagination: {}, stats: {} }),
    selection: async () => ({ selection: [], nextCursor: null }),
  };
  const service = createIdleService({
    jobs,
    root,
    principal,
    persistence,
    calls,
  });
  t.after(() => service.close());

  await service.reconcile();
  const deadline = Date.now() + 2_000;
  while (jobValue.status !== "canceled" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.equal(jobValue.status, "canceled");
  assert.equal(jobValue.child, null);
  assert.equal(jobValue.runMode, null);
  assert.equal(jobValue.runId, null);
  assert.match(jobValue.prompt, /等待超时/);
  assert.match(jobValue.lastError, /连续 1 秒没有有效进展/);
  assert.equal(calls.mailStop, 1);
  assert.equal(calls.smsStop, 1);
  assert.equal(calls.smsRelease, 1);
  assert.equal(service.countActive(jobValue.scope), 0);
  assert.ok(calls.saves >= 1);
});

function createIdleService({ jobs, root, principal, persistence, calls }) {
  return createJobService({
    jobs,
    locks: createJobLocks(),
    config: {
      outputRoot: root,
      workspaceRoot: root,
      protocolScript: `${root}/protocol-fixture.mjs`,
      jobIdleTimeoutMs: 1,
    },
    repository: { ensureJobDirectory: async () => {}, removeJobDirectory: async () => {} },
    persistence,
    input: {
      normalizeTotpSecret: (value) => String(value || "").trim(),
      normalizeLoginCredentials: (value) => value,
    },
    mail: {
      baseline: async () => {},
      stop() { calls.mailStop += 1; },
      poll: async () => {},
      close: async () => {},
    },
    sms: {
      release() { calls.smsRelease += 1; },
      stop() { calls.smsStop += 1; },
      poll: async () => {},
      complete: () => {},
      acquire: async () => {},
      close: async () => {},
    },
    runner: { start: () => { throw new Error("fixture runner must not start"); }, terminate: () => {} },
    access: {
      require: () => {},
      requireAdmin: () => {},
      checkScope: async () => principal,
      getSettings: () => ({ limits: {
        protocol: 20, network: 20, queue: 100, keyQueue: 100,
        guestQueue: 5, guestConcurrency: 1,
      }, integrations: {} }),
    },
    fingerprints: { select: async () => "chrome146" },
    isClosing: () => false,
  });
}
