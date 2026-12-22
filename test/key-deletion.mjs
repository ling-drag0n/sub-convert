import assert from "node:assert/strict";
import test from "node:test";
import { createAdminFixture } from "./helpers/admin-fixture.mjs";

for (const driver of ["sqlite", ...(process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["postgres"] : [])]) {
  test(`${driver} Key DELETE：管理员/CSRF、会话失效、审计和其他工作区隔离`, {
    timeout: 60_000,
  }, async (t) => {
    const fixture = await createAdminFixture({ databaseDriver: driver });
    t.after(() => fixture.close());
    const admin = fixture.client();
    assert.equal((await admin.login()).status, 200);
    const created = await admin.request("/api/admin/keys", {
      name: "delete-target", modules: ["authorization"], maxConcurrency: 4,
    });
    assert.equal(created.status, 201);
    const target = created.data;
    const other = (await admin.request("/api/admin/keys", {
      name: "delete-survivor", modules: ["authorization"], maxConcurrency: 1,
    })).data;
    const keyClient = fixture.client();
    const anotherSession = fixture.client();
    const survivor = fixture.client();
    assert.equal((await keyClient.key(target.secret)).status, 200);
    assert.equal((await anotherSession.key(target.secret)).status, 200);
    assert.equal((await survivor.key(other.secret)).status, 200);

    const endpoint = `/api/admin/keys/${target.id}`;
    assert.equal((await fixture.client().request(endpoint, undefined, { method: "DELETE" })).status, 403);
    assert.equal((await keyClient.request(endpoint, undefined, { method: "DELETE" })).status, 403);
    assert.equal((await admin.request(endpoint, undefined, { method: "DELETE", omitCsrf: true })).status, 403);
    assert.equal((await keyClient.request("/api/bootstrap")).status, 200);

    const response = await admin.request(endpoint, undefined, { method: "DELETE" });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal((await keyClient.request("/api/bootstrap")).status, 401);
    assert.equal((await anotherSession.request("/api/bootstrap")).status, 401);
    assert.equal((await survivor.request("/api/bootstrap")).status, 200);
    assert.equal((await fixture.client().key(target.secret)).status, 401);

    const sessions = await fixture.pool.query(
      "SELECT token_hash FROM app_sessions WHERE kind = $1 AND subject_id = $2",
      ["key", target.id],
    );
    assert.equal(sessions.rows.length, 0);
    const listed = await admin.request("/api/admin/keys");
    assert.deepEqual(listed.data.keys.map((key) => key.id), [other.id]);
    const audit = await admin.request("/api/admin/audit");
    assert.ok(audit.data.entries.some((entry) => entry.action === "key.delete" && entry.detail.id === target.id));
    assert.equal((await admin.request(endpoint, undefined, { method: "DELETE" })).status, 404);
  });
}
