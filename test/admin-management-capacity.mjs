import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const artifactRoot = path.join(projectRoot, "artifacts");

const TOTAL_ROWS = 10_000;
const SCOPE_COUNT = 20;
const BASELINE_REQUEST_COUNT = 1_000;
const BASELINE_CONCURRENCY = 100;
const BASELINE_PAGE_SIZE = 20;
const MIXED_REQUEST_COUNT = 200;
const MIXED_CONCURRENCY = 50;
const MIXED_PAGE_SIZE = 100;
const MAX_RESPONSE_BYTES = 512 * 1024;

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return Number(sorted[index].toFixed(3));
}

function scopeFor(index) {
  return `key:capacity-${String(index % SCOPE_COUNT).padStart(2, "0")}`;
}

function seededJob(index) {
  const createdAt = new Date(Date.UTC(2026, 0, 1) + index * 1_000).toISOString();
  const status = ["completed", "failed", "queued", "working", "canceled"][index % 5];
  const scope = scopeFor(index);
  const email = `capacity-${String(index).padStart(5, "0")}@example.test`;
  const view = {
    id: `capacity-${index}`,
    scope,
    email,
    status,
    createdAt,
    updatedAt: createdAt,
    resultSaved: status === "completed",
    canDownload: status === "completed",
    prompt: "capacity fixture",
  };
  return {
    id: view.id,
    scope,
    email,
    status,
    createdAt,
    view: JSON.stringify(view),
  };
}

