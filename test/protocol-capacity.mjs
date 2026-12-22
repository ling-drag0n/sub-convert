import assert from "node:assert/strict";
import test from "node:test";

import { createProtocolCapacity } from "../src/console/infrastructure/protocol-capacity.mjs";

test("pids=256 与 20 并发配置按任务预算限制为 11 个槽", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  const result = await capacity.refresh();
  assert.equal(result.effectiveLimit, 11);
  assert.equal(result.limit, 11);
  assert.match(result.reason, /pids/);
  assert.equal(result.resources.capacities.pids, 11);
  await capacity.close();
});

test("limit 是全局总槽，availableSlots 才扣除 active", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 100, max: 256 },
      memory: { current: 0, max: 8 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  await capacity.refresh();
  const result = capacity.snapshot({ configuredLimit: 20, active: 3 });
  assert.equal(result.effectiveLimit, 6);
  assert.equal(result.limit, 6);
  assert.equal(result.availableSlots, 3);
  assert.equal(result.active, 3);
  await capacity.close();
});

test("memory 与 CPU 预算分别成为瓶颈", async () => {
  const memory = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 10_000 },
      memory: { current: 768 * 1024 * 1024, max: 1_024 * 1024 * 1024 },
      cpu: { cores: 32 },
    }),
  });
  const memorySnapshot = await memory.refresh();
  assert.equal(memorySnapshot.effectiveLimit, 0);
  assert.match(memorySnapshot.reason, /memory/);
  await memory.close();

  const cpu = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 10_000 },
      memory: { current: 0, max: 64 * 1024 * 1024 * 1024 },
      cpu: { cores: 0.5 },
    }),
  });
  const cpuSnapshot = await cpu.refresh();
  assert.equal(cpuSnapshot.effectiveLimit, 1);
  assert.equal(cpuSnapshot.limit, 1);
  assert.equal(cpuSnapshot.availableSlots, 1);
  assert.match(cpuSnapshot.reason, /cpu/);
  await cpu.close();
});

test("资源释放后低资源 limit=0 可以恢复", async () => {
  let current = 220;
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  assert.equal((await capacity.refresh()).limit, 0);
  current = 0;
  assert.equal((await capacity.refresh()).limit, 11);
  await capacity.close();
});

test("采样 current 已包含 4 个活跃任务时不重复扣除 4 个任务", async () => {
  let current = 0;
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  await capacity.refresh();
  const reserved = capacity.snapshot({ active: 4 });
  assert.equal(reserved.limit, 11);
  assert.equal(reserved.availableSlots, 7);
  current = 80;
  await capacity.refresh();
  const measured = capacity.snapshot({ active: 4 });
  assert.equal(measured.limit, 11);
  assert.equal(measured.availableSlots, 7);
  await capacity.close();
});

test("PID 上升不会把已预留任务重复计算成少 4 个槽", async () => {
  let current = 0;
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  await capacity.refresh();
  assert.equal(capacity.snapshot({ active: 4 }).limit, 11);
  current = 100;
  await capacity.refresh();
  const result = capacity.snapshot({ active: 4 });
  assert.equal(result.limit, 10);
  assert.equal(result.availableSlots, 6);
  await capacity.close();
});

test("未启动的 active 预留仍先占完整 taskPids", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  await capacity.refresh();
  const result = capacity.snapshot({ active: 4 });
  assert.equal(result.limit, 11);
  assert.equal(result.availableSlots, 7);
  await capacity.close();
});

test("外部 PID 压力释放后 baseline 收缩并恢复容量", async () => {
  let current = 100;
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
  });
  assert.equal((await capacity.refresh()).limit, 6);
  current = 50;
  const recovered = await capacity.refresh();
  assert.equal(recovered.limit, 8);
  assert.equal(recovered.resources.baseline.pids, 50);
  await capacity.close();
});

test("缺失或畸形资源文件回退到 CPU/主机内存，不返回 NaN/Infinity", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async () => "not-a-number",
    cpuCount: () => 4,
    availableParallelism: () => 4,
    memoryTotal: () => 8 * 1024 * 1024 * 1024,
    memoryFree: () => 6 * 1024 * 1024 * 1024,
  });
  const result = await capacity.refresh();
  assert.equal(Number.isFinite(result.limit), true);
  assert.equal(Number.isFinite(result.effectiveLimit), true);
  assert.equal(result.effectiveLimit, 8);
  assert.equal(result.resources.pids.max, null);
  assert.equal(result.resources.memory.max, 8 * 1024 * 1024 * 1024);
  await capacity.close();
});

