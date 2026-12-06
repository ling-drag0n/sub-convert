import fs from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { isDatabaseUnavailable, normalizeDatabaseError } from "./database-errors.mjs";

export function createSqliteDatabase({
  filename,
  busyTimeoutMs = 5_000,
  onUnavailable,
} = {}) {
  if (!filename || filename === ":memory:") {
    throw new Error("SQLite requires a persistent filename");
  }
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new Error("SQLite busyTimeoutMs must be a non-negative integer");
  }
  const resolved = path.resolve(filename);
  const pending = new Map();
  let worker = null;
  let nextId = 0;
  let started = false;
  let healthy = false;
  let closed = false;
  let unavailable = null;
  let starting = null;
  let closing = null;
  let queue = Promise.resolve();
  let queuedCount = 0;
  let activeCount = 0;
  let exclusiveLock = false;

  function fail(error) {
    if (unavailable || closed) return;
    unavailable = error;
    healthy = false;
    started = false;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
    Promise.resolve().then(() => onUnavailable?.(error)).catch(() => {});
  }

  function checkError(error) {
    if (isDatabaseUnavailable(error, "sqlite")) fail(error);
    throw normalizeDatabaseError(error, "sqlite");
  }

  function send(operation, input = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      if (!worker || (unavailable && operation !== "close")) { reject(databaseUnavailable()); return; }
      pending.set(id, { resolve, reject });
      try { worker.postMessage({ id, operation, ...input }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }

  function serialized(operation) {
    queuedCount += 1;
    const result = queue.then(async () => {
      activeCount += 1;
      try { return await operation(); }
      finally { activeCount -= 1; queuedCount -= 1; }
    });
    queue = result.catch(() => {});
    return result;
  }

  function assertReady() {
    if (!started || closed || unavailable) throw databaseUnavailable();
  }

  function databaseUnavailable() {
    return Object.assign(new Error("database is unavailable"), {
      code: "ERR_DATABASE_UNAVAILABLE", status: 503,
      cause: unavailable || undefined,
    });
  }

  async function start({ requireSchema = true, expectedSchemaVersion = 1, acquireLock = true } = {}) {
    if (closed) throw new Error("database is closed");
    if (unavailable) throw databaseUnavailable();
    if (started) {
      const result = await query("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations");
      const schemaVersion = Number(result.rows[0].version);
      assertSchema(schemaVersion, expectedSchemaVersion, requireSchema);
      return { schemaVersion };
    }
    if (starting) return starting;
    starting = (async () => {
      await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
      const file = await fs.open(resolved, "a", 0o600);
      await file.close();
      const instance = new Worker(new URL("./sqlite-worker.mjs", import.meta.url));
      worker = instance;
      instance.on("message", ({ id, result, error }) => {
        const item = pending.get(id);
        if (!item) return;
        pending.delete(id);
        if (error) item.reject(Object.assign(new Error(error.message), error));
        else item.resolve(result);
      });
      instance.on("error", (error) => {
        if (worker === instance) { fail(error); worker = null; }
      });
      instance.on("exit", () => {
        if (worker === instance && !closed) {
          fail(Object.assign(new Error("SQLite I/O worker exited"), { code: "ERR_DATABASE_WORKER_LOST" }));
          worker = null;
        }
      });
      try {
        const result = await send("open", { filename: resolved, busyTimeoutMs, acquireLock });
        assertSchema(result.schemaVersion, expectedSchemaVersion, requireSchema);
        if (closed) throw databaseUnavailable();
        exclusiveLock = acquireLock;
        started = true;
        healthy = true;
        return result;
      } catch (error) {
        healthy = false;
        worker = null;
        await instance.terminate();
        throw normalizeDatabaseError(error, "sqlite");
      }
    })();
    try { return await starting; }
    finally { starting = null; }
  }

  async function query(text, values = []) {
    assertReady();
    return serialized(() => send("query", { text, values })).catch(checkError);
  }

  async function transaction(callback) {
    assertReady();
    // 排他的是整个短事务，不只是单条语句，避免异步 callback 期间夹入其他请求。
    return serialized(async () => {
      await send("exec", { text: "BEGIN IMMEDIATE" });
      try {
        const result = await callback({
          query: (text, values = []) => send("query", { text, values }),
          exec: (text) => send("exec", { text }),
        });
        await send("exec", { text: "COMMIT" });
        return result;
      } catch (error) {
        await send("exec", { text: "ROLLBACK" }).catch(fail);
        throw error;
      }
    }).catch(checkError);
  }

  function close() {
    if (closing) return closing;
    closed = true;
    healthy = false;
    closing = (async () => {
      await starting?.catch(() => {});
      await serialized(async () => {
        if (!worker) return;
        const instance = worker;
        try { await send("close"); }
        finally { worker = null; await instance.terminate(); }
      });
      started = false;
    })();
    return closing;
  }

  return Object.freeze({
    kind: "sqlite", start, query, transaction, close,
    get healthy() { return healthy; },
    get started() { return started; },
    metrics: () => ({
      kind: "sqlite", connections: started && !closed ? 1 : 0,
      activeCount, waitingCount: queuedCount - activeCount,
      journalMode: "wal", exclusiveLock,
    }),
  });
}

function assertSchema(schemaVersion, expectedSchemaVersion, requireSchema) {
  if (requireSchema && schemaVersion < expectedSchemaVersion) {
    throw Object.assign(
      new Error(`database schema version ${schemaVersion} is below required ${expectedSchemaVersion}`),
      { code: "ERR_DATABASE_SCHEMA_VERSION", schemaVersion, expectedSchemaVersion },
    );
  }
}
