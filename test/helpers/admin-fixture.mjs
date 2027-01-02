import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { createConsoleApplication } from "../../src/console/application.mjs";
import { createDatabase } from "../../src/console/infrastructure/database.mjs";
import { migrateDatabase } from "../../src/console/infrastructure/database-migrations.mjs";
import { seedAuthorizationProxy } from "./database-fixture.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const scrypt = promisify(crypto.scrypt);
export const FIXTURE_PASSWORD = "fixture-admin-password";

// 个人集成测试只核对本地权限和配置归属，避免启动系统的 TLS 探测进程。
export function createPersonalIntegrationFixture(options = {}) {
  return createAdminFixture({
    databaseDriver: "sqlite",
    authorizationProxy: true,
    fingerprintCatalog: { list: async () => ["chrome146"] },
    ...options,
  });
}

export async function createAdminFixture(overrides = {}) {
  const driver = overrides.databaseDriver
    || overrides.env?.DATABASE_DRIVER
    || process.env.SUB_CONVERT_TEST_DRIVER
    || (process.env.SUB_CONVERT_TEST_DATABASE_URL ? "postgres" : "sqlite");
  if (driver === "sqlite") return createSqliteAdminFixture(overrides);
  if (driver !== "postgres") throw new Error("admin fixture driver must be postgres or sqlite");
  return createPostgresAdminFixture(overrides);
}

