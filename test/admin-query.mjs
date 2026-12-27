import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAdminAuditQuery, normalizeAdminJobQuery } from "../shared/admin-query.mjs";
import { adminDateRange } from "../web/src/admin/admin-date-range.mjs";

test("管理员查询共用明确的分页和过滤合同", () => {
  const defaults = normalizeAdminJobQuery();
  assert.equal(defaults.page, 1);
  assert.equal(defaults.pageSize, 20);
  assert.equal(defaults.status, "");
  assert.equal(Object.hasOwn(defaults, "sortBy"), false);
  const query = normalizeAdminJobQuery({
    page: "12", pageSize: "100", search: " User_% ",
    email: "TEST@EXAMPLE.TEST", status: "active", scopeType: "key", scope: "key:target",
    createdFrom: "2026-12-01T08:00:00+08:00", createdTo: "2026-12-02T08:00:00+08:00",
  });
  assert.equal(query.page, 12);
  assert.equal(query.pageSize, 100);
  assert.equal(query.search, "user_%");
  assert.equal(query.email, "test@example.test");
  assert.equal(query.createdFrom, "2026-12-01T00:00:00.000Z");
  assert.equal(query.createdTo, "2026-12-02T00:00:00.000Z");
  const sorted = normalizeAdminJobQuery({ sortBy: "source", sortDir: "desc" });
  assert.equal(sorted.sortBy, "source");
  assert.equal(sorted.sortDir, "desc");
});

test("管理员查询拒绝非法分页、筛选和倒置时间", () => {
  for (const input of [
    { page: 0 }, { page: -1 }, { page: "2junk" }, { page: 1.5 },
    { page: Number.MAX_SAFE_INTEGER + 1 }, { pageSize: 500 }, { pageSize: "20junk" },
    { status: "unknown" }, { scope: "*" }, { scopeType: "all" },
    { email: "not-an-email" }, { search: "x".repeat(255) },
    { createdFrom: "not-a-date" },
    { createdFrom: "2026-12-03", createdTo: "2026-12-01" },
    { createdFrom: "2026-12-01", createdTo: "2026-12-01" },
    { sortBy: "email" }, { sortDir: "asc" },
    { sortBy: "unknown", sortDir: "asc" }, { sortBy: "email", sortDir: "up" },
    { sortBy: ["email"], sortDir: "asc" }, { sortBy: "email", sortDir: ["asc"] },
  ]) {
    assert.throws(() => normalizeAdminJobQuery(input), (error) => error.status === 400,
      JSON.stringify(input));
  }
  assert.throws(() => normalizeAdminAuditQuery({ action: "x".repeat(101) }),
    (error) => error.status === 400);
  assert.throws(() => normalizeAdminAuditQuery({ from: "bad-date" }),
    (error) => error.status === 400);
  assert.throws(() => normalizeAdminAuditQuery({ from: "2026-12-02", to: "2026-12-01" }),
    (error) => error.status === 400);
});

test("日期控件按本地日历包含结束当天，API 使用右开区间", () => {
  const range = adminDateRange("2026-12-01", "2026-12-01");
  assert.equal(range.from, new Date("2026-12-01T00:00:00").toISOString());
  assert.equal(range.to, new Date("2026-12-02T00:00:00").toISOString());
  assert.deepEqual(adminDateRange("", ""), { from: "", to: "" });
  const audit = normalizeAdminAuditQuery({ pageSize: "50", action: "settings.update", ...range });
  assert.equal(audit.pageSize, 50);
  assert.equal(audit.action, "settings.update");
  assert.equal(audit.from, range.from);
  assert.equal(audit.to, range.to);
});
