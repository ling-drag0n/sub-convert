import crypto from "node:crypto";
import { isDatabaseUnavailable, normalizeDatabaseError } from "./database-errors.mjs";

const LOCK_KEY = "sub-convert:single-instance:v1";
const LOCK_ID = BigInt(`0x${crypto.createHash("sha256").update(LOCK_KEY).digest("hex").slice(0, 15)}`);

/**
 * PostgreSQL 连接与单实例生命周期。
 *
 * 连接池是短查询的共享资源；advisory lock 使用独立 client，不能借用
 * 普通查询 client，否则连接回池后锁会被无意释放。
 */
export function createPostgresDatabase({
  connectionString = process.env.DATABASE_URL,
  pool,
  pg,
  max = 10,
  idleTimeoutMillis = 30_000,
  connectionTimeoutMillis = 2_000,
  queryTimeoutMs = 5_000,
  onUnavailable,
} = {}) {
  let activePool = pool;
  let lockClient = null;
  let started = false;
  let closed = false;
  let healthy = false;
  let unavailableError = null;
  let poolErrorHandler = null;
  let lockScope = "sub-convert";
  let activeLockId = LOCK_ID;
  let schemaVersion = 0;

  function notifyUnavailable(error) {
    if (!isDatabaseUnavailable(error, "postgres") || unavailableError) return;
    healthy = false;
    started = false;
    unavailableError ||= error;
    Promise.resolve().then(() => onUnavailable?.(error)).catch(() => {});
  }

  function bindPoolErrors(db) {
    if (!db?.on || poolErrorHandler) return;
    poolErrorHandler = (error) => notifyUnavailable(error);
    db.on("error", poolErrorHandler);
  }

  function bindLockErrors(client) {
    if (!client?.on) return;
    const onError = (error) => {
      if (client !== lockClient) return;
      notifyUnavailable(Object.assign(new Error(
        error?.message || "database advisory lock connection lost",
      ), {
        code: "ERR_DATABASE_LOCK_LOST",
        cause: error,
      }));
    };
    const onEnd = () => {
      if (client !== lockClient || closed) return;
      notifyUnavailable(Object.assign(new Error("database advisory lock connection ended"), {
        code: "ERR_DATABASE_LOCK_LOST",
      }));
    };
    client.on("error", onError);
    client.on("end", onEnd);
  }

  async function ensurePool() {
    if (activePool) {
      bindPoolErrors(activePool);
      return activePool;
    }
    if (!connectionString) {
      throw Object.assign(new Error("DATABASE_URL is required"), { code: "ERR_DATABASE_CONFIG" });
    }
    const loaded = pg || await import("pg");
    const Pool = loaded.Pool || loaded.default?.Pool;
    if (typeof Pool !== "function") throw new Error("pg.Pool is unavailable");
    activePool = new Pool({
      connectionString,
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      statement_timeout: queryTimeoutMs,
    });
    bindPoolErrors(activePool);
    return activePool;
  }

  async function start({
    expectedSchemaVersion = 1,
    requireSchema = true,
    acquireLock = true,
    lock = undefined,
    lockScope: requestedLockScope = undefined,
  } = {}) {
    if (closed) throw new Error("database is closed");
    if (unavailableError) throw databaseUnavailable();
    if (started) {
      const result = await query("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations");
      schemaVersion = Number(result.rows[0]?.version || 0);
      assertSchema(schemaVersion, expectedSchemaVersion, requireSchema);
      return { schemaVersion };
    }
    try {
      const db = await ensurePool();
      const shouldLock = lock === undefined ? acquireLock : Boolean(lock);
      const checker = shouldLock ? (lockClient = await db.connect()) : db;
      if (shouldLock) bindLockErrors(lockClient);
      if (shouldLock) {
        if (requestedLockScope === undefined || requestedLockScope === null
          || String(requestedLockScope).trim() === "") {
          const schemaResult = await checker.query("SELECT current_schema() AS schema");
          const schema = String(schemaResult.rows[0]?.schema || "public").trim() || "public";
          lockScope = `${schema}:sub-convert`;
        } else {
          lockScope = String(requestedLockScope);
        }
        activeLockId = BigInt(`0x${crypto.createHash("sha256").update(lockScope).digest("hex").slice(0, 15)}`);
        const locked = await checker.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [activeLockId.toString()]);
        if (!locked.rows[0]?.locked) {
          throw Object.assign(new Error("another sub-convert instance already holds the database lock"), {
            code: "ERR_DATABASE_INSTANCE_LOCK",
            status: 503,
          });
        }
      }
      const result = await checker.query(
        "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
      ).catch((error) => {
        if (requireSchema || error.code !== "42P01") throw error;
        return { rows: [{ version: 0 }] };
      });
      schemaVersion = Number(result.rows[0]?.version || 0);
      assertSchema(schemaVersion, expectedSchemaVersion, requireSchema);
      started = true;
      healthy = true;
      unavailableError = null;
      return { schemaVersion };
    } catch (error) {
      healthy = false;
      await releaseLock().catch(() => {});
      notifyUnavailable(error);
      throw normalizeDatabaseError(error, "postgres");
    }
  }

  async function query(text, values = []) {
    if (!activePool || closed || !started || unavailableError) {
      throw databaseUnavailable();
    }
    try {
      const result = await activePool.query({ text, values, statement_timeout: queryTimeoutMs });
      if (!unavailableError) healthy = true;
      return result;
    } catch (error) {
      notifyUnavailable(error);
      throw normalizeDatabaseError(error, "postgres");
    }
  }

  async function transaction(callback) {
    if (!activePool || closed || !started || unavailableError) {
      throw databaseUnavailable();
    }
    let client;
    try {
      client = await activePool.connect();
    } catch (error) {
      notifyUnavailable(error);
      throw normalizeDatabaseError(error, "postgres");
    }
    try {
      await client.query("BEGIN");
      const result = await callback({
        query: (text, values = []) => client.query({ text, values, statement_timeout: queryTimeoutMs }),
        exec: (text) => client.query({ text, statement_timeout: queryTimeoutMs }),
      });
      await client.query("COMMIT");
      if (!unavailableError) healthy = true;
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(notifyUnavailable);
      notifyUnavailable(error);
      throw normalizeDatabaseError(error, "postgres");
    } finally {
      client.release();
    }
  }

  async function releaseLock() {
    if (!lockClient) return;
    try {
      await lockClient.query("SELECT pg_advisory_unlock($1::bigint)", [activeLockId.toString()]);
    } finally {
      lockClient.release();
      lockClient = null;
    }
  }

  function databaseUnavailable() {
    return Object.assign(new Error("database is unavailable"), {
      code: "ERR_DATABASE_UNAVAILABLE", status: 503,
      cause: unavailableError || undefined,
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    healthy = false;
    started = false;
    unavailableError = null;
    await releaseLock().catch(() => {});
    if (activePool && typeof activePool.end === "function") await activePool.end();
  }

  return Object.freeze({
    kind: "postgres",
    start,
    query,
    transaction,
    close,
    metrics: () => ({
      kind: "postgres",
      max: activePool?.options?.max ?? max,
      totalCount: activePool?.totalCount ?? 0,
      idleCount: activePool?.idleCount ?? 0,
      waitingCount: activePool?.waitingCount ?? 0,
    }),
    get pool() { return activePool; },
    get healthy() { return healthy; },
    get started() { return started; },
  });
}

export { LOCK_ID };

function assertSchema(schemaVersion, expectedSchemaVersion, requireSchema) {
  if (requireSchema && schemaVersion < expectedSchemaVersion) {
    throw Object.assign(
      new Error(`database schema version ${schemaVersion} is below required ${expectedSchemaVersion}`),
      { code: "ERR_DATABASE_SCHEMA_VERSION", schemaVersion, expectedSchemaVersion },
    );
  }
}