test("支持 cgroup v2 与 v1 路径解析", async () => {
  const v2Files = new Map([
    ["/fixture/pids.current", "20\n"],
    ["/fixture/pids.max", "256\n"],
    ["/fixture/memory.current", "0\n"],
    ["/fixture/memory.max", "4GARBAGE"],
    ["/fixture/cpu.max", "200000 100000\n"],
  ]);
  const v2 = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async (file) => {
      if (!v2Files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return v2Files.get(file);
    },
  });
  const v2Snapshot = await v2.refresh();
  assert.equal(v2Snapshot.resources.cgroup.version, 2);
  assert.equal(v2Snapshot.resources.cpu.cores, 2);
  await v2.close();

  const v1Files = new Map([
    ["/fixture/pids/pids.current", "20\n"],
    ["/fixture/pids/pids.max", "256\n"],
    ["/fixture/memory/memory.usage_in_bytes", "0\n"],
    ["/fixture/memory/memory.limit_in_bytes", "4294967296\n"],
    ["/fixture/cpu/cpu.cfs_quota_us", "100000\n"],
    ["/fixture/cpu/cpu.cfs_period_us", "100000\n"],
  ]);
  const v1 = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async (file) => {
      if (!v1Files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return v1Files.get(file);
    },
  });
  const v1Snapshot = await v1.refresh();
  assert.equal(v1Snapshot.resources.cgroup.version, 1);
  assert.equal(v1Snapshot.resources.cpu.cores, 1);
  await v1.close();

  const v1Unlimited = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async (file) => {
      const unlimited = new Map([
        ["/fixture/pids/pids.current", "20\n"],
        ["/fixture/pids/pids.max", "256\n"],
        ["/fixture/memory/memory.usage_in_bytes", "0\n"],
        ["/fixture/memory/memory.limit_in_bytes", "-1\n"],
        ["/fixture/cpu/cpu.cfs_quota_us", "-1\n"],
        ["/fixture/cpu/cpu.cfs_period_us", "100000\n"],
      ]);
      if (!unlimited.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return unlimited.get(file);
    },
    cpuCount: () => 4,
    memoryTotal: () => 4 * 1024 * 1024 * 1024,
    memoryFree: () => 0,
  });
  const unlimitedSnapshot = await v1Unlimited.refresh();
  assert.notEqual(unlimitedSnapshot.resources.memory.max, 0);
  assert.notEqual(unlimitedSnapshot.resources.cpu.cores, 0);
  await v1Unlimited.close();
});

test("start/refresh 并发共享采样，close 等待 inflight 并清理 timer", async () => {
  let resolveSample;
  let sampleCalls = 0;
  let clearCalls = 0;
  const pending = new Promise((resolve) => { resolveSample = resolve; });
  const timer = { unref() {} };
  const capacity = createProtocolCapacity({
    sampleResources: async () => {
      sampleCalls += 1;
      await pending;
      return { pids: { current: 0, max: 256 }, memory: {}, cpu: { cores: 8 } };
    },
    setIntervalImpl: () => timer,
    clearIntervalImpl: (value) => {
      assert.equal(value, timer);
      clearCalls += 1;
    },
  });
  const first = capacity.start();
  const second = capacity.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sampleCalls, 1);
  const closing = capacity.close();
  resolveSample();
  await Promise.all([first, second, closing]);
  assert.equal(clearCalls, 1);
  assert.equal(capacity.snapshot().closed, true);
});

test("周期采样只在容量变化时回调", async () => {
  let current = 0;
  const changes = [];
  const capacity = createProtocolCapacity({
    sampleResources: async () => ({
      pids: { current, max: 256 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 16 },
    }),
    refreshMs: 0,
  });
  await capacity.start((snapshot) => changes.push(snapshot.limit));
  await capacity.refresh();
  current = 220;
  await capacity.refresh();
  assert.deepEqual(changes, [11, 0]);
  await capacity.close();
});

test("CPU cap 是总槽上限，不是扣除 active 后的剩余槽", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 10_000 },
      memory: { current: 0, max: 64 * 1024 * 1024 * 1024 },
      cpu: { cores: 0.5 },
    }),
  });
  await capacity.refresh();
  const result = capacity.snapshot({ active: 1 });
  assert.equal(result.limit, 1);
  assert.equal(result.availableSlots, 0);
  await capacity.close();
});

test("首次采样无有效资源时保守返回 0", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: {},
      memory: {},
      cpu: {},
      host: {},
    }),
  });
  const result = await capacity.refresh();
  assert.equal(result.limit, 0);
  assert.equal(result.availableSlots, 0);
  assert.match(result.reason, /unmeasured/);
  await capacity.close();
});

