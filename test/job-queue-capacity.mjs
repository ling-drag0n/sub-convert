import assert from "node:assert/strict";
import test from "node:test";

import { createJobQueue } from "../src/console/application/job-queue.mjs";

const isActive = (status) => !["completed", "failed", "canceled", "queued"].includes(status);
const occupiesActiveSlot = (job) => isActive(job.status) || Boolean(job.child);

function fixture({
  jobs,
  capacity = () => ({ limit: 20 }),
  checkScope = () => ({ maxConcurrency: 20 }),
  networkCount = () => 0,
  saveJobMetadata = async () => {},
  prepareAndLaunchJob = async () => {},
} = {}) {
  const values = jobs || new Map();
  return {
    jobs: values,
    queue: createJobQueue({
      jobs: values,
      getLimits: () => ({ protocol: 20 }),
      getProtocolCapacity: capacity,
      checkScope,
      networkCount,
      isActive,
      occupiesActiveSlot,
      saveJobMetadata,
      prepareAndLaunchJob,
    }),
  };
}

function queued(id, {
  email = `${id}@example.test`,
  scope = "key:one",
  queuedAt = id,
} = {}) {
  return {
    id, email, scope, status: "queued", deleted: false, pendingCreation: false,
    queuedMode: "full", queuedAt, queueRunId: null, metadataWritePromise: null,
  };
}

test("资源容量作为全局总槽位，收缩后等待，释放后恢复", async () => {
  let limit = 2;
  const jobs = new Map(Array.from({ length: 5 }, (_, index) => {
    const job = queued(`job-${index}`, { queuedAt: String(index) });
    return [job.id, job];
  }));
  const started = [];
  const { queue } = fixture({
    jobs,
    capacity: ({ active }) => ({ limit, availableSlots: Math.max(0, limit - active) }),
    prepareAndLaunchJob: (job) => { started.push(job.id); },
  });

  await queue.schedule();
  assert.deepEqual(started, ["job-0", "job-1"]);
  assert.equal([...jobs.values()].filter(occupiesActiveSlot).length, 2);

  limit = 1;
  await queue.schedule();
  assert.deepEqual(started, ["job-0", "job-1"]);

  jobs.get("job-0").status = "failed";
  limit = 3;
  await queue.schedule();
  assert.deepEqual(started, ["job-0", "job-1", "job-2", "job-3"]);
  await queue.close();
});

test("邮箱、工作区和外部 networkCount 同时参与准入", async () => {
  const jobs = new Map([
    ["same-a", queued("same-a", { email: "same@example.test", queuedAt: "1" })],
    ["same-b", queued("same-b", { email: "same@example.test", queuedAt: "2" })],
    ["scope-busy", queued("scope-busy", { email: "other@example.test", queuedAt: "3" })],
  ]);
  const started = [];
  const { queue } = fixture({
    jobs,
    checkScope: () => ({ maxConcurrency: 2 }),
    networkCount: () => 1,
    prepareAndLaunchJob: (job) => { started.push(job.id); },
  });
  await queue.schedule();
  assert.deepEqual(started, ["same-a"]);
  await queue.close();
});

test("持久化期间任务被取消时不占用槽位，也不启动协议", async () => {
  let release;
  const saving = new Promise((resolve) => { release = resolve; });
  const job = queued("cancelled-during-save");
  const jobs = new Map([[job.id, job]]);
  let starts = 0;
  const { queue } = fixture({
    jobs,
    saveJobMetadata: () => saving,
    prepareAndLaunchJob: () => { starts += 1; },
  });
  const scheduled = queue.schedule();
  while (job.status === "queued") await new Promise((resolve) => setImmediate(resolve));
  job.status = "canceled";
  job.queueRunId = null;
  release();
  await scheduled;
  assert.equal(starts, 0);
  assert.equal(job.status, "canceled");
  await queue.close();
});

test("schedule 单飞，重复触发不会重叠调度", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const job = queued("single-flight");
  const jobs = new Map([[job.id, job]]);
  let starts = 0;
  const { queue } = fixture({
    jobs,
    prepareAndLaunchJob: async () => {
      starts += 1;
      await gate;
    },
  });
  const first = queue.schedule();
  const second = queue.schedule();
  assert.equal(first, second);
  release();
  await first;
  assert.equal(starts, 1);
  await queue.close();
});

test("同一轮完成通知先合并，再调度，不逐个通知同步扫描 jobs", async () => {
  const jobs = new Map([["batch", queued("batch")]]);
  const values = jobs.values.bind(jobs);
  let scans = 0;
  jobs.values = () => { scans += 1; return values(); };
  const { queue } = fixture({ jobs });
  const first = queue.schedule();
  for (let i = 0; i < 64; i += 1) assert.equal(queue.schedule(), first);
  assert.ok(scans <= 4);
  await first;
  assert.ok(scans <= 4, `expected bounded scans, received ${scans}`);
  await queue.close();
});

test("容量回调异常或异步时保守等待，且不能突破配置上限", async () => {
  const jobs = new Map(Array.from({ length: 3 }, (_, index) => {
    const job = queued(`capacity-${index}`, { queuedAt: String(index) });
    return [job.id, job];
  }));
  const started = [];
  const { queue } = createQueueWithProtocolLimit(jobs, {
    capacity: () => ({ limit: 99 }),
    started,
  });
  await queue.schedule();
  assert.deepEqual(started, ["capacity-0", "capacity-1"]);
  await queue.close();

  const blockedJobs = new Map([["blocked", queued("blocked")]]);
  const blocked = createQueueWithProtocolLimit(blockedJobs, {
    capacity: () => { throw new Error("sample unavailable"); },
    started: [],
  });
  await blocked.queue.schedule();
  assert.deepEqual(blocked.started, []);
  assert.equal(blockedJobs.get("blocked").status, "queued");
  await blocked.queue.close();
});

