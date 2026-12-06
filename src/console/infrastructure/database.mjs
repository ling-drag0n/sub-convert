import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPostgresDatabase } from "./postgres-database.mjs";
import { createSqliteDatabase } from "./sqlite-database.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));

export function readDatabaseConfig(options = {}, env = process.env) {
  const driver = String(options.databaseDriver ?? env.DATABASE_DRIVER ?? "postgres").trim();
  if (!["postgres", "sqlite"].includes(driver)) {
    throw new Error("DATABASE_DRIVER must be postgres or sqlite");
  }
  return driver === "sqlite" ? {
    driver,
    filename: path.resolve(root, options.sqlitePath ?? env.SQLITE_PATH ?? "data/sub-convert.sqlite"),
  } : {
    driver,
    connectionString: options.databaseUrl ?? env.DATABASE_URL,
  };
}

export function createDatabase({ driver = "postgres", ...options } = {}) {
  if (driver === "postgres") return createPostgresDatabase(options);
  if (driver === "sqlite") return createSqliteDatabase(options);
  throw new Error(`Unknown database driver: ${driver}`);
}

export { LOCK_ID } from "./postgres-database.mjs";