test("pids.max=0 与 memory.max=0 都是有效的零容量", async () => {
  const pids = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 0 },
      memory: { current: 0, max: 4 * 1024 * 1024 * 1024 },
      cpu: { cores: 8 },
    }),
  });
  assert.equal((await pids.refresh()).limit, 0);
  await pids.close();

  const memory = createProtocolCapacity({
    platform: "linux",
    sampleResources: async () => ({
      pids: { current: 0, max: 10_000 },
      memory: { current: 0, max: 0 },
      cpu: { cores: 8 },
    }),
  });
  assert.equal((await memory.refresh()).limit, 0);
  await memory.close();
});

test("未显式指定时解析当前进程的嵌套 cgroup v2 路径", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "0::/nested/path\n"],
    ["/sys/fs/cgroup/nested/path/pids.current", "0\n"],
    ["/sys/fs/cgroup/nested/path/pids.max", "256\n"],
    ["/sys/fs/cgroup/nested/path/memory.current", "0\n"],
    ["/sys/fs/cgroup/nested/path/memory.max", "4294967296\n"],
    ["/sys/fs/cgroup/nested/path/cpu.max", "200000 100000\n"],
  ]);
  const capacity = createProtocolCapacity({
    platform: "linux",
    readFile: async (file) => {
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  const result = await capacity.refresh();
  assert.equal(result.resources.cgroup.version, 2);
  assert.equal(result.resources.cgroup.path, "/sys/fs/cgroup/nested/path");
  assert.equal(result.resources.pids.max, 256);
  assert.equal(result.resources.cpu.cores, 2);
  await capacity.close();
});

test("未显式指定时解析当前进程的嵌套 cgroup v1 路径", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "12:pids:/docker/app\n11:memory:/docker/app\n10:cpu,cpuacct:/docker/app\n"],
    ["/sys/fs/cgroup/pids/docker/app/pids.current", "0\n"],
    ["/sys/fs/cgroup/pids/docker/app/pids.max", "256\n"],
    ["/sys/fs/cgroup/memory/docker/app/memory.usage_in_bytes", "0\n"],
    ["/sys/fs/cgroup/memory/docker/app/memory.limit_in_bytes", "4294967296\n"],
    ["/sys/fs/cgroup/cpu/docker/app/cpu.cfs_quota_us", "100000\n"],
    ["/sys/fs/cgroup/cpu/docker/app/cpu.cfs_period_us", "100000\n"],
  ]);
  const capacity = createProtocolCapacity({
    platform: "linux",
    readFile: async (file) => {
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  const result = await capacity.refresh();
  assert.equal(result.resources.cgroup.version, 1);
  assert.equal(result.resources.cgroup.path, "/sys/fs/cgroup/pids/docker/app");
  assert.equal(result.resources.pids.max, 256);
  assert.equal(result.resources.cpu.cores, 1);
  await capacity.close();
});

test("/proc/self/cgroup 缺失时回退到 cgroup 顶层目录", async () => {
  const files = new Map([
    ["/sys/fs/cgroup/pids.current", "0\n"],
    ["/sys/fs/cgroup/pids.max", "256\n"],
    ["/sys/fs/cgroup/memory.current", "0\n"],
    ["/sys/fs/cgroup/memory.max", "4294967296\n"],
    ["/sys/fs/cgroup/cpu.max", "100000 100000\n"],
  ]);
  const capacity = createProtocolCapacity({
    platform: "linux",
    readFile: async (file) => {
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  const result = await capacity.refresh();
  assert.equal(result.resources.cgroup.version, 2);
  assert.equal(result.resources.cgroup.path, "/sys/fs/cgroup");
  assert.equal(result.resources.pids.max, 256);
  await capacity.close();
});

test("当前嵌套 cgroup 缺失时不误读顶层宽限额", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "0::/nested/missing\n"],
    ["/sys/fs/cgroup/pids.current", "0\n"],
    ["/sys/fs/cgroup/pids.max", "256\n"],
    ["/sys/fs/cgroup/memory.current", "0\n"],
    ["/sys/fs/cgroup/memory.max", "4294967296\n"],
    ["/sys/fs/cgroup/cpu.max", "100000 100000\n"],
  ]);
  const capacity = createProtocolCapacity({
    platform: "linux",
    readFile: async (file) => {
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  const result = await capacity.refresh();
  assert.equal(result.resources.cgroup.path, "/sys/fs/cgroup/nested/missing");
  assert.equal(result.resources.cgroup.version, null);
  assert.equal(result.resources.pids.max, null);
  await capacity.close();
});

test("cgroup CPU 零配额返回零容量", async () => {
  const v2 = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async (file) => {
      const files = new Map([
        ["/fixture/pids.current", "0\n"],
        ["/fixture/pids.max", "10000\n"],
        ["/fixture/memory.current", "0\n"],
        ["/fixture/memory.max", "4294967296\n"],
        ["/fixture/cpu.max", "0 100000\n"],
      ]);
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  assert.equal((await v2.refresh()).limit, 0);
  await v2.close();

  const v1 = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async (file) => {
      const files = new Map([
        ["/fixture/pids/pids.current", "0\n"],
        ["/fixture/pids/pids.max", "10000\n"],
        ["/fixture/memory/memory.usage_in_bytes", "0\n"],
        ["/fixture/memory/memory.limit_in_bytes", "4294967296\n"],
        ["/fixture/cpu/cpu.cfs_quota_us", "0\n"],
        ["/fixture/cpu/cpu.cfs_period_us", "100000\n"],
      ]);
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
  });
  assert.equal((await v1.refresh()).limit, 0);
  await v1.close();
});

test("availableParallelism 优先于 os.cpus() 回退值", async () => {
  const capacity = createProtocolCapacity({
    platform: "linux",
    cgroupPath: "/fixture",
    readFile: async () => "not-a-number",
    cpuCount: () => 2,
    availableParallelism: () => 8,
    memoryTotal: () => 8 * 1024 * 1024 * 1024,
    memoryFree: () => 6 * 1024 * 1024 * 1024,
  });
  const result = await capacity.refresh();
  assert.equal(result.resources.host.cpuCount, 8);
  await capacity.close();
});

test("嵌套 v2 同时受父组剩余 PID、内存与 CPU 限制，兄弟资源释放可恢复", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "0::/group/leaf\n"],
    ["/sys/fs/cgroup/group/leaf/pids.current", "10"],
    ["/sys/fs/cgroup/group/leaf/pids.max", "max"],
    ["/sys/fs/cgroup/group/leaf/memory.current", "134217728"],
    ["/sys/fs/cgroup/group/leaf/memory.max", "max"],
    ["/sys/fs/cgroup/group/leaf/cpu.max", "max 100000"],
    ["/sys/fs/cgroup/group/pids.current", "180"],
    ["/sys/fs/cgroup/group/pids.max", "256"],
    ["/sys/fs/cgroup/group/memory.current", "1073741824"],
    ["/sys/fs/cgroup/group/memory.max", "4294967296"],
    ["/sys/fs/cgroup/group/cpu.max", "200000 100000"],
  ]);
  const capacity = capacityFromFiles(files);
  let result = await capacity.refresh();
  assert.equal(result.limit, 2);
  assert.equal(result.resources.pids.max, 86, "折算父组剩余空间，不只取父组 max");
  assert.equal(result.resources.cpu.cores, 2);
  files.set("/sys/fs/cgroup/group/pids.current", "100");
  result = await capacity.refresh();
  assert.equal(result.limit, 4);
  await capacity.close();
});