async function createPostgresAdminFixture(overrides = {}) {
  const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;
  if (!connectionString) throw new Error("请显式配置 SUB_CONVERT_TEST_DATABASE_URL，测试仅使用隔离 schema");
  const base = new pg.Pool({ connectionString, max: 2 });
  const schema = `admin_${crypto.randomBytes(8).toString("hex")}`;
  await base.query(`CREATE SCHEMA "${schema}"`);
  const url = new URL(connectionString);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  url.searchParams.set("application_name", `fixture_${schema}`);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-admin-"));
  const oauthLockRoot = overrides.env?.SUB_CONVERT_OAUTH_LOCK_ROOT
    || path.join(directory, "oauth-refresh-locks");
  const key = crypto.randomBytes(32);
  let app;
  let pool;
  const options = {
    host: "127.0.0.1", port: 0, production: true, logStartup: false,
    outputRoot: path.join(directory, "jobs"), masterKey: key,
    protocolScript: path.join(root, "test/mock-protocol-login.mjs"),
    ...overrides,
    env: {
      NODE_ENV: "test",
      ...overrides.env,
      SUB_CONVERT_OAUTH_LOCK_ROOT: oauthLockRoot,
    },
  };
  async function open() {
    pool = new pg.Pool({ connectionString: url.toString(), max: 2, connectionTimeoutMillis: 2_000 });
    // 与生产入口使用同一数据库生命周期；额外的观察连接只做测试断言。
    app = await createConsoleApplication({ ...options, databaseUrl: url.toString() });
    const address = await app.start();
    return `http://127.0.0.1:${address.port}`;
  }
  const setupPool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    const migrationRoot = path.join(root, "db/migrations");
    const migrationFiles = (await fs.readdir(migrationRoot))
      .filter((filename) => /^\d+_.+\.sql$/.test(filename))
      .sort();
    for (const filename of migrationFiles) {
      await setupPool.query(await fs.readFile(path.join(migrationRoot, filename), "utf8"));
      // SQL 迁移器负责登记版本；fixture 手动执行 SQL 时同步执行同一登记。
      await setupPool.query(
        "INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT(version) DO NOTHING",
        [Number(filename.match(/^\d+/)[0])],
      );
    }
    const salt = crypto.randomBytes(16);
    const digest = await scrypt(FIXTURE_PASSWORD, salt, 64, { N: 16384, r: 8, p: 1 });
    await setupPool.query("INSERT INTO app_admin(id,username,password_hash) VALUES('admin','admin',$1)",
      [`scrypt$16384$8$1$${salt.toString("base64url")}$${digest.toString("base64url")}`]);
    if (overrides.authorizationProxy) await seedAuthorizationProxy(setupPool, key);
  } finally { await setupPool.end(); }
  const baseUrl = await open();
  return {
    baseUrl,
    driver: "postgres",
    filename: null,
    schema,
    directory,
    key,
    url: url.toString(),
    env: {
      DATABASE_DRIVER: "postgres",
      DATABASE_URL: url.toString(),
      SUB_CONVERT_OAUTH_LOCK_ROOT: oauthLockRoot,
    },
    async releaseSetup() {},
    get app() { return app; }, get pool() { return pool; },
    async restart() {
      await app.close();
      await pool.end();
      this.baseUrl = await open();
      return this.baseUrl;
    },
    async close() {
      try { await app?.close(); }
      finally {
        await pool?.end();
        await base.query(`DROP SCHEMA "${schema}" CASCADE`);
        await base.end();
        const relative = path.relative(os.tmpdir(), directory);
        assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
    client() { return createSessionClient(() => this.baseUrl); },
  };
}

async function createSqliteAdminFixture(overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-admin-sqlite-"));
  const oauthLockRoot = overrides.env?.SUB_CONVERT_OAUTH_LOCK_ROOT
    || path.join(directory, "oauth-refresh-locks");
  const filename = path.resolve(
    overrides.sqlitePath || path.join(directory, "sub-convert.sqlite"),
  );
  const key = overrides.masterKey || crypto.randomBytes(32);
  let app;
  let database;
  let setupDatabase;
  const startDatabase = overrides.startDatabase !== false;
  async function releaseSetup() {
    if (!setupDatabase || setupDatabase === database) return;
    const setup = setupDatabase;
    setupDatabase = null;
    await setup.close();
  }
  const options = {
    host: "127.0.0.1", port: 0, production: true, logStartup: false,
    outputRoot: path.join(directory, "jobs"), masterKey: key,
    protocolScript: path.join(root, "test/mock-protocol-login.mjs"),
    terminateProtocolProcess: (child, signal) => child.kill(signal),
    ...overrides,
    env: {
      NODE_ENV: "test",
      ...(overrides.env || {}),
      SUB_CONVERT_OAUTH_LOCK_ROOT: oauthLockRoot,
    },
    databaseDriver: "sqlite",
    sqlitePath: filename,
  };

  async function open() {
    setupDatabase = createDatabase({ driver: "sqlite", filename });
    await migrateDatabase(setupDatabase);
    database = startDatabase ? setupDatabase : createDatabase({ driver: "sqlite", filename });
    const salt = crypto.randomBytes(16);
    const digest = await scrypt(FIXTURE_PASSWORD, salt, 64, { N: 16384, r: 8, p: 1 });
    const exists = await setupDatabase.query(
      "SELECT id FROM app_admin WHERE id = $1",
      ["admin"],
    );
    if (!exists.rowCount) {
      await setupDatabase.query(
        "INSERT INTO app_admin(id,username,password_hash) VALUES($1,$2,$3)",
        ["admin", "admin",
          `scrypt$16384$8$1$${salt.toString("base64url")}$${digest.toString("base64url")}`],
      );
    }
    if (!exists.rowCount && overrides.authorizationProxy) {
      await seedAuthorizationProxy(setupDatabase, key);
    }
    if (!startDatabase) await releaseSetup();
    app = await createConsoleApplication({ ...options, database });
    const address = await app.start();
    return `http://127.0.0.1:${address.port}`;
  }

  const baseUrl = await open();
  return {
    baseUrl,
    driver: "sqlite",
    filename,
    directory,
    key,
    env: {
      DATABASE_DRIVER: "sqlite",
      SQLITE_PATH: filename,
      SUB_CONVERT_OAUTH_LOCK_ROOT: oauthLockRoot,
    },
    releaseSetup,
    get app() { return app; },
    get database() { return database; },
    get pool() { return startDatabase ? database : setupDatabase; },
    async restart() {
      await app.close();
      this.baseUrl = await open();
      return this.baseUrl;
    },
    async close() {
      try { await app?.close(); }
      finally {
        await this.releaseSetup().catch(() => {});
        await database?.close().catch(() => {});
        const relative = path.relative(os.tmpdir(), directory);
        assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
    client() { return createSessionClient(() => this.baseUrl); },
  };
}

export function createSessionClient(getBase) {
  let cookie = "";
  let csrf = "";
  return {
    get cookie() { return cookie; },
    get csrf() { return csrf; },
    async request(route, body, options = {}) {
      const response = await fetch(`${getBase()}${route}`, {
        method: options.method || (body === undefined ? "GET" : "POST"),
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(csrf && !options.omitCsrf ? { "x-csrf-token": csrf } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...options.headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const nextCookie = response.headers.get("set-cookie");
      if (nextCookie !== null) cookie = nextCookie.split(";")[0];
      const text = await response.text();
      let data;
      try { data = text ? JSON.parse(text) : null; }
      catch { data = text; }
      if (data?.csrf) csrf = data.csrf;
      return { status: response.status, data, headers: response.headers };
    },
    login() { return this.request("/api/admin/session", { username: "admin", password: FIXTURE_PASSWORD }); },
    key(value) { return this.request("/api/auth/key-session", { key: value }); },
    guest() { return this.request("/api/auth/guest-session", {}); },
  };
}
