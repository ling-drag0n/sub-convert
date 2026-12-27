import { performance } from "node:perf_hooks";
import { createProtocolCapacity } from "../src/console/infrastructure/protocol-capacity.mjs";
import { createConsolePerformanceFixture } from "./lib/console-performance-fixture.mjs";
import { createJobQueue } from "../src/console/application/job-queue.mjs";
import { isActiveStatus, occupiesActiveSlot } from "../src/console/domain/job-state.mjs";

const fixture = createConsolePerformanceFixture();
const queryIterations = 20;
const snapshotIterations = 20_000;
const results = { mode: "local-mock-operation-counts", tasks: 1_000, scopes: 10, pageSize: 20 };
try {
  await fixture.service.forPrincipal(fixture.principal).query({ page: 1 });
  fixture.resetCounters();
  let checksum = 0;
  let started = performance.now();
  for (let index = 0; index < queryIterations; index += 1) {
    const page = await fixture.service.forPrincipal(fixture.principal).query({ page: 1 });
    checksum += page.jobs.reduce((sum, job) => sum + job.queuePosition, 0);
  }
  results.queuedPage = {
    iterations: queryIterations, durationMs: elapsed(started),
    ...fixture.counters, positionChecksum: checksum,
  };
  fixture.resetCounters();
  started = performance.now();
  await fixture.service.reconcile();
  results.permissionSweep = { durationMs: elapsed(started), ...fixture.counters };
  let active = 0;
  for (const job of fixture.jobs.values()) {
    if (active++ < 20) job.status = "working";
  }
  const queue = createJobQueue({
    jobs: fixture.jobs, getLimits: () => ({ protocol: 20 }),
    checkScope: async () => fixture.principal,
    isActive: isActiveStatus, occupiesActiveSlot,
    saveJobMetadata: async () => {},
    prepareAndLaunchJob() { throw new Error("full queue must not start another job"); },
  });
  fixture.resetCounters();
  started = performance.now();
  await queue.schedule();
  results.fullQueueSchedule = { durationMs: elapsed(started), ...fixture.counters };
  await queue.close();
} finally {
  await fixture.close();
}

const capacity = createProtocolCapacity({
  env: { SUB_CONVERT_PROTOCOL_CAPACITY_REFRESH_MS: "0" },
  sampleResources: async () => ({
    platform: "linux", cgroup: { version: 2, path: "/fixture" },
    pids: { current: 100, max: 2_048 },
    memory: { current: 512 * 1024 ** 2, max: 16 * 1024 ** 3 },
    cpu: { cores: 16 }, host: { cpuCount: 16, memoryMax: 32 * 1024 ** 3 },
    measuredAt: 1_700_000_000_000,
  }),
});
try {
  await capacity.start();
  for (const includeResources of [true, false]) {
    let copies = 0;
    let checksum = 0;
    const started = performance.now();
    for (let index = 0; index < snapshotIterations; index += 1) {
      const snapshot = capacity.snapshot({ configuredLimit: 20, active: 5, includeResources });
      if (snapshot.resources) copies += 1;
      checksum += snapshot.limit;
    }
    results[includeResources ? "fullCapacitySnapshot" : "compactCapacitySnapshot"] = {
      iterations: snapshotIterations, durationMs: elapsed(started),
      resourceCopies: copies, limitChecksum: checksum,
    };
  }
} finally {
  await capacity.close();
}
if (process.argv.includes("--include-runtime")) {
  // 可选的本机解释器/worker 冷启动测量，仅列举支持的 profile，不发 HTTP 请求。
  const [{ resolvePythonCommand }, { TlsFingerprintTransport }] = await Promise.all([
    import("../src/python-runtime.mjs"), import("../src/tls-transport.mjs"),
  ]);
  const runtime = { mode: "local-runtime-startup-no-network" };
  let transport;
  try {
    let started = performance.now();
    await resolvePythonCommand({ timeoutMs: 5_000 });
    runtime.pythonColdProbeMs = elapsed(started);
    started = performance.now();
    await resolvePythonCommand({ timeoutMs: 5_000 });
    runtime.pythonCachedProbeMs = elapsed(started);
    transport = new TlsFingerprintTransport({ startupTimeoutMs: 5_000, cloudflareSolver: false });
    started = performance.now();
    const catalog = await transport.send({ operation: "list_profiles", timeoutMs: 5_000 });
    runtime.workerStartupAndProfileListMs = elapsed(started);
    runtime.profileCount = catalog.profiles?.length || 0;
  } catch (error) {
    runtime.errorCode = error.code || error.name;
  } finally {
    if (transport) {
      try { await transport.close(); runtime.workerCloseReturned = true; }
      catch (error) { runtime.closeErrorCode = error.code || error.name; }
    }
  }
  results.runtimeStartup = runtime;
}
console.log(JSON.stringify(results, null, 2));

function elapsed(started) {
  return Number((performance.now() - started).toFixed(2));
}