test("容器仍有空间时，宿主内存压力与 CPU affinity 也限制准入", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "0::/\n"],
    ["/sys/fs/cgroup/pids.current", "10"],
    ["/sys/fs/cgroup/pids.max", "1000"],
    ["/sys/fs/cgroup/memory.current", "0"],
    ["/sys/fs/cgroup/memory.max", "4294967296"],
    ["/sys/fs/cgroup/cpu.max", "800000 100000"],
  ]);
  const memory = capacityFromFiles(files, { memoryFree: () => 128 * 1024 * 1024 });
  assert.equal((await memory.refresh()).limit, 0);
  await memory.close();
  const cpu = capacityFromFiles(files, { availableParallelism: () => 1 });
  const result = await cpu.refresh();
  assert.equal(result.resources.cpu.cores, 1);
  assert.equal(result.limit, 2);
  await cpu.close();
});

test("v1 支持 cpu,cpuacct 联合挂载目录", async () => {
  const files = new Map([
    ["/proc/self/cgroup", "4:cpu,cpuacct:/docker/app\n3:pids:/docker/app\n"],
    ["/sys/fs/cgroup/pids/docker/app/pids.current", "0"],
    ["/sys/fs/cgroup/pids/docker/app/pids.max", "1000"],
    ["/sys/fs/cgroup/cpu,cpuacct/docker/app/cpu.cfs_quota_us", "50000"],
    ["/sys/fs/cgroup/cpu,cpuacct/docker/app/cpu.cfs_period_us", "100000"],
  ]);
  const capacity = capacityFromFiles(files);
  const result = await capacity.refresh();
  assert.equal(result.resources.cpu.cores, 0.5);
  assert.equal(result.limit, 1);
  await capacity.close();
});

function capacityFromFiles(files, overrides = {}) {
  return createProtocolCapacity({
    platform: "linux",
    availableParallelism: () => 32,
    memoryTotal: () => 8 * 1024 * 1024 * 1024,
    memoryFree: () => 8 * 1024 * 1024 * 1024,
    readFile: async (file) => {
      if (!files.has(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(file);
    },
    ...overrides,
  });
}
