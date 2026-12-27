import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import pg from "pg";

import { createDatabase } from "../src/console/infrastructure/database.mjs";
import { migrateDatabase } from "../src/console/infrastructure/database-migrations.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
const migrationDirectory = fileURLToPath(new URL("../db/migrations/", import.meta.url));

test("PostgreSQL 003 从旧 schema 升级并保持 profile 隔离与幂等", {
  timeout: 60_000,
  skip: connectionString ? false : "SUB_CONVERT_TEST_DATABASE_URL 未设置",
}, async () => {
  const fixture = await createLegacyPostgresFixture();
  try {
    await fixture.pool.query(
      `INSERT INTO app_jobs
        (id, scope, email, status, created_at, updated_at, payload, view, selection)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "legacy-codex",
        "scope-legacy",
        "legacy@example.test",
        "queued",
        "2026-12-24T00:00:00.000Z",
        "2026-12-24T00:00:00.000Z",
        "{\"legacy\":true}",
        "{}",
        "{}",
      ],
    );

    assert.deepEqual(await migrateDatabase(fixture.database), [3]);

    const legacy = (await fixture.database.query(
      `SELECT id, scope, email, payload, view,
              COALESCE(view ->> 'authorizationProfile', 'codex') AS profile
         FROM app_jobs WHERE id = $1`,
      ["legacy-codex"],
    )).rows[0];
    assert.deepEqual(legacy, {
      id: "legacy-codex",
      scope: "scope-legacy",
      email: "legacy@example.test",
      payload: "{\"legacy\":true}",
      view: {},
      profile: "codex",
    });
    assert.equal(
      Number((await fixture.database.query("SELECT MAX(version) AS version FROM schema_migrations")).rows[0].version),
      3,
    );

    await fixture.database.query(
      `INSERT INTO app_jobs
        (id, scope, email, status, created_at, updated_at, payload, view, selection)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "legacy-siwc",
        "scope-legacy",
        "legacy@example.test",
        "queued",
        "2026-12-24T00:00:01.000Z",
        "2026-12-24T00:00:01.000Z",
        "{}",
        { authorizationProfile: "siwc" },
        {},
      ],
    );
    for (const [index, profile] of ["codex", "siwc", "", "CODEX", " codex ", "SIWC", " siwc "].entries()) await assert.rejects(
      fixture.database.query(
        `INSERT INTO app_jobs
          (id, scope, email, status, created_at, updated_at, payload, view, selection)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          `duplicate-profile-${index}`,
          "scope-legacy",
          "legacy@example.test",
          "queued",
          "2026-12-24T00:00:02.000Z",
          "2026-12-24T00:00:02.000Z",
          "{}",
          { authorizationProfile: profile },
          {},
        ],
      ),
      (error) => error?.code === "ERR_DATABASE_UNIQUE" || error?.cause?.code === "23505",
    );

    assert.deepEqual(await migrateDatabase(fixture.database), []);
    assert.equal(
      Number((await fixture.database.query("SELECT MAX(version) AS version FROM schema_migrations")).rows[0].version),
      3,
    );
    assert.deepEqual(
      (await fixture.database.query("SELECT id FROM app_jobs ORDER BY id")).rows.map((row) => row.id),
      ["legacy-codex", "legacy-siwc"],
    );
  } finally {
    await fixture.close();
  }
});

async function createLegacyPostgresFixture() {
  const base = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000 });
  const schema = `fixture_profile_migration_${crypto.randomBytes(8).toString("hex")}`;
  const quotedSchema = `"${schema}"`;
  const pool = new pg.Pool({
    connectionString,
    options: `-c search_path=${quotedSchema}`,
    max: 2,
    connectionTimeoutMillis: 2_000,
  });
  const database = createDatabase({ pool, queryTimeoutMs: 5_000 });
  try {
    await base.query(`CREATE SCHEMA ${quotedSchema}`);
    const initial = await fs.readFile(path.join(migrationDirectory, "001_initial.sql"), "utf8");
    const adminQueries = await fs.readFile(path.join(migrationDirectory, "002_admin_queries.sql"), "utf8");
    await pool.query(initial);
    await pool.query(
      "INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT(version) DO NOTHING",
      [1],
    );
    await pool.query(adminQueries);
    await pool.query("INSERT INTO schema_migrations(version) VALUES ($1)", [2]);
    return {
      database,
      pool,
      async close() {
        await database.close().catch(() => {});
        await base.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`).catch(() => {});
        await base.end().catch(() => {});
      },
    };
  } catch (error) {
    await database.close().catch(() => {});
    await pool.end().catch(() => {});
    await base.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`).catch(() => {});
    await base.end().catch(() => {});
    throw error;
  }
}
