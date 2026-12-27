import assert from "node:assert/strict";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createDatabase } from "../src/console/infrastructure/database.mjs";

const drivers = process.env.SUB_CONVERT_TEST_DRIVER
  ? [process.env.SUB_CONVERT_TEST_DRIVER]
  : process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"];

for (const driver of drivers) {
  test(`${driver} 管理端任务六字段排序跨页且不越权`, { timeout: 90_000 }, async (t) => {
    const fixture = await createAdminFixture({ databaseDriver: driver });
    // PG 管理夹具对外提供隔离 schema 的 URL；不要依赖仅 SQLite 暴露的 database。
    const database = driver === "postgres"
      ? createDatabase({ connectionString: fixture.url, max: 2 }) : fixture.database;
    t.after(async () => {
      try { if (driver === "postgres") await database.close(); }
      finally { await fixture.close(); }
    });
    if (driver === "postgres") await database.start({ acquireLock: false });
    const admin = fixture.client();
    assert.equal((await admin.login()).status, 200);

    const keyRows = [];
    for (const name of ["A team", "B team", "C team"]) {
      const response = await admin.request("/api/admin/keys", {
        name, modules: ["authorization"], maxConcurrency: 2,
      });
      assert.equal(response.status, 201, JSON.stringify(response.data));
      keyRows.push(response.data);
    }
    const keyClient = fixture.client();
    assert.equal((await keyClient.key(keyRows[0].secret)).status, 200);
    const guestClient = fixture.client();
    const guest = await guestClient.guest();
    assert.ok([200, 201].includes(guest.status), JSON.stringify(guest.data));

    const jobs = Array.from({ length: 30 }, (_, index) => {
      const key = keyRows[index % keyRows.length];
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
      const lastOperationAt = index % 5 === 0 ? null
        : new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString();
      const prompt = `prompt-${String(index).padStart(2, "0")}`;
      const lastError = index % 7 === 0 ? `error-${String(index).padStart(2, "0")}` : "";
      return {
        id: `sort-${String(index).padStart(2, "0")}`,
        scope: `key:${key.id}`,
        source: key.name,
        email: `row-${String(index).padStart(2, "0")}@example.test`,
        status: ["completed", "failed", "queued"][index % 3],
        prompt,
        lastError,
        createdAt,
        updatedAt: new Date(Date.UTC(2026, 0, 3, 0, 30 - index)).toISOString(),
        lastOperationAt,
      };
    });
    await database.transaction(async ({ query }) => {
      for (const job of jobs) {
        await query(
          `INSERT INTO app_jobs
             (id,scope,email,status,created_at,updated_at,payload,view,selection)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [job.id, job.scope, job.email, job.status, job.createdAt, job.updatedAt,
            "{}", JSON.stringify(job), "{}"],
        );
      }
      // 仅用于权限边界断言，不参加 scopeType=key 的排序样本。
      await query(
        `INSERT INTO app_jobs
           (id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        ["admin-only", "admin:admin", "admin-only@example.test", "completed",
          jobs[0].createdAt, jobs[0].updatedAt, "{}", JSON.stringify({}), "{}"],
      );
      await query(
        `INSERT INTO app_jobs
           (id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        ["guest-only", guest.data.identity.scope, "guest-only@example.test", "completed",
          jobs[0].createdAt, jobs[0].updatedAt, "{}", JSON.stringify({}), "{}"],
      );
    });

    const adminQuery = async (params = {}) => {
      const query = new URLSearchParams({
        pageSize: "20", scopeType: "key", ...params,
      });
      const response = await admin.request(`/api/admin/jobs?${query}`);
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data;
    };
    const fields = ["email", "source", "status", "prompt", "createdAt", "lastOperationAt"];
    for (const sortBy of fields) {
      for (const sortDir of ["asc", "desc"]) {
        const first = await adminQuery({ page: "1", sortBy, sortDir });
        const second = await adminQuery({ page: "2", sortBy, sortDir });
        assert.equal(first.pagination.total, jobs.length);
        assert.equal(first.jobs.length, 20);
        assert.equal(second.jobs.length, 10);
        const expected = [...jobs].sort((left, right) => {
          const value = (job) => {
            if (sortBy === "source") return job.source;
            if (sortBy === "prompt") return job.lastError || job.prompt;
            if (sortBy === "lastOperationAt") return job.lastOperationAt || job.createdAt;
            return job[sortBy];
          };
          const a = value(left);
          const b = value(right);
          if (a === b) return right.id.localeCompare(left.id);
          return (a < b ? -1 : 1) * (sortDir === "asc" ? 1 : -1);
        });
        assert.deepEqual(
          [...first.jobs, ...second.jobs].map((job) => job.id),
          expected.map((job) => job.id),
          `${sortBy} ${sortDir}`,
        );
      }
    }

    const defaultOrder = await adminQuery({ page: "1" });
    const expectedDefault = [...jobs].sort((a, b) =>
      b.updatedAt === a.updatedAt ? b.id.localeCompare(a.id) : b.updatedAt.localeCompare(a.updatedAt));
    assert.deepEqual(defaultOrder.jobs.map((job) => job.id), expectedDefault.slice(0, 20).map((job) => job.id));

    const filtered = await adminQuery({ search: "row-2", sortBy: "email", sortDir: "desc" });
    const expectedFiltered = jobs.filter((job) => job.email.includes("row-2"))
      .sort((a, b) => b.email.localeCompare(a.email));
    assert.deepEqual(filtered.jobs.map((job) => job.id), expectedFiltered.map((job) => job.id));

    for (const params of [
      { sortBy: "unknown", sortDir: "asc" },
      { sortBy: "email", sortDir: "up" },
      { sortBy: "email" },
      { sortDir: "asc" },
    ]) {
      const query = new URLSearchParams({ pageSize: "20", ...params });
      assert.equal((await admin.request(`/api/admin/jobs?${query}`)).status, 400, JSON.stringify(params));
    }

    assert.equal((await guestClient.request("/api/admin/jobs")).status, 403);
    assert.equal((await keyClient.request("/api/admin/jobs")).status, 403);
    const keyScoped = await keyClient.request("/api/jobs/query", { page: 1, search: "", global: true });
    assert.equal(keyScoped.status, 200, JSON.stringify(keyScoped.data));
    assert.equal(keyScoped.data.pagination.total, 10);
    assert.ok(keyScoped.data.jobs.every((job) => job.scope === `key:${keyRows[0].id}`));
  });
}
