import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const migrationRoot = fileURLToPath(new URL("../../../db/migrations/", import.meta.url));

export async function migrateDatabase(database, { onApplied = () => {} } = {}) {
  const { schemaVersion } = await database.start({ requireSchema: false });
  const directory = database.kind === "sqlite" ? path.join(migrationRoot, "sqlite") : migrationRoot;
  const files = (await fs.readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  const applied = [];
  for (const filename of files) {
    const version = Number(filename.match(/^\d+/)[0]);
    if (version <= schemaVersion) continue;
    const sql = await fs.readFile(path.join(directory, filename), "utf8");
    await database.transaction(async ({ query, exec }) => {
      await exec(sql);
      await query(
        "INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT(version) DO NOTHING",
        [version],
      );
    });
    applied.push(version);
    await onApplied({ kind: database.kind, version, filename });
  }
  return applied;
}
