import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { listParameters } from "../src/console/infrastructure/database-values.mjs";

const fixture = await createAdminFixture({ databaseDriver: "sqlite", authorizationProxy: true });
try {
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const rows = 10_000, concurrency = 100, requests = 1_000;
  const seedStarted = performance.now();
  await fixture.database.transaction(async ({ query }) => {
    for (let start = 0; start < rows; start += 200) {
      const parameters = [];
      const values = [];
      for (let i = start; i < Math.min(rows, start + 200); i += 1) {
        const at = new Date(Date.now() - i * 1_000).toISOString();
        values.push(`(${listParameters([
          `capacity-${i}`, "admin:admin", `capacity-${i}@example.test`,
          "completed", at, at, "{}", JSON.stringify({ canDownload: true, resultSaved: true }), "{}",
        ], parameters)})`);
      }
      await query(
        `INSERT INTO app_jobs(id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ${values.join(",")}`,
        parameters,
      );
    }
  });
  const seedMs = performance.now() - seedStarted;
  const durations = [], errors = [];
  let maxWaiting = 0;
  const sample = setInterval(() => {
    maxWaiting = Math.max(maxWaiting, fixture.app.getState().database.waitingCount);
  }, 10);
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  eventLoop.enable();
  const cpu = process.cpuUsage();
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let iteration = 0; iteration < requests / concurrency; iteration += 1) {
      const begin = performance.now();
      try {
        const result = await admin.request(`/api/jobs?page=${(worker * 10 + iteration) % 500 + 1}`);
        assert.equal(result.status, 200);
        assert.equal(result.data.jobs.length, 20);
        assert.equal(result.data.pagination.total, rows);
        assert.equal("selection" in result.data, false);
      } catch (error) { errors.push(error.message); }
      durations.push(performance.now() - begin);
    }
  }));
  clearInterval(sample);
  eventLoop.disable();
  durations.sort((a, b) => a - b);
  const usage = process.cpuUsage(cpu);
  const evidence = {
    status: errors.length ? "failed" : "passed",
    testedAt: new Date().toISOString(), database: "sqlite",
    sqliteVersion: process.versions.sqlite, nodeVersion: process.version,
    kind: "authenticated HTTP task list", rows, concurrency, requests,
    metrics: fixture.app.getState().database, maximumWaiting: maxWaiting,
    seedMs: round(seedMs), elapsedMs: round(performance.now() - started),
    p50Ms: round(durations[Math.floor(durations.length * 0.50)]),
    p95Ms: round(durations[Math.floor(durations.length * 0.95)]),
    eventLoopP95Ms: round(eventLoop.percentile(95) / 1e6),
    cpuUserMs: round(usage.user / 1_000), cpuSystemMs: round(usage.system / 1_000),
    rssBytes: process.memoryUsage().rss, errors,
    upstream: "none — metadata HTTP only; not OAuth throughput",
  };
  const report = path.resolve(import.meta.dirname, "../docs/CAPACITY_SQLITE_20261206.json");
  await fs.writeFile(report, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
  assert.equal(evidence.metrics.connections, 1);
  assert.equal(errors.length, 0);
} finally { await fixture.close(); }

function round(value) { return Math.round(value * 100) / 100; }
