import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { createDatabase } from "../src/console/infrastructure/database.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
const databaseSkip = connectionString
  ? false
  : "SUB_CONVERT_TEST_DATABASE_URL is not set";
const migration = await fs.readFile(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations", "001_initial.sql"),
  "utf8",
);

test("advisory lock connection termination fails closed and notifies", {
  timeout: 30_000,
  skip: databaseSkip,
}, async (t) => {
  const schema = `lock_loss_${crypto.randomBytes(8).toString("hex")}`;
  const applicationName = `sub-convert-lock-loss-${crypto.randomBytes(6).toString("hex")}`;
  const base = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 2_000 });
  const scoped = new URL(connectionString);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  scoped.searchParams.set("application_name", applicationName);
  const pool = new pg.Pool({
    connectionString: scoped.toString(),
    max: 4,
    connectionTimeoutMillis: 2_000,
  });
  const admin = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000 });
  let notifications = 0;
  const database = createDatabase({
    pool,
    onUnavailable: () => { notifications += 1; },
  });
  try {
    await base.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(migration);
    await database.start({ lockScope: `${schema}:lock-loss` });

    const lockOwner = await admin.query(
      `SELECT pid
         FROM pg_stat_activity
        WHERE application_name = $1
          AND pid <> pg_backend_pid()
        LIMIT 1`,
      [applicationName],
    );
    assert.equal(lockOwner.rowCount, 1, "advisory lock owner was not found");
    await admin.query("SELECT pg_terminate_backend($1)", [lockOwner.rows[0].pid]);

    await waitFor(() => notifications > 0);
    assert.equal(database.healthy, false);
    assert.equal(database.started, false);
    const unavailable = await database.query("SELECT 1").then(
      () => null,
      (error) => error,
    );
    assert.ok(unavailable);
    assert.equal(unavailable.status, 503);
    assert.ok(
      unavailable.code === "ERR_DATABASE_LOCK_LOST"
      || unavailable.code === "ERR_DATABASE_UNAVAILABLE",
    );
  } catch (error) {
    if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"].includes(error?.code)) {
      t.skip(`PostgreSQL fixture unavailable: ${error.message}`);
      return;
    }
    throw error;
  } finally {
    await database.close().catch(() => {});
    await base.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
    await base.end().catch(() => {});
  }
});

async function waitFor(predicate) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for database unavailable notification");
}
