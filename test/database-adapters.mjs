import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";

test("数据库类型显式选择，配置错误不回退其他存储", () => {
  assert.equal(readDatabaseConfig({}, {}).driver, "postgres");
  assert.deepEqual(readDatabaseConfig({}, { DATABASE_URL: "postgres://fixture" }), {
    driver: "postgres", connectionString: "postgres://fixture",
  });
  const sqlite = readDatabaseConfig({}, { DATABASE_DRIVER: "sqlite", SQLITE_PATH: "data/test.sqlite" });
  assert.equal(sqlite.driver, "sqlite");
  assert.match(sqlite.filename.replaceAll("\\", "/"), /\/data\/test\.sqlite$/);
  assert.throws(() => readDatabaseConfig({}, { DATABASE_DRIVER: "invalid" }), /DATABASE_DRIVER/);
  assert.throws(() => createDatabase({ driver: "invalid" }), /Unknown database driver/);
});

test("PostgreSQL 业务语句失败不污染健康；连接失败才触发失效", async () => {
  let nextFailure;
  let unavailable = 0;
  const run = async () => {
    if (nextFailure) {
      const error = nextFailure;
      nextFailure = null;
      throw error;
    }
    return { rows: [{ version: 1 }], rowCount: 1 };
  };
  const database = createDatabase({
    pool: {
      query: run,
      connect: async () => ({ query: run, release() {} }),
      end: async () => {},
    },
    onUnavailable: () => { unavailable += 1; },
  });
  try {
    await database.start({ acquireLock: false });
    for (const transaction of [false, true]) {
      await assert.rejects(async () => {
        const operation = async (query) => {
          nextFailure = Object.assign(new Error("fixture duplicate"), { code: "23505" });
          return query("INSERT fixture");
        };
        if (transaction) await database.transaction(({ query }) => operation(query));
        else await operation(database.query);
      }, { code: "ERR_DATABASE_UNIQUE", driverCode: "23505", status: 409 });
      assert.equal(database.healthy, true);
      assert.equal(database.started, true);
      assert.equal(unavailable, 0);
    }
    nextFailure = Object.assign(new Error("fixture connection lost"), { code: "ECONNRESET" });
    await assert.rejects(database.query("SELECT 1"), {
      code: "ERR_DATABASE_UNAVAILABLE", driverCode: "ECONNRESET",
    });
    await Promise.resolve();
    assert.equal(database.healthy, false);
    assert.equal(database.started, false);
    assert.equal(unavailable, 1);
    await assert.rejects(database.query("SELECT 1"), { code: "ERR_DATABASE_UNAVAILABLE", status: 503 });
  } finally {
    await database.close();
  }
});

for (const phase of ["start", "transaction"]) {
  test(`PostgreSQL ${phase} 获取连接失败也返回统一不可用错误`, async () => {
    const database = createDatabase({ pool: {
      query: async () => ({ rows: [{ version: 1 }], rowCount: 1 }),
      connect: async () => { throw Object.assign(new Error("fixture connection lost"), { code: "ECONNRESET" }); },
      end: async () => {},
    } });
    try {
      if (phase === "transaction") await database.start({ acquireLock: false });
      await assert.rejects(phase === "start" ? database.start() : database.transaction(async () => {}), {
        code: "ERR_DATABASE_UNAVAILABLE", driverCode: "ECONNRESET", status: 503,
      });
      assert.equal(database.healthy, false);
      await assert.rejects(database.start(), { code: "ERR_DATABASE_UNAVAILABLE" });
    } finally { await database.close(); }
  });
}
