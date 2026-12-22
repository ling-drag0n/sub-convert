import { performance } from "node:perf_hooks";

import { createJobQueue } from "../src/console/application/job-queue.mjs";

const tasks = Math.min(100_000, positiveInteger(readArg("--tasks", process.env.BENCH_TASKS), 1_000));
const concurrency = Math.min(tasks, positiveInteger(readArg("--concurrency", process.env.BENCH_CONCURRENCY), 20));
const taskMs = nonNegativeInteger(readArg("--task-ms", process.env.BENCH_TASK_MS), 2);
const timeoutMs = positiveInteger(readArg("--timeout-ms", process.env.BENCH_TIMEOUT_MS), 60_000);

const jobs = new Map();
const queueWaits = [];
let queue;
let completed = 0;
let peakActive = 0;
let active = 0;
let errors = 0;
const started = performance.now();

for (let index = 0; index < tasks; index += 1) {
  const id = `bench-${index}`;
  jobs.set(id, {
    id,
    email: `${id}@fixture.test`,
    scope: "fixture:bench",
    status: "queued",
    queuedAt: new Date(Date.now() + index).toISOString(),
    queuedMode: "full",
    queueRunId: null,
    metadataWritePromise: null,
    deleted: false,
    pendingCreation: false,
    enqueuedAt: performance.now(),
  });
}

queue = createJobQueue({
  jobs,
  getLimits: () => ({ protocol: concurrency }),
  getProtocolCapacity: ({ configuredLimit }) => ({ limit: configuredLimit }),
  checkScope: () => ({ maxConcurrency: concurrency }),
  networkCount: () => 0,
  isActive: (status) => !["completed", "failed", "canceled", "queued"].includes(status),
  occupiesActiveSlot: (job) => (
    !["completed", "failed", "canceled", "queued"].includes(job.status) || Boolean(job.child)
  ),
  saveJobMetadata: async () => {},
  prepareAndLaunchJob: async (job) => {
    queueWaits.push(performance.now() - job.enqueuedAt);
    active += 1;
    peakActive = Math.max(peakActive, active);
    setTimeout(() => {
      try {
        job.status = "completed";
        active -= 1;
        completed += 1;
        queue.schedule();
      } catch {
        errors += 1;
      }
    }, taskMs).unref?.();
  },
});

await queue.schedule();
const deadline = performance.now() + timeoutMs;
while (completed < tasks && performance.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - performance.now()))));
}
if (completed < tasks) errors += tasks - completed;
await queue.close();

const durationMs = Math.round(performance.now() - started);
const sortedWaits = queueWaits.toSorted((left, right) => left - right);
const result = {
  mode: "local-mock",
  tasks,
  concurrency,
  taskMs,
  durationMs,
  throughputPerSecond: durationMs > 0 ? Number((completed * 1_000 / durationMs).toFixed(2)) : 0,
  queueWaitMs: {
    p50: percentile(sortedWaits, 0.50),
    p95: percentile(sortedWaits, 0.95),
  },
  peakActive,
  completed,
  errors,
};
console.log(JSON.stringify(result, null, 2));
if (errors || peakActive > concurrency) process.exitCode = 1;

function readArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  return Number(values[Math.min(values.length - 1, Math.floor((values.length - 1) * ratio))].toFixed(2));
}
