import assert from "node:assert/strict";
import test from "node:test";
import { createConsolePerformanceFixture } from "../scripts/lib/console-performance-fixture.mjs";
import { createProtocolCapacity } from "../src/console/infrastructure/protocol-capacity.mjs";
import { createJobQueue } from "../src/console/application/job-queue.mjs";
import { isActiveStatus, occupiesActiveSlot } from "../src/console/domain/job-state.mjs";
import { createNetworkAdmission } from "../src/access/network-admission.mjs";

test("一页排队任务只遍历一次队列，位置与逐工作区排序一致", async (t) => {
  const fixture = createConsolePerformanceFixture();
  t.after(() => fixture.close());
  const expected = expectedPositions(fixture.jobs);
  fixture.resetCounters();
  const page = await fixture.service.forPrincipal(fixture.principal).query({ page: 1 });
  assert.equal(page.jobs.length, 20);
  for (const job of page.jobs) assert.equal(job.queuePosition, expected.get(job.id));
  assert.ok(fixture.counters.jobVisits <= fixture.jobs.size,
    `一页不应为每行重扫队列，实际访问 ${fixture.counters.jobVisits} 次`);
});

test("管理员跨工作区分页保留各自队列位置，变更后重新计算而非跨请求缓存", async (t) => {
  const fixture = createConsolePerformanceFixture({ taskCount: 100, scopeCount: 2 });
  t.after(() => fixture.close());
  const tasks = fixture.service.forPrincipal({ kind: "admin", scope: "admin:fixture" });
  fixture.jobs.get("perf-0").deleted = true;
  fixture.jobs.get("perf-1").pendingCreation = true;
  let expected = expectedPositions(fixture.jobs);
  let page = await tasks.queryAdmin({ page: 1 });
  for (const job of page.jobs) assert.equal(job.queuePosition, expected.get(job.id) || 0);

  fixture.jobs.get("perf-2").status = "working";
  fixture.jobs.delete("perf-3");
  expected = expectedPositions(fixture.jobs);
  page = await tasks.queryAdmin({ page: 1 });
  for (const job of page.jobs) assert.equal(job.queuePosition, expected.get(job.id) || 0);
});

test("没有排队行的列表响应不扫描队列位置", async (t) => {
  const fixture = createConsolePerformanceFixture();
  t.after(() => fixture.close());
  for (const job of fixture.jobs.values()) job.status = "completed";
  fixture.resetCounters();
  await fixture.service.forPrincipal(fixture.principal).query({ page: 1 });
  assert.equal(fixture.counters.jobVisits, 0);
});

test("一轮巡检按工作区和模块合并权限读取，不逐条任务重复查询", async (t) => {
  const fixture = createConsolePerformanceFixture();
  t.after(() => fixture.close());
  await fixture.service.reconcile();
  assert.equal(fixture.counters.permissionChecks, 10);
});

test("巡检区分权限模块，并在下一轮重新检查撤权", async (t) => {
  let denied = false;
  const fixture = createConsolePerformanceFixture({
    taskCount: 9, scopeCount: 1,
    checkScope: (scope) => {
      if (denied) throw Object.assign(new Error("fixture revoked"), { status: 403 });
      return { kind: "key", scope, maxConcurrency: 20 };
    },
  });
  t.after(() => fixture.close());
  const modes = ["full", "refresh", "totp_setup"];
  let index = 0;
  for (const job of fixture.jobs.values()) job.queuedMode = modes[index++ % modes.length];
  // 辅助收尾会读取结果文件；本测试只撤销普通授权和刷新任务。
  await fixture.service.reconcile();
  assert.equal(fixture.counters.permissionChecks, 3);
  for (const job of fixture.jobs.values()) job.queuedMode = "full";
  denied = true;
  fixture.resetCounters();
  await fixture.service.reconcile();
  assert.equal(fixture.counters.permissionChecks, 1);
  assert.ok([...fixture.jobs.values()].every((job) => job.status === "canceled"));
});