async function seedJobs(fixture) {
  await fixture.database.transaction(async ({ query }) => {
    for (let start = 0; start < TOTAL_ROWS; start += 500) {
      for (let index = start; index < Math.min(start + 500, TOTAL_ROWS); index += 1) {
        const row = seededJob(index);
        await query(
          `INSERT INTO app_jobs
             (id,scope,email,status,created_at,updated_at,payload,view,selection)
           VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
          [row.id, row.scope, row.email, row.status, row.createdAt, "{}", row.view, "{}"],
        );
      }
    }
  });
}

function baselineUrl(baseUrl, index) {
  const params = new URLSearchParams({
    page: String((index % (TOTAL_ROWS / BASELINE_PAGE_SIZE)) + 1),
    pageSize: String(BASELINE_PAGE_SIZE),
  });
  return `${baseUrl}/api/admin/jobs?${params}`;
}

function mixedUrl(baseUrl, index) {
  const params = new URLSearchParams({
    page: String((index % 5) + 1),
    pageSize: String(MIXED_PAGE_SIZE),
    scopeType: "key",
  });
  if (index % 4 === 0) params.set("status", "completed");
  if (index % 4 === 1) params.set("status", "active");
  if (index % 4 === 2) params.set("scope", scopeFor(index));
  if (index % 4 === 3) params.set("search", `capacity-${String(index % 100).padStart(2, "0")}`);
  return `${baseUrl}/api/admin/jobs?${params}`;
}

async function runRequest(baseUrl, cookie, csrf, url, index) {
  const started = performance.now();
  const response = await fetch(url, {
    headers: {
      cookie,
      "x-csrf-token": csrf,
    },
    signal: AbortSignal.timeout(60_000),
  });
  const body = Buffer.from(await response.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(body.toString("utf8"));
  } catch {
    // 让下面的合同断言将非 JSON 响应报告为失败。
  }
  const durationMs = performance.now() - started;
  return {
    index,
    status: response.status,
    durationMs,
    responseBytes: body.byteLength,
    page: data?.pagination?.page ?? null,
    total: data?.pagination?.total ?? null,
    rowCount: Array.isArray(data?.jobs) ? data.jobs.length : null,
    hasPrivateFields: Array.isArray(data?.jobs)
      && data.jobs.some((job) => "payload" in job || "logs" in job),
    ok: response.status === 200 && Array.isArray(data?.jobs) && data.pagination?.total >= 0,
  };
}

async function runConcurrent({
  baseUrl, cookie, csrf, requestCount, concurrency, urlFactory,
}) {
  const started = performance.now();
  let cursor = 0;
  const results = [];
  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= requestCount) return;
      results.push(await runRequest(
        baseUrl, cookie, csrf, urlFactory(baseUrl, index), index,
      ));
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return {
    results,
    durationMs: performance.now() - started,
  };
}

async function explainBaseline(fixture) {
  const result = await fixture.database.query(
      `EXPLAIN QUERY PLAN
         SELECT id,scope,email,status,created_at,updated_at,view
           FROM app_jobs
          WHERE 1=1
          ORDER BY updated_at DESC,id DESC
          LIMIT $1 OFFSET $2`,
      [BASELINE_PAGE_SIZE, 0],
    );
  const plan = result.rows;
  assert.ok(plan.length, "EXPLAIN 必须返回执行计划");
  assert.ok(plan.some((row) => row.detail.includes("app_jobs_updated_idx")), "当前页必须使用全局排序索引");
  assert.equal(plan.some((row) => row.detail.includes("TEMP B-TREE")), false, "当前页不应进行全表临时排序");
  return plan;
}

test("管理员全局任务容量：10k 任务、20 工作区、100 并发、1000 次真实 API 请求", {
  timeout: 600_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());

  const admin = fixture.client();
  const login = await admin.login();
  assert.equal(login.status, 200, JSON.stringify(login.data));
  await seedJobs(fixture);

  const seedCount = await fixture.database.query("SELECT COUNT(*) AS count FROM app_jobs");
  assert.equal(Number(seedCount.rows[0].count), TOTAL_ROWS);
  const explain = await explainBaseline(fixture);

  const baseline = await runConcurrent({
    baseUrl: fixture.baseUrl,
    cookie: admin.cookie,
    csrf: admin.csrf,
    requestCount: BASELINE_REQUEST_COUNT,
    concurrency: BASELINE_CONCURRENCY,
    urlFactory: baselineUrl,
  });
  const mixed = await runConcurrent({
    baseUrl: fixture.baseUrl,
    cookie: admin.cookie,
    csrf: admin.csrf,
    requestCount: MIXED_REQUEST_COUNT,
    concurrency: MIXED_CONCURRENCY,
    urlFactory: mixedUrl,
  });

  assert.equal(baseline.results.length, BASELINE_REQUEST_COUNT);
  assert.ok(baseline.results.every((item) => item.ok));
  for (const item of baseline.results) {
    assert.equal(item.total, TOTAL_ROWS);
    assert.equal(item.rowCount, BASELINE_PAGE_SIZE);
    assert.equal(item.page, (item.index % (TOTAL_ROWS / BASELINE_PAGE_SIZE)) + 1);
    assert.equal(item.hasPrivateFields, false);
    assert.ok(item.responseBytes <= MAX_RESPONSE_BYTES);
  }
  assert.equal(mixed.results.length, MIXED_REQUEST_COUNT);
  assert.ok(mixed.results.every((item) => item.ok));
  assert.ok(mixed.results.every((item) => item.responseBytes <= MAX_RESPONSE_BYTES));

  const summarize = (results, durationMs, requestCount, concurrency, pageSize) => ({
    requests: requestCount,
    concurrency,
    pageSize,
    durationMs: Number(durationMs.toFixed(3)),
    throughputPerSecond: Number((requestCount / (durationMs / 1_000)).toFixed(3)),
    errors: results.filter((item) => !item.ok).length,
    maxResponseBytes: Math.max(...results.map((item) => item.responseBytes)),
    latencyMs: {
      p50: percentile(results.map((item) => item.durationMs), 0.5),
      p95: percentile(results.map((item) => item.durationMs), 0.95),
      p99: percentile(results.map((item) => item.durationMs), 0.99),
      max: Number(Math.max(...results.map((item) => item.durationMs)).toFixed(3)),
    },
  });
  const report = {
    generatedAt: new Date().toISOString(),
    driver: fixture.driver,
    endpoint: "/api/admin/jobs",
    scope: "isolated SQLite metadata HTTP only; not OAuth or PostgreSQL throughput",
    dataset: {
      rows: TOTAL_ROWS,
      scopes: SCOPE_COUNT,
      statusDistribution: {
        completed: TOTAL_ROWS / 5,
        failed: TOTAL_ROWS / 5,
        queued: TOTAL_ROWS / 5,
        working: TOTAL_ROWS / 5,
        canceled: TOTAL_ROWS / 5,
      },
    },
    maxResponseBytes: MAX_RESPONSE_BYTES,
    explain,
    scenarios: {
      baseline: summarize(
        baseline.results, baseline.durationMs,
        BASELINE_REQUEST_COUNT, BASELINE_CONCURRENCY, BASELINE_PAGE_SIZE,
      ),
      mixedFilters: summarize(
        mixed.results, mixed.durationMs,
        MIXED_REQUEST_COUNT, MIXED_CONCURRENCY, MIXED_PAGE_SIZE,
      ),
    },
    node: process.version,
  };

  await fs.mkdir(artifactRoot, { recursive: true });
  const stamp = report.generatedAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const artifactPath = path.join(artifactRoot, `admin-management-capacity-${stamp}.json`);
  await fs.writeFile(artifactPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ artifactPath, ...report }));
});
