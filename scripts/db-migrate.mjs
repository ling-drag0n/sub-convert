import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";
import { migrateDatabase } from "../src/console/infrastructure/database-migrations.mjs";

const database = createDatabase(readDatabaseConfig());
try {
  const versions = await migrateDatabase(database, {
    onApplied: ({ kind, filename }) => console.log(`[ok] ${kind}: applied ${filename}`),
  });
  if (!versions.length) console.log(`[ok] ${database.kind}: schema is current`);
} finally {
  await database.close();
}
