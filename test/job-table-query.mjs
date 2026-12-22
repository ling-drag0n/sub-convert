import assert from "node:assert/strict";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

const drivers = process.env.SUB_CONVERT_TEST_DRIVER
  ? [process.env.SUB_CONVERT_TEST_DRIVER]
  : process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"];

for (const driver of drivers) {
  test(`${driver} 工作区表格按全量匹配结果排序、分页并隔离其他工作区`, { timeout: 60_000 }, async (t) => {
    const fixture = await createAdminFixture({ databaseDriver: driver });
    t.after(() => fixture.close());
    const client = fixture.client();
    const { data: { identity } } = await client.guest();
    const query = async (body) => {
      const result = await client.request("/api/jobs/query", body);
      assert.equal(result.status, 200, JSON.stringify(result.data));
      return result.data;
    };
    const time = (i) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    const pad = (i) => String(i).padStart(2, "0");
    const jobs = Array.from({ length: 25 }, (_, i) => ({
      id: `job-${pad(i)}`,
      scope: identity.scope,
      email: `row${pad(i)}${i === 24 ? "_100%" : ""}@example.test`,
      status: i % 2 ? "failed" : "completed",
      prompt: `Step ${i % 3}`,
      createdAt: time(i * 7 % 25),
      updatedAt: time(24 - i),
      lastOperationAt: i === 24 ? null : time(i * 3 % 25),
    }));
    const foreign = { ...jobs[24], id: "other", scope: "admin:admin" };
    for (const job of [...jobs, foreign]) {
      await fixture.pool.query(
        `INSERT INTO app_jobs (id,scope,email,status,created_at,updated_at,payload,view,selection)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [job.id, job.scope, job.email, job.status, job.createdAt, job.updatedAt, "{}", JSON.stringify(job), "{}"],
      );
    }

    const initial = await client.request("/api/jobs");
    assert.deepEqual(initial.data.jobs.map((job) => job.id), jobs.slice(0, 20).map((job) => job.id));
    for (const sortBy of ["email", "status", "prompt", "createdAt", "lastOperationAt"]) {
      for (const sortDir of ["asc", "desc"]) {
        const first = await query({ page: 1, sortBy, sortDir });
        const next = await query({ page: 2, sortBy, sortDir });
        assert.equal(first.pagination.total, 25);
        assert.equal(first.jobs.length, 20);
        assert.equal(next.jobs.length, 5);
        const expected = [...jobs].sort((a, b) => {
          const left = a[sortBy] || a.createdAt;
          const right = b[sortBy] || b.createdAt;
          if (left === right) return b.id.localeCompare(a.id);
          return (left < right ? -1 : 1) * (sortDir === "asc" ? 1 : -1);
        });
        assert.deepEqual([...first.jobs, ...next.jobs].map((job) => job.id),
          expected.map((job) => job.id), `${sortBy} ${sortDir}`);
      }
    }

    const partial = await query({ search: "  RoW2  ", emails: [], page: 9 });
    assert.deepEqual(partial.pagination, { page: 1, pageSize: 20, total: 5, totalPages: 1 });
    assert.equal(partial.stats.completed, 3);
    assert.equal(partial.filter.active, true);
    const combined = await query({
      search: "row2", emails: [jobs[1].email, jobs[22].email, jobs[24].email],
      sortBy: "email", sortDir: "desc",
    });
    assert.deepEqual(combined.jobs.map((job) => job.id), ["job-24", "job-22"]);
    for (const search of ["_", "%"]) {
      const scoped = await query({ search, scope: "*", global: true, pageSize: 100, status: "failed" });
      assert.deepEqual(scoped.jobs.map((job) => job.id), ["job-24"]);
      assert.equal(scoped.pagination.pageSize, 20);
    }
    assert.equal((await query({ search: "no-match" })).pagination.total, 0);
    for (const body of [
      { sortBy: "constructor", sortDir: "asc" },
      { sortBy: "email DESC", sortDir: "asc" },
      { sortBy: "email", sortDir: "desc, id" },
      { sortBy: ["email"], sortDir: "asc" },
      { sortBy: "email" }, { sortDir: "asc" },
      { search: {} }, { search: "a".repeat(255) }, { search: "\u0000" },
    ]) {
      assert.equal((await client.request("/api/jobs/query", body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await client.request("/api/jobs/query", { search: "row" }, { omitCsrf: true })).status, 403);
  });
}
