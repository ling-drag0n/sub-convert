import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { createDatabase } from "../../src/console/infrastructure/database.mjs";
import { migrateDatabase } from "../../src/console/infrastructure/database-migrations.mjs";
import { MODULE_IDS } from "../../shared/access-contract.mjs";
import { createSecretBox } from "../../src/console/infrastructure/secret-box.mjs";

export const FIXTURE_PROXY = "http://fixture-{sid}:fixture-pass@proxy.fixture:8080";

export async function seedAuthorizationProxy(pool, masterKey) {
  const { rows } = await pool.query("SELECT secret FROM app_settings WHERE id = $1", [1]);
  const box = createSecretBox(masterKey);
  const stored = rows[0]?.secret;
  const secret = stored ? box.open(typeof stored === "string" ? JSON.parse(stored) : stored, "app-settings") : {};
  const sealed = box.seal({
    ...secret,
    integrations: {
      ...secret.integrations, proxyEnabled: true, proxyUrl: FIXTURE_PROXY,
    },
  }, "app-settings");
  await pool.query(
    `INSERT INTO app_settings(id, data, secret, version) VALUES (1, $1, $2, 1)
     ON CONFLICT (id) DO UPDATE SET secret = EXCLUDED.secret`,
    [JSON.stringify({}), JSON.stringify(sealed)],
  );
}

const migrationRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "db",
  "migrations",
);
const migrations = await Promise.all(
  (await fs.readdir(migrationRoot))
    .filter((filename) => /^\d+_.+\.sql$/.test(filename))
    .sort()
    .map(async (filename) => ({
      version: Number(filename.match(/^\d+/)[0]),
      sql: await fs.readFile(path.join(migrationRoot, filename), "utf8"),
    })),
);

/**
 * 为每个测试建立独立 PostgreSQL schema，避免测试之间共享任务、会话和 Key。
 *
 * 生产代码仍然只通过 createDatabase 访问数据库；这里的 search_path 仅用于
 * 测试隔离，不能被当成生产配置。
 */
export async function createDatabaseFixture(t, {
  driver,
  connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL,
  filename,
  poolMax = 10,
  busyTimeoutMs = 5_000,
  masterKey = Buffer.alloc(32, 0x2a),
  startDatabase = true,
} = {}) {
  driver = driver
    || process.env.SUB_CONVERT_TEST_DRIVER
    || (connectionString ? "postgres" : "sqlite");
  if (driver === "sqlite") {
    return createSqliteFixture(t, { filename, busyTimeoutMs, masterKey, startDatabase });
  }
  if (driver !== "postgres") throw new Error("database fixture driver must be postgres or sqlite");
  if (!connectionString) throw new Error("请显式配置专用 SUB_CONVERT_TEST_DATABASE_URL");
  const base = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 2_000 });
  const schema = `fixture_${crypto.randomBytes(8).toString("hex")}`;
  const quotedSchema = `"${schema}"`;
  const pool = new pg.Pool({
    connectionString,
    options: `-c search_path=${quotedSchema}`,
    max: poolMax,
    connectionTimeoutMillis: 2_000,
  });
  const database = createDatabase({ pool, queryTimeoutMs: 5_000 });
  const scopedUrl = new URL(connectionString);
  scopedUrl.searchParams.set("options", `-c search_path=${quotedSchema}`);

  await base.query(`CREATE SCHEMA ${quotedSchema}`);
  try {
    for (const migration of migrations) {
      await pool.query(migration.sql);
      await pool.query(
        "INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT(version) DO NOTHING",
        [migration.version],
      );
    }
    if (startDatabase) await database.start({ acquireLock: false, lockScope: schema });
  } catch (error) {
    await database.close().catch(() => {});
    await base.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`).catch(() => {});
    await base.end().catch(() => {});
    throw error;
  }

  const fixture = {
    driver: "postgres",
    filename: null,
    base,
    pool,
    database,
    schema,
    env: {
      DATABASE_DRIVER: "postgres",
      DATABASE_URL: scopedUrl.toString(),
    },
    connectionString: scopedUrl.toString(),
    masterKey,
    async releaseSetup() {},
    async close() {
      await database.close().catch(() => {});
      await base.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`).catch(() => {});
      await base.end().catch(() => {});
    },
  };
  if (t?.after) t.after(() => fixture.close());
  return fixture;
}

