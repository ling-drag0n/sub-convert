import assert from "node:assert/strict";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";
import { listParameters } from "../src/console/infrastructure/database-values.mjs";

for (const driver of process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"]) {
  test(`${driver} 管理审计真实分页、组合筛选、边界及权限`, { timeout: 60_000 }, async (t) => {
    const fixture = await createAdminFixture({ databaseDriver: driver });
    t.after(() => fixture.close());
    const admin = fixture.client();
    assert.equal((await admin.login()).status, 200);
    const expected = Array.from({ length: 155 }, (_, index) => ({
      at: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
      action: index % 2 ? "settings.update" : "key.create",
      detail: { fixture: index },
    }));
    const values = [], rows = [];
    for (const entry of expected) {
      rows.push(`(${listParameters([entry.at, entry.action, JSON.stringify(entry.detail)], values)})`);
    }
    await fixture.pool.query(`INSERT INTO app_audit(at,action,detail) VALUES ${rows.join(",")}`, values);
    const first = await admin.request("/api/admin/audit?page=1&pageSize=20");
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.entries.length, 20);
    assert.equal(first.data.pagination.total, 155);
    assert.equal(first.data.pagination.totalPages, 8);
    assert.equal(first.data.entries[0].detail.fixture, 154);
    const last = await admin.request("/api/admin/audit?page=999&pageSize=50");
    assert.equal(last.status, 200);
    assert.equal(last.data.pagination.page, 4);
    assert.equal(last.data.entries.length, 5);
    assert.equal(last.data.entries.at(-1).detail.fixture, 0);
    const hundred = await admin.request("/api/admin/audit?pageSize=100");
    assert.equal(hundred.data.entries.length, 100);
    const params = new URLSearchParams({
      action: "settings.update", from: expected[20].at, to: expected[40].at,
    });
    const filtered = await admin.request(`/api/admin/audit?${params}`);
    assert.equal(filtered.status, 200);
    assert.equal(filtered.data.pagination.total, 10);
    assert.ok(filtered.data.entries.every((entry) => entry.action === "settings.update"
      && entry.at >= expected[20].at && entry.at < expected[40].at));
    const empty = await admin.request("/api/admin/audit?action=not-found");
    assert.equal(empty.status, 200);
    assert.equal(empty.data.pagination.total, 0);
    assert.deepEqual(empty.data.entries, []);
    for (const query of [
      "page=0", "page=2abc", "pageSize=1000", "from=invalid",
      "from=2026-12-09&to=2026-12-01", `action=${"x".repeat(101)}`,
    ]) {
      assert.equal((await admin.request(`/api/admin/audit?${query}`)).status, 400, query);
    }
    const guest = fixture.client();
    assert.equal((await guest.guest()).status, 201);
    assert.equal((await guest.request("/api/admin/audit")).status, 403);
    const key = await admin.request("/api/admin/keys", {
      name: "审计隔离", modules: ["authorization"], maxConcurrency: 1,
    });
    assert.equal(key.status, 201);
    const owner = fixture.client();
    assert.equal((await owner.key(key.data.secret)).status, 200);
    assert.equal((await owner.request("/api/admin/audit")).status, 403);
  });
}
