import { parentPort } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

let database;

// 所有同步 SQLite 调用都在专用 I/O 线程，锁等待和长查询不阻塞 HTTP 事件循环。
parentPort.on("message", ({ id, operation, ...input }) => {
  try {
    let result;
    if (operation === "open") result = open(input);
    else if (operation === "query") result = query(input.text, input.values);
    else if (operation === "exec") database.exec(input.text);
    else if (operation === "close") { database?.close(); database = null; }
    else throw new Error(`Unknown SQLite operation: ${operation}`);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: {
      message: error.message, code: error.code, errcode: error.errcode,
      errstr: error.errstr, status: error.status,
    } });
  }
});

function open({ filename, busyTimeoutMs, acquireLock }) {
  database = new DatabaseSync(filename);
  database.exec(`PRAGMA busy_timeout=${acquireLock ? 0 : busyTimeoutMs}`);
  if (acquireLock) database.exec("PRAGMA locking_mode=EXCLUSIVE");
  try {
    database.exec("PRAGMA journal_mode=WAL");
    if (acquireLock) database.exec("BEGIN IMMEDIATE; COMMIT;");
  } catch (error) {
    if (acquireLock && [5, 6].includes(error.errcode & 255)) {
      error.code = "ERR_DATABASE_INSTANCE_LOCK";
      error.status = 503;
      error.message = "another sub-convert instance already holds the SQLite database lock";
    }
    throw error;
  }
  database.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;`);
  const exists = query("SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'", []).rowCount;
  return { schemaVersion: exists
    ? Number(query("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations", []).rows[0].version)
    : 0 };
}

function query(text, values) {
  const statement = database.prepare(text);
  // $1 是 SQLite 自身支持的命名参数；这里只适配绑定 API，不修改或翻译 SQL。
  const parameters = Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]));
  if (statement.columns().length) {
    const rows = statement.all(parameters).map((row) => ({ ...row }));
    return { rows, rowCount: rows.length };
  }
  const result = statement.run(parameters);
  return { rows: [], rowCount: Number(result.changes) };
}