async function createSqliteFixture(t, {
  filename,
  busyTimeoutMs,
  masterKey,
  startDatabase,
}) {
  const temporaryDirectory = filename ? null
    : await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-sqlite-fixture-"));
  const databaseFilename = path.resolve(
    filename || path.join(temporaryDirectory, "sub-convert.sqlite"),
  );

  // setupDatabase 负责迁移与 seed。startDatabase=false 时，目标 database
  // 保持未启动，releaseSetup 关闭 setupDatabase 后交给应用独占打开。
  const setupDatabase = createDatabase({
    driver: "sqlite",
    filename: databaseFilename,
    busyTimeoutMs,
  });
  await migrateDatabase(setupDatabase);

  const database = startDatabase ? setupDatabase : createDatabase({
    driver: "sqlite",
    filename: databaseFilename,
    busyTimeoutMs,
  });
  let setupReleased = startDatabase;

  const fixture = {
    driver: "sqlite",
    filename: databaseFilename,
    database,
    pool: startDatabase ? database : setupDatabase,
    env: {
      DATABASE_DRIVER: "sqlite",
      SQLITE_PATH: databaseFilename,
    },
    masterKey,
    async releaseSetup() {
      if (setupReleased) return;
      setupReleased = true;
      await setupDatabase.close();
    },
    async close() {
      await fixture.releaseSetup().catch(() => {});
      await database.close().catch(() => {});
      if (temporaryDirectory) {
        const relative = path.relative(os.tmpdir(), temporaryDirectory);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error(`invalid SQLite fixture directory: ${temporaryDirectory}`);
        }
        await fs.rm(temporaryDirectory, { recursive: true, force: true });
      }
    },
  };
  if (t?.after) t.after(() => fixture.close());
  return fixture;
}

export async function seedPublicAccess(pool, modules = MODULE_IDS) {
  const policies = Object.fromEntries(MODULE_IDS.map((id) => [
    id,
    modules.includes(id) ? "public" : "off",
  ]));
  await pool.query(
    `INSERT INTO app_settings(id, data, secret, version)
       VALUES (1, $1, NULL, 1)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, version = EXCLUDED.version`,
    [JSON.stringify({ policies })],
  );
}

export async function writeMasterKeyFile(directory, masterKey = Buffer.alloc(32, 0x2a)) {
  const filename = path.join(directory, "master.key");
  await fs.writeFile(filename, `${Buffer.from(masterKey).toString("base64url")}\n`, { mode: 0o600 });
  return filename;
}

/**
 * 将 createSessionClient 建立的同源 Cookie 安装到 Playwright Context。
 *
 * 浏览器仍然通过 /api/bootstrap 读取 CSRF，不把 CSRF 或任何秘密写入
 * localStorage；这里只复用测试客户端拿到的 HttpOnly Session Cookie。
 */
export async function installSessionCookie(context, client, baseUrl) {
  const cookie = String(client?.cookie || "");
  const separator = cookie.indexOf("=");
  if (!context || separator <= 0) throw new Error("缺少可安装的 Session Cookie");
  const name = cookie.slice(0, separator);
  const value = cookie.slice(separator + 1);
  await context.addCookies([{ name, value, url: baseUrl, httpOnly: true }]);
}

export function passwordHash(password, {
  cost = 1_024,
  blockSize = 8,
  parallel = 1,
  salt = crypto.randomBytes(16),
} = {}) {
  const digest = crypto.scryptSync(String(password), salt, 64, {
    N: cost, r: blockSize, p: parallel, maxmem: 32 * 1024 * 1024,
  });
  return `scrypt$${cost}$${blockSize}$${parallel}$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

export async function seedAdminAccount(pool, {
  id = "admin",
  username = "admin",
  password = "fixture-admin-password",
} = {}) {
  await pool.query(
    `INSERT INTO app_admin(id, username, password_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, password_hash = EXCLUDED.password_hash`,
    [id, username, passwordHash(password)],
  );
  return { id, username, password };
}
