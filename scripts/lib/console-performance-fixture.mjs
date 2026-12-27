import { createJobLocks } from "../../src/console/application/job-locks.mjs";
import { createJobService } from "../../src/console/application/job-service.mjs";

// 只测本地调度工作量：不启动协议进程、不访问数据库或上游服务。
export function createConsolePerformanceFixture({
  taskCount = 1_000,
  scopeCount = 10,
  pageSize = 20,
  checkScope = null,
} = {}) {
  const counters = { jobVisits: 0, timestampReads: 0, permissionChecks: 0 };
  const jobs = new Map();
  const values = jobs.values.bind(jobs);
  jobs.values = function* () {
    for (const job of values()) { counters.jobVisits += 1; yield job; }
  };
  for (let index = 0; index < taskCount; index += 1) {
    const queuedAt = new Date(1_700_000_000_000 + ((index * 17) % taskCount)).toISOString();
    const job = {
      id: `perf-${index}`, email: `perf-${index}@example.test`,
      scope: `key:scope-${index % scopeCount}`, status: "queued", queuedMode: "full",
      createdAt: queuedAt, updatedAt: queuedAt, operationId: `operation-${index}`,
      child: null, runId: null, resultSaved: false, logs: "",
    };
    Object.defineProperty(job, "queuedAt", {
      enumerable: true,
      get() { counters.timestampReads += 1; return queuedAt; },
    });
    jobs.set(job.id, job);
  }
  const principal = { kind: "key", scope: "key:scope-0", maxConcurrency: 20 };
  const noop = () => {};
  const service = createJobService({
    jobs, locks: createJobLocks(), config: { outputRoot: process.cwd() },
    repository: { ensureJobDirectory: noop, removeJobDirectory: noop },
    persistence: {
      insert: noop, saveMetadata: async () => {}, saveCredentials: async () => {},
      async query(scope) {
        return { jobs: [...values()].filter((job) => scope === "*" || job.scope === scope)
          .slice(0, pageSize).map(({ id, status }) => ({ id, status })) };
      },
    },
    input: { normalizeLoginCredentials: (value) => value, normalizeTotpSecret: (value) => value },
    mail: { baseline: noop, stop: noop, poll: noop, close: noop },
    sms: { release: noop, stop: noop, poll: noop, complete: noop, close: noop },
    runner: { start() { throw new Error("performance fixture must stay paused"); }, terminate: noop },
    access: {
      require: noop, requireAdmin: noop,
      async checkScope(scope, module) {
        counters.permissionChecks += 1;
        return checkScope ? checkScope(scope, module) : { ...principal, scope };
      },
      getSettings: () => ({
        limits: { protocol: 20, network: 20, queue: taskCount, keyQueue: taskCount },
        integrations: {},
      }),
    },
    fingerprints: { select: noop }, isClosing: () => false,
  });
  return {
    jobs, service, principal, counters,
    resetCounters() { for (const key of Object.keys(counters)) counters[key] = 0; },
    async close() {
      for (const job of values()) job.status = "canceled";
      await service.close();
    },
  };
}
