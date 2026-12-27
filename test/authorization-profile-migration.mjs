import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../src/console/infrastructure/database.mjs";
import { migrateDatabase } from "../src/console/infrastructure/database-migrations.mjs";
import { createConsoleApplication } from "../src/console/application.mjs";

const migrationDirectory = fileURLToPath(new URL("../db/migrations/sqlite/", import.meta.url));

test("SQLite 003 从旧 schema 升级时保留任务并默认 Codex", { timeout: 30_000 }, async (t) => {
  const fixture = await createLegacyFixture();
  t.after(() => fixture.close());

  await fixture.db.query(
    `INSERT INTO app_jobs
      (id, scope, email, status, created_at, updated_at, payload, view, selection)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    ["legacy-codex", "scope-legacy", "legacy@example.test", "queued",
      "2026-12-24T00:00:00.000Z", "2026-12-24T00:00:00.000Z", "{}", "{}", "{}"],
  );

  assert.deepEqual(await migrateDatabase(fixture.db), [3]);
  const row = (await fixture.db.query(
    "SELECT id, scope, email, payload, view FROM app_jobs WHERE id=$1",
    ["legacy-codex"],
  )).rows[0];
  assert.deepEqual(row, {
    id: "legacy-codex",
    scope: "scope-legacy",
    email: "legacy@example.test",
    payload: "{}",
    view: "{}",
  });
  assert.equal((await fixture.db.query("SELECT MAX(version) AS version FROM schema_migrations")).rows[0].version, 3);

  const indexes = (await fixture.db.query("PRAGMA index_list('app_jobs')")).rows.map((item) => item.name);
  for (const index of [
    "app_jobs_scope_email_profile_key", "app_jobs_scope_updated_idx", "app_jobs_scope_status_idx",
    "app_jobs_email_idx", "app_jobs_updated_idx", "app_jobs_status_updated_idx",
  ]) assert.ok(indexes.includes(index), `迁移后缺少索引 ${index}`);
});

test("SQLite profile 唯一约束允许同账号跨 profile、拒绝同 profile", { timeout: 30_000 }, async (t) => {
  const fixture = await createLegacyFixture();
  t.after(() => fixture.close());
  await applyMigration(fixture.db, 3);
  const base = ["scope-shared", "same@example.test", "queued", "2026-12-24T00:00:00.000Z", "2026-12-24T00:00:00.000Z", "{}", "{}", "{}"];
  const insert = (id, view = "{}") => fixture.db.query(
    `INSERT INTO app_jobs
      (id,scope,email,status,created_at,updated_at,payload,view,selection)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, ...base.slice(0, 6), view, base[7]],
  );

  await insert("codex");
  await insert("siwc", JSON.stringify({ authorizationProfile: "siwc" }));
  await assert.rejects(insert("duplicate-codex"), { code: "ERR_DATABASE_UNIQUE" });
  await assert.rejects(insert("duplicate-siwc", JSON.stringify({ authorizationProfile: "siwc" })), {
    code: "ERR_DATABASE_UNIQUE",
  });
  for (const [index, profile] of ["", "CODEX", " codex ", "SIWC", " siwc "].entries()) {
    await assert.rejects(insert(`duplicate-alias-${index}`, JSON.stringify({ authorizationProfile: profile })), {
      code: "ERR_DATABASE_UNIQUE",
    });
  }
  assert.deepEqual(
    (await fixture.db.query("SELECT id FROM app_jobs ORDER BY id")).rows.map((row) => row.id),
    ["codex", "siwc"],
  );
});

test("SQLite 003 升级后重启与 migrateDatabase 均保持幂等", { timeout: 30_000 }, async (t) => {
  const fixture = await createLegacyFixture();
  await applyMigration(fixture.db, 3);
  await fixture.db.query(
    `INSERT INTO app_jobs
      (id,scope,email,status,created_at,updated_at,payload,view,selection)
     VALUES ('restart','scope-restart','restart@example.test','queued','t','t','{}','{}','{}')`,
  );
  await fixture.db.close();
  const reopened = createDatabase({ driver: "sqlite", filename: fixture.filename });
  t.after(async () => {
    await reopened.close().catch(() => {});
    await fixture.cleanup();
  });
  const applied = await migrateDatabase(reopened);
  assert.deepEqual(applied, []);
  assert.equal((await reopened.query("SELECT COUNT(*) AS count FROM app_jobs")).rows[0].count, 1);
  assert.equal((await reopened.query("SELECT MAX(version) AS version FROM schema_migrations")).rows[0].version, 3);
});

test("应用启动拒绝未迁移到 003 的旧库且不静默迁移", { timeout: 30_000 }, async (t) => {
  const fixture = await createLegacyFixture();
  const outputRoot = path.join(path.dirname(fixture.filename), "jobs");
  const webRoot = path.join(path.dirname(fixture.filename), "web");
  await fs.mkdir(path.join(webRoot, "dist"), { recursive: true });
  await fs.writeFile(path.join(webRoot, "index.html"), "<html></html>");
  const app = await createConsoleApplication({
    database: fixture.db,
    masterKey: Buffer.alloc(32, 0x2a),
    host: "127.0.0.1",
    port: 0,
    production: true,
    webRoot,
    outputRoot,
    logStartup: false,
    spawnImpl() { throw new Error("SIWC schema gate must run before child process startup"); },
  });
  t.after(() => app.close().catch(() => {}));

  await assert.rejects(app.start(), {
    code: "ERR_DATABASE_SCHEMA_VERSION",
    schemaVersion: 2,
    expectedSchemaVersion: 3,
  });
  assert.equal(app.server, null);
  assert.equal(app.handle, null);
  assert.equal(app.getState().lifecycle, "closed");
  await assert.rejects(fs.access(outputRoot), { code: "ENOENT" });

  // application.start() 失败时会关闭数据库；用第二个只读连接确认旧库仍为 2，
  // 说明启动门禁没有偷偷执行 migration。
  const observer = createDatabase({ driver: "sqlite", filename: fixture.filename });
  try {
    await observer.start({ acquireLock: false, expectedSchemaVersion: 1 });
    assert.equal((await observer.query("SELECT MAX(version) AS version FROM schema_migrations")).rows[0].version, 2);
    assert.equal((await observer.query("SELECT COUNT(*) AS count FROM sqlite_master WHERE name='app_jobs_scope_email_profile_key'")).rows[0].count, 0);
  } finally {
    await observer.close();
  }
});

async function createLegacyFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-profile-migration-"));
  const filename = path.join(directory, "legacy.sqlite");
  const db = createDatabase({ driver: "sqlite", filename });
  await db.start({ requireSchema: false, acquireLock: false });
  for (const version of [1, 2]) {
    const sql = await fs.readFile(path.join(migrationDirectory, `${String(version).padStart(3, "0")}_${version === 1 ? "initial" : "admin_queries"}.sql`), "utf8");
    await db.transaction(async ({ exec, query }) => {
      await exec(sql);
      await query("INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT(version) DO NOTHING", [version]);
    });
  }
  async function cleanup() {
    const relative = path.relative(os.tmpdir(), directory);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
  return {
    db,
    filename,
    async close() { await db.close().catch(() => {}); await cleanup(); },
    cleanup,
  };
}

async function applyMigration(db, version) {
  const filename = `${String(version).padStart(3, "0")}_authorization_profiles.sql`;
  const sql = await fs.readFile(path.join(migrationDirectory, filename), "utf8");
  await db.transaction(async ({ exec, query }) => {
    await exec(sql);
    await query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
  });
}
