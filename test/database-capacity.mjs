import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const fixture = await createAdminFixture({ authorizationProxy: true });
try {
  const admin = fixture.client();
  assert.equal((await admin.login()).status, 200);
  const schemaScope = "admin:admin";
  await fixture.pool.query(
    `INSERT INTO app_jobs(id,scope,email,status,created_at,updated_at,payload,view,selection)
     SELECT md5('capacity-'||n::text), $1, 'capacity-'||n||'@example.test',
       'completed',now()-(n||' seconds')::interval,now()-(n||' seconds')::interval,
       '{}',jsonb_build_object('canDownload',true,'resultSaved',true), '{}'
     FROM generate_series(1,10000) n`, [schemaScope],
  );
  const rows = 10_000, concurrency = 100, requests = 1_000;
  const durations = [];
  const responseBytes = [];
  const errors = [];
  const initialPool = fixture.app.getState().database;
  assert.equal(initialPool.max, 10, "容量指标必须来自生产同款应用连接池");
  assert.notEqual(initialPool.max, fixture.pool.options.max, "观察池不参与应用容量采样");
  let maximumPoolWaiters = 0;
  let maximumPoolConnections = initialPool.totalCount;
  const poolTimer = setInterval(() => {
    const pool = fixture.app.getState().database;
    maximumPoolWaiters = Math.max(maximumPoolWaiters, pool.waitingCount);
    maximumPoolConnections = Math.max(maximumPoolConnections, pool.totalCount);
  }, 10);
  const cpu = process.cpuUsage();
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let iteration = 0; iteration < requests / concurrency; iteration += 1) {
      const begin = performance.now();
      const page = (worker * 10 + iteration) % 500 + 1;
      try {
        const result = await admin.request(`/api/jobs?page=${page}`);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.jobs.length, 20);
        assert.equal(result.data.pagination.total, rows);
        assert.equal("selection" in result.data, false);
        responseBytes.push(Buffer.byteLength(JSON.stringify(result.data)));
      } catch (error) { errors.push(error.message); }
      durations.push(performance.now() - begin);
    }
  }));
  clearInterval(poolTimer);
  durations.sort((a, b) => a - b);
  const cpuUsage = process.cpuUsage(cpu);
  const finalPool = fixture.app.getState().database;
  const evidence = {
    status: errors.length ? "failed" : "passed",
    testedAt: new Date().toISOString(), kind: "authenticated HTTP task list",
    rows, concurrency, requests,
    poolSource: "application-owned pg.Pool; includes the advisory-lock client",
    poolMax: finalPool.max, poolConnections: finalPool.totalCount,
    maximumPoolConnections, maximumPoolWaiters, elapsedMs: round(performance.now() - started),
    p50Ms: round(durations[Math.floor(durations.length * .50)]),
    p95Ms: round(durations[Math.floor(durations.length * .95)]),
    maxResponseBytes: Math.max(...responseBytes),
    cpuUserMs: round(cpuUsage.user / 1000), cpuSystemMs: round(cpuUsage.system / 1000),
    rssBytes: process.memoryUsage().rss, errors,
    upstream: "none — metadata HTTP only; not OAuth throughput",
  };
  const report = path.resolve(import.meta.dirname, "../docs/CAPACITY_ADMIN_20261206.json");
  await fs.writeFile(report, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
  assert.equal(errors.length, 0);
} finally { await fixture.close(); }

function round(value) { return Math.round(value * 100) / 100; }