test("紧凑容量快照与完整快照准入结果相同，省略资源副本", async (t) => {
  const capacity = createProtocolCapacity({
    env: { SUB_CONVERT_PROTOCOL_CAPACITY_REFRESH_MS: "0" },
    sampleResources: async () => ({
      platform: "linux", pids: { current: 50, max: 512 },
      memory: { current: 256 * 1024 ** 2, max: 4 * 1024 ** 3 },
      cpu: { cores: 4 }, measuredAt: 1_700_000_000_000,
    }),
  });
  t.after(() => capacity.close());
  await capacity.start();
  for (const active of [0, 2, 8]) {
    const { resources, ...expected } = capacity.snapshot({ configuredLimit: 20, active });
    const compact = capacity.snapshot({ configuredLimit: 20, active, includeResources: false });
    assert.ok(resources);
    assert.deepEqual(compact, expected);
  }
  const full = capacity.snapshot();
  full.resources.budgets.taskPids = 999;
  assert.equal(capacity.snapshot().resources.budgets.taskPids, 20);
});

test("调度轮次一次遍历同时收集活跃任务和排队任务", async (t) => {
  const fixture = createConsolePerformanceFixture();
  t.after(() => fixture.close());
  let active = 0;
  for (const job of fixture.jobs.values()) if (active++ < 20) job.status = "working";
  const queue = createJobQueue({
    jobs: fixture.jobs, getLimits: () => ({ protocol: 20 }),
    checkScope: async () => fixture.principal,
    isActive: isActiveStatus, occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob() { assert.fail("并发已满时不应启动任务"); },
  });
  t.after(() => queue.close());
  fixture.resetCounters();
  await queue.schedule();
  assert.equal(fixture.counters.jobVisits, fixture.jobs.size);
  assert.equal(fixture.counters.timestampReads, 0, "槽位已满时不应排序等待队列");
});

test("网络工作区计数在完成、失败、取消和关闭后准确释放", { timeout: 3_000 }, async (t) => {
  const admission = createNetworkAdmission({ maxConcurrency: 10 });
  t.after(() => admission.close());
  const principal = (scope) => ({ kind: "key", scope, maxConcurrency: 10 });
  const releases = new Map();
  const hold = (id) => (signal) => new Promise((resolve, reject) => {
    releases.set(id, resolve);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const controller = new AbortController();
  const first = admission.run({ principal: principal("key:a"), operation: hold("first") });
  const second = admission.run({ principal: principal("key:a"), signal: controller.signal, operation: hold("second") });
  const third = admission.run({ principal: principal("key:b"), operation: hold("third") });
  const secondRejected = assert.rejects(second, { name: "AbortError" });
  const thirdRejected = assert.rejects(third, { name: "AbortError" });
  while (releases.size < 3) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(admission.count("key:a"), 2);
  assert.equal(admission.count("key:b"), 1);
  releases.get("first")();
  await first;
  assert.equal(admission.count("key:a"), 1);
  controller.abort();
  await secondRejected;
  assert.equal(admission.count("key:a"), 0);
  await assert.rejects(admission.run({
    principal: principal("key:a"), onStart: () => { throw new Error("fixture failed"); }, operation: async () => {},
  }), /fixture failed/);
  assert.equal(admission.count("key:a"), 0);
  await admission.close();
  await thirdRejected;
  assert.equal(admission.count("key:b"), 0);
  assert.equal(admission.activeCount(), 0);
});

function expectedPositions(jobs) {
  const expected = new Map();
  const counts = new Map();
  const queued = [...jobs.values()]
    .filter((job) => job.status === "queued" && !job.deleted && !job.pendingCreation)
    .sort((left, right) => left.queuedAt.localeCompare(right.queuedAt));
  for (const job of queued) {
    const position = (counts.get(job.scope) || 0) + 1;
    counts.set(job.scope, position);
    expected.set(job.id, position);
  }
  return expected;
}