test("持久化期间权限撤销时不启动协议", async () => {
  const job = queued("permission-revoked");
  const jobs = new Map([[job.id, job]]);
  let checks = 0;
  let starts = 0;
  const queue = createJobQueue({
    jobs,
    getLimits: () => ({ protocol: 2 }),
    checkScope: () => {
      checks += 1;
      if (checks >= 2) throw Object.assign(new Error("scope revoked"), { status: 403 });
      return { maxConcurrency: 2 };
    },
    isActive,
    occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob: () => { starts += 1; },
  });
  await queue.schedule();
  assert.equal(checks, 2);
  assert.equal(starts, 0);
  assert.equal(job.status, "canceled");
  await queue.close();
});

test("保存启动状态期间资源收缩时回滚为 queued", async () => {
  let release;
  const saving = new Promise((resolve) => { release = resolve; });
  let saveCalls = 0;
  let limit = 2;
  const job = queued("capacity-shrinks", { queuedAt: "original-order" });
  const jobs = new Map([[job.id, job]]);
  let starts = 0;
  const { queue } = fixture({
    jobs,
    capacity: () => ({ limit }),
    saveJobMetadata: async () => {
      saveCalls += 1;
      if (saveCalls === 1) await saving;
    },
    prepareAndLaunchJob: () => { starts += 1; },
  });
  const scheduled = queue.schedule();
  while (job.status === "queued") await new Promise((resolve) => setImmediate(resolve));
  limit = 0;
  release();
  await scheduled;
  assert.equal(starts, 0);
  assert.equal(job.status, "queued");
  assert.equal(job.queueRunId, null);
  assert.equal(job.queuedAt, "original-order");
  await queue.close();
});

test("保存启动状态期间工作区额度降低，不使用旧 principal 放行", async () => {
  const job = queued("scope-cap-shrinks");
  let concurrency = 2;
  let starts = 0;
  let saves = 0;
  const { queue } = fixture({
    jobs: new Map([[job.id, job]]),
    checkScope: () => ({ maxConcurrency: concurrency }),
    saveJobMetadata: async () => { if (++saves === 1) concurrency = 0; },
    prepareAndLaunchJob: () => { starts += 1; },
  });
  await queue.schedule();
  assert.equal(starts, 0);
  assert.equal(job.status, "queued");
  await queue.close();
});

test("异步容量回调拒绝被吸收，任务保持等待", async () => {
  const job = queued("async-capacity");
  let starts = 0;
  const { queue } = fixture({
    jobs: new Map([[job.id, job]]),
    capacity: async () => { throw new Error("fixture unavailable"); },
    prepareAndLaunchJob: () => { starts += 1; },
  });
  await queue.schedule();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 0);
  assert.equal(job.status, "queued");
  await queue.close();
});

test("checkScope 或保存失败晚到时不覆盖取消后的新代次", async () => {
  let releaseScope;
  const scopeGate = new Promise((resolve) => { releaseScope = resolve; });
  let reportScopeEntered;
  const scopeEntered = new Promise((resolve) => { reportScopeEntered = resolve; });
  const scopeJob = queued("late-scope");
  const scopeJobs = new Map([[scopeJob.id, scopeJob]]);
  const scopeQueue = createJobQueue({
    jobs: scopeJobs,
    getLimits: () => ({ protocol: 1 }),
    checkScope: async () => {
      reportScopeEntered();
      await scopeGate;
      throw Object.assign(new Error("revoked"), { status: 403 });
    },
    isActive,
    occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob: () => { throw new Error("must not launch"); },
  });
  const scopeScheduled = scopeQueue.schedule();
  await scopeEntered;
  scopeJob.status = "canceled";
  scopeJob.queueRunId = null;
  scopeJob.operationId = "new-operation";
  releaseScope();
  await scopeScheduled;
  assert.equal(scopeJob.status, "canceled");
  assert.equal(scopeJob.operationId, "new-operation");
  await scopeQueue.close();

  let rejectSave;
  const saveGate = new Promise((_resolve, reject) => { rejectSave = reject; });
  const saveJob = queued("late-save");
  const saveJobs = new Map([[saveJob.id, saveJob]]);
  const saveQueue = createJobQueue({
    jobs: saveJobs,
    getLimits: () => ({ protocol: 1 }),
    checkScope: () => ({ maxConcurrency: 1 }),
    isActive,
    occupiesActiveSlot,
    saveJobMetadata: () => saveGate,
    prepareAndLaunchJob: () => { throw new Error("must not launch"); },
  });
  const saveScheduled = saveQueue.schedule();
  while (saveJob.status === "queued") await new Promise((resolve) => setImmediate(resolve));
  saveJob.status = "canceled";
  saveJob.queueRunId = null;
  saveJob.operationId = "new-save-operation";
  rejectSave(new Error("late persistence failure"));
  await saveScheduled;
  assert.equal(saveJob.status, "canceled");
  assert.equal(saveJob.operationId, "new-save-operation");
  await saveQueue.close();
});

function createQueueWithProtocolLimit(jobs, { capacity, started }) {
  const queue = createJobQueue({
    jobs,
    getLimits: () => ({ protocol: 2 }),
    getProtocolCapacity: capacity,
    checkScope: () => ({ maxConcurrency: 20 }),
    networkCount: () => 0,
    isActive,
    occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob: (job) => { started.push(job.id); },
  });
  return { queue, started };
}
