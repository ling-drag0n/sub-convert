import assert from "node:assert/strict";
import test from "node:test";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

const drivers = process.env.SUB_CONVERT_TEST_DRIVER === "sqlite"
  ? ["sqlite"]
  : process.env.SUB_CONVERT_TEST_DRIVER === "postgres"
    ? ["postgres"]
    : process.env.SUB_CONVERT_TEST_DATABASE_URL
      ? ["sqlite", "postgres"]
      : ["sqlite"];

for (const driver of drivers) {
  test(`${driver} 管理任务筛选与分页`, { timeout: 60_000 }, async (t) => {
    const fixture = await createDatabaseFixture(t, { driver });
    const records = createJobRecordStore({ database: fixture.database });
    const at = (day) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    const rows = [
      ["admin", "admin:operator", "admin@example.test", "completed", 1],
      ["admin-z", "admin:another", "admin-z@example.test", "completed", 1],
      ["key-a", "key:key-a", "alice@example.test", "failed", 2],
      ["key-b", "key:key-b", "bob_100%test@example.test", "queued", 3],
      ["key-c", "key:key-c", "carol@example.test", "working", 4],
      ["guest", "guest:guest", "guest@example.test", "canceled", 5],
    ];
    await fixture.database.transaction(async ({ query }) => {
      for (const [id, name] of [["key-a", "A key"], ["key-b", "B key"], ["key-c", "C key"]]) {
        await query(
          `INSERT INTO access_keys(id,name,token_hash,prefix) VALUES ($1,$2,$3,$4)`,
          [id, name, `hash-${id}`, `prefix-${id}`],
        );
      }
      for (const [id, scope, email, status, day] of rows) {
        const view = {
          email, scope, prompt: `prompt-${id}`,
          ...(id === "key-a" ? { lastError: "a-error" } : {}),
        };
        await query(
          `INSERT INTO app_jobs
             (id,scope,email,status,created_at,updated_at,payload,view,selection)
           VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
          [id, scope, email, status, at(day), "{}", JSON.stringify(view), "{}"],
        );
      }
    });

    const all = await records.query("*", 1, null, { pageSize: 50 });
    assert.equal(all.pagination.total, 6);
    assert.equal(all.pagination.pageSize, 50);
    assert.equal(all.rows.length, 6);
    assert.deepEqual(all.rows.slice(-2).map((row) => row.id), ["admin-z", "admin"]);
    assert.equal((await records.query("*", 1, null, { pageSize: 100 })).pagination.pageSize, 100);
    assert.equal((await records.query("*", 999, null, { pageSize: 20 })).pagination.page, 1);

    assert.equal((await records.query("*", 1, null, { status: "active" })).pagination.total, 1);
    assert.equal((await records.query("*", 1, null, { status: "queued" })).pagination.total, 1);
    assert.equal((await records.query("*", 1, null, { scopeType: "key" })).pagination.total, 3);
    const adminScope = await records.query("*", 1, null, { scopeType: "admin" });
    assert.equal(adminScope.pagination.total, 2);
    assert.ok(adminScope.rows.every((row) => row.scope.startsWith("admin:")));
    assert.equal((await records.query("*", 1, null, { scope: "key:key-a" })).pagination.total, 1);
    assert.equal((await records.query("*", 1, null, {
      createdFrom: at(2), createdTo: at(4),
    })).pagination.total, 2);
    assert.equal((await records.query("*", 1, null, { search: "alice@" })).pagination.total, 1);
    assert.equal((await records.query("*", 1, null, { search: "100%" })).pagination.total, 1);
    assert.equal((await records.query("*", 1, null, { search: "_100" })).pagination.total, 1);
    const emailAsc = await records.query("*", 1, null, { sortBy: "email", sortDir: "asc", pageSize: 50 });
    assert.deepEqual(emailAsc.rows.map((row) => row.id), ["admin-z", "admin", "key-a", "key-b", "key-c", "guest"]);
    const emailDesc = await records.query("*", 1, null, { sortBy: "email", sortDir: "desc", pageSize: 50 });
    assert.deepEqual(emailDesc.rows.map((row) => row.id), [...emailAsc.rows].reverse().map((row) => row.id));
    const sourceAsc = await records.query("*", 1, null, {
      scopeType: "key", sortBy: "source", sortDir: "asc", pageSize: 20,
    });
    assert.deepEqual(sourceAsc.rows.map((row) => row.id), ["key-a", "key-b", "key-c"]);
    const adminProgress = await records.query("*", 1, null, {
      sortBy: "prompt", sortDir: "asc", adminSort: true, pageSize: 50,
    });
    assert.equal(adminProgress.rows[0].id, "key-a");
    const composite = await records.query("*", 1, null, {
      scopeType: "key", status: "active", search: "carol",
    });
    assert.equal(composite.pagination.total, 1);
    assert.equal(composite.rows[0].scope, "key:key-c");
    assert.equal((await records.query("key:key-a", 1, null, { scope: "key:key-b" })).pagination.total, 0);
    assert.equal((await records.query("key:key-a", 1, null, { scope: "key:key-a" })).pagination.total, 1);

    if (driver === "sqlite") {
      const indexes = await fixture.database.query(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'app_jobs_%_idx'",
      );
      const names = new Set(indexes.rows.map((row) => row.name));
      assert.ok(names.has("app_jobs_updated_idx"));
      assert.ok(names.has("app_jobs_status_updated_idx"));
    }
  });
}
