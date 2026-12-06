import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { createDatabase } from "../src/console/infrastructure/database.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
const databaseSkip = connectionString
  ? false
  : "SUB_CONVERT_TEST_DATABASE_URL is not set";
const migration = await fs.readFile(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations", "001_initial.sql"),
  "utf8",
);

test("真实 PostgreSQL：隔离、分页、并发唯一性与 advisory lock", {
  timeout: 180_000,
  skip: databaseSkip,
}, async () => {
  const base = new pg.Pool({ connectionString, max: 4 });
  const schema = `fixture_${crypto.randomBytes(6).toString("hex")}`;
  await base.query(`CREATE SCHEMA "${schema}"`);
  const options = `-c search_path=${schema}`;
  const pool = new pg.Pool({ connectionString, options, max: 10, connectionTimeoutMillis: 2_000 });
  const db = createDatabase({ pool, queryTimeoutMs: 5_000 });
  const secrets = createSecretBox(Buffer.alloc(32, 0x3a));
  const jobs = new Map();
  const persistence = createDatabaseJobPersistence({
    jobs, recordStore: createJobRecordStore({ database: db }), secrets,
  });
  const startedAt = Date.now();

  try {
    await pool.query(migration);
    await db.start({ lockScope: schema });

    const payload = JSON.stringify(secrets.seal({ status: "completed" }, "fixture"));
    await pool.query(
      `INSERT INTO app_jobs
        (id,scope,email,status,created_at,updated_at,payload,view,selection)
       SELECT md5('bench-' || g::text), 'bench', 'bench-' || g || '@example.test',
              CASE WHEN g % 5 = 0 THEN 'completed' ELSE 'failed' END,
              now() - (g || ' seconds')::interval, now() - (g || ' seconds')::interval,
              $1::text,
              jsonb_build_object('email','bench-' || g || '@example.test','status',
                CASE WHEN g % 5 = 0 THEN 'completed' ELSE 'failed' END,
                'resultSaved', (g % 5 = 0)),
              jsonb_build_object('id','placeholder','email','bench-' || g || '@example.test')
       FROM generate_series(1, 10000) AS g`,
      [payload],
    );

    const page = await persistence.query("bench", 250);
    assert.equal(page.jobs.length, 20);
    assert.equal(page.pagination.total, 10_000);
    assert.equal(page.pagination.totalPages, 500);
    assert.equal(page.stats.completed, 2_000);

    const samples = [];
    const failures = [];
    const workers = 100;
    const requestsPerWorker = 10;
    await Promise.all(Array.from({ length: workers }, async (_, worker) => {
      for (let request = 0; request < requestsPerWorker; request += 1) {
        const begin = performance.now();
        try {
          const pageNumber = ((worker * requestsPerWorker + request) % 500) + 1;
          const result = await persistence.query("bench", pageNumber);
          assert.equal(result.jobs.length, 20);
        } catch (error) {
          failures.push(error);
        } finally {
          samples.push(performance.now() - begin);
        }
      }
    }));
    samples.sort((a, b) => a - b);
    const p50 = percentile(samples, 0.50);
    const p95 = percentile(samples, 0.95);
    console.log(JSON.stringify({
      benchmark: "postgresql-query",
      rows: 10_000,
      concurrent: workers,
      requests: 1_000,
      p50_ms: round(p50),
      p95_ms: round(p95),
      errors: failures.length,
      elapsed_ms: Date.now() - startedAt,
      error_codes: [...new Set(failures.map((error) => error?.code || error?.message).slice(0, 10))],
    }));
    assert.equal(failures.length, 0);

    const uniqueJobs = Array.from({ length: 100 }, (_, index) => ({
      id: crypto.randomUUID(),
      scope: "same-scope",
      email: "same@example.test",
      status: "queued",
      createdAt: new Date().toISOString(),
      prompt: "queued",
      resultSaved: false,
    }));
    const outcomes = await Promise.allSettled(uniqueJobs.map((job) => persistence.insert(job)));
    assert.equal(outcomes.filter((item) => item.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter((item) => item.status === "rejected"
      && item.reason?.code === "ERR_DATABASE_UNIQUE").length, 99);

    await Promise.all([
      persistence.insert({ id: crypto.randomUUID(), scope: "key:a", email: "isolated@example.test", status: "completed", createdAt: new Date().toISOString(), resultSaved: true }),
      persistence.insert({ id: crypto.randomUUID(), scope: "key:b", email: "isolated@example.test", status: "completed", createdAt: new Date().toISOString(), resultSaved: true }),
    ]);
    assert.equal((await persistence.query("key:a", 1)).pagination.total, 1);
    assert.equal((await persistence.query("key:b", 1)).pagination.total, 1);

    const secondPool = new pg.Pool({ connectionString, options, max: 4 });
    const secondDb = createDatabase({ pool: secondPool });
    await assert.rejects(
      () => secondDb.start({ lockScope: schema }),
      (error) => error.code === "ERR_DATABASE_INSTANCE_LOCK",
    );
    await secondDb.close();
  } finally {
    await db.close().catch(() => {});
    await base.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await base.end();
  }
});

function percentile(values, ratio) {
  if (!values.length) return 0;
  return values[Math.min(values.length - 1, Math.floor(values.length * ratio))];
}

function round(value) {
  return Math.round(value * 100) / 100;
}
