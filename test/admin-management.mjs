import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";

const STATUSES = ["completed", "failed", "canceled", "queued", "working"];

async function seedJobs(fixture, rows) {
  const secrets = createSecretBox(fixture.key);
  await fixture.database.transaction(async ({ query }) => {
    for (const row of rows) {
      const view = {
        id: row.id,
        scope: row.scope,
        email: row.email,
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        resultSaved: row.status === "completed",
        canDownload: row.status === "completed",
        prompt: `fixture ${row.index}`,
      };
      const payload = {
        ...view,
        scope: row.scope,
        pendingCreation: false,
        deleted: false,
        child: null,
        runId: null,
        queueRunId: null,
        runMode: null,
      };
      await query(
        `INSERT INTO app_jobs
          (id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          row.id, row.scope, row.email, row.status, row.createdAt, row.updatedAt,
          JSON.stringify(secrets.seal(payload, `job:${row.scope}:${row.id}`)),
          JSON.stringify(view), "{}",
        ],
      );
    }
  });
}

function fixtureRows(count = 120) {
  return Array.from({ length: count }, (_, index) => {
    const scope = index % 3 === 0
      ? "admin:admin"
      : index % 3 === 1
        ? "key:fixture-key"
        : "guest:fixture-guest";
    const createdAt = new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString();
    return {
      index,
      id: crypto.randomUUID(),
      scope,
      email: `scale-${String(index).padStart(3, "0")}@example.test`,
      status: STATUSES[index % STATUSES.length],
      createdAt,
      updatedAt: createdAt,
    };
  });
}

async function loginAdmin(fixture) {
  const admin = fixture.client();
  const response = await admin.login();
  assert.equal(response.status, 200, JSON.stringify(response.data));
  return admin;
}

test("管理员任务查询：分页、页码钳位、状态/工作区/邮箱/日期组合筛选", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const admin = await loginAdmin(fixture);
  const rows = fixtureRows();
  await seedJobs(fixture, rows);

  const first = await admin.request("/api/admin/jobs?page=1&pageSize=50");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.pagination.page, 1);
  assert.equal(first.data.pagination.pageSize, 50);
  assert.equal(first.data.jobs.length, 50);
  assert.equal(first.data.pagination.total, rows.length);
  assert.equal(first.data.jobs.some((job) => "payload" in job || "logs" in job), false);

  const last = await admin.request("/api/admin/jobs?page=999&pageSize=100");
  assert.equal(last.status, 200, JSON.stringify(last.data));
  assert.equal(last.data.pagination.page, 2);
  assert.equal(last.data.pagination.totalPages, 2);
  assert.equal(last.data.jobs.length, 20);

  const status = await admin.request("/api/admin/jobs?status=completed&pageSize=100");
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.jobs.length, 24);
  assert.ok(status.data.jobs.every((job) => job.status === "completed"));

  const active = await admin.request("/api/admin/jobs?status=active&pageSize=100");
  assert.equal(active.status, 200, JSON.stringify(active.data));
  assert.ok(active.data.jobs.length > 0);
  assert.ok(active.data.jobs.every((job) => !["queued", "completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)));

  const keyScope = await admin.request("/api/admin/jobs?scopeType=key&pageSize=100");
  assert.equal(keyScope.status, 200, JSON.stringify(keyScope.data));
  assert.equal(keyScope.data.pagination.total, 40);
  assert.ok(keyScope.data.jobs.every((job) => job.scope === "key:fixture-key"));

  const exactScope = await admin.request("/api/admin/jobs?scope=key%3Afixture-key&pageSize=100");
  assert.equal(exactScope.status, 200, JSON.stringify(exactScope.data));
  assert.equal(exactScope.data.pagination.total, 40);

  const search = await admin.request("/api/admin/jobs?search=scale-01&pageSize=100");
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.equal(search.data.pagination.total, 10);
  assert.ok(search.data.jobs.every((job) => job.email.includes("scale-01")));

  const start = rows[25].createdAt;
  const end = rows[50].createdAt;
  const range = await admin.request(
    `/api/admin/jobs?createdFrom=${encodeURIComponent(start)}&createdTo=${encodeURIComponent(end)}&pageSize=100`,
  );
  assert.equal(range.status, 200, JSON.stringify(range.data));
  assert.equal(range.data.pagination.total, 25);
  assert.ok(range.data.jobs.every((job) => job.createdAt >= start && job.createdAt < end));

  const exact = await admin.request(
    `/api/admin/jobs?email=${encodeURIComponent(rows[17].email)}`,
  );
  assert.equal(exact.status, 200, JSON.stringify(exact.data));
  assert.equal(exact.data.pagination.total, 1);
  assert.equal(exact.data.jobs[0].id, rows[17].id);

});

test("管理员任务查询拒绝非法分页和筛选参数，并按字面处理 LIKE 字符", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const admin = await loginAdmin(fixture);
  const row = {
    index: 1,
    id: crypto.randomUUID(),
    scope: "key:literal",
    email: "literal%_value@example.test",
    status: "completed",
    createdAt: "2026-03-10T00:00:00.000Z",
    updatedAt: "2026-03-10T00:00:00.000Z",
  };
  await seedJobs(fixture, [row]);

  for (const query of [
    "?pageSize=25",
    "?page=0",
    "?status=not-a-status",
    "?scopeType=other",
    "?scope=*",
    "?createdFrom=not-a-date",
    "?createdFrom=2026-04-01T00%3A00%3A00.000Z&createdTo=2026-03-01T00%3A00%3A00.000Z",
  ]) {
    const response = await admin.request(`/api/admin/jobs${query}`);
    assert.equal(response.status, 400, `${query}: ${JSON.stringify(response.data)}`);
  }

  const literal = await admin.request(
    `/api/admin/jobs?search=${encodeURIComponent("%_")}`,
  );
  assert.equal(literal.status, 200, JSON.stringify(literal.data));
  assert.equal(literal.data.pagination.total, 1);
  assert.equal(literal.data.jobs[0].email, row.email);
});

test("管理员任务批量删除只处理显式 ID，并返回逐项结果", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const admin = await loginAdmin(fixture);
  const rows = fixtureRows(3);
  await seedJobs(fixture, rows);
  const missing = crypto.randomUUID();

  const result = await admin.request("/api/admin/jobs/bulk", {
    action: "delete",
    ids: [rows[0].id, missing],
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.action, "delete");
  assert.equal(result.data.succeeded, 1, JSON.stringify(result.data));
  assert.equal(result.data.failed, 1);
  assert.equal(result.data.results.length, 2);
  assert.equal(result.data.results.find((item) => item.id === rows[0].id)?.ok, true);
  assert.equal(result.data.results.find((item) => item.id === missing)?.ok, false);

  const remaining = await admin.request("/api/admin/jobs?pageSize=100");
  assert.equal(remaining.status, 200, JSON.stringify(remaining.data));
  assert.equal(remaining.data.pagination.total, 2);
  assert.ok(remaining.data.jobs.every((job) => job.id !== rows[0].id));
  assert.ok(remaining.data.jobs.some((job) => job.id === rows[1].id));
  assert.ok(remaining.data.jobs.some((job) => job.id === rows[2].id));

  const tooMany = await admin.request("/api/admin/jobs/bulk", {
    action: "delete",
    ids: Array.from({ length: 501 }, () => crypto.randomUUID()),
  });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.data));

  const nonStringId = await admin.request("/api/admin/jobs/bulk", {
    action: "delete",
    ids: [rows[1].id, 42],
  });
  assert.equal(nonStringId.status, 400, JSON.stringify(nonStringId.data));

  const invalidAction = await admin.request("/api/admin/jobs/bulk", {
    action: "archive",
    ids: [rows[1].id],
  });
  assert.equal(invalidAction.status, 400, JSON.stringify(invalidAction.data));

  const csrfMissing = await admin.request("/api/admin/jobs/bulk", {
    action: "delete",
    ids: [rows[1].id],
  }, { omitCsrf: true });
  assert.equal(csrfMissing.status, 403, JSON.stringify(csrfMissing.data));

  const afterValidation = await admin.request("/api/admin/jobs?pageSize=100");
  assert.equal(afterValidation.status, 200, JSON.stringify(afterValidation.data));
  assert.ok(afterValidation.data.jobs.some((job) => job.id === rows[1].id));
  assert.ok(afterValidation.data.jobs.some((job) => job.id === rows[2].id));
});

test("非管理员不能读取或批量操作管理员任务", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const admin = await loginAdmin(fixture);
  const row = fixtureRows(1)[0];
  await seedJobs(fixture, [row]);

  const guest = fixture.client();
  const guestSession = await guest.guest();
  assert.equal(guestSession.status, 201, JSON.stringify(guestSession.data));

  const read = await guest.request("/api/admin/jobs");
  assert.equal(read.status, 403, JSON.stringify(read.data));

  const write = await guest.request("/api/admin/jobs/bulk", {
    action: "delete",
    ids: [row.id],
  });
  assert.equal(write.status, 403, JSON.stringify(write.data));

  const remaining = await admin.request("/api/admin/jobs?pageSize=100");
  assert.equal(remaining.status, 200, JSON.stringify(remaining.data));
  assert.equal(remaining.data.pagination.total, 1);
  assert.equal(remaining.data.jobs[0].id, row.id);
});

test("普通工作区查询不会读取管理员全局任务", {
  timeout: 60_000,
}, async (t) => {
  const fixture = await createAdminFixture({ databaseDriver: "sqlite" });
  t.after(() => fixture.close());
  const admin = await loginAdmin(fixture);
  const key = await admin.request("/api/admin/keys", {
    name: "隔离测试 Key",
    modules: ["authorization"],
    maxConcurrency: 2,
  });
  assert.equal(key.status, 201, JSON.stringify(key.data));
  const owner = fixture.client();
  assert.equal((await owner.key(key.data.secret)).status, 200);
  await seedJobs(fixture, [{
    index: 1,
    id: crypto.randomUUID(),
    scope: `key:${key.data.id}`,
    email: "scope-owner@example.test",
    status: "completed",
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
  }, {
    index: 2,
    id: crypto.randomUUID(),
    scope: "key:other",
    email: "scope-other@example.test",
    status: "completed",
    createdAt: "2026-04-01T00:00:01.000Z",
    updatedAt: "2026-04-01T00:00:01.000Z",
  }]);
  const own = await owner.request("/api/jobs?pageSize=100");
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.equal(own.data.pagination.total, 1);
  assert.equal(own.data.jobs[0].email, "scope-owner@example.test");
});
