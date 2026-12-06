import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import test from "node:test";
import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";
import { createAccessService } from "../src/access/service.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture, writeMasterKeyFile } from "./helpers/database-fixture.mjs";

const root = path.resolve(import.meta.dirname, "..");
const drivers = process.env.SUB_CONVERT_TEST_DRIVER === "sqlite" ? ["sqlite"] : ["postgres", "sqlite"];

for (const driver of drivers) {
  test(`${driver} CLI：迁移幂等、管理员初始化/重置及旧任务导入`, { timeout: 60_000 }, async () => {
    const fixture = await createDatabaseFixture(null, { driver, startDatabase: false });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-cli-"));
    const keyFile = await writeMasterKeyFile(directory, fixture.masterKey);
    const env = { ...process.env, ...fixture.env, SUB_CONVERT_MASTER_KEY_FILE: keyFile };
    delete env.SUB_CONVERT_ADMIN_PASSWORD;
    let database;
    let access;
    try {
      await fixture.releaseSetup();
      assert.equal((await run("db-migrate", [], "", env)).code, 0);
      assert.match((await run("db-migrate", [], "", env)).stdout, /schema is current/);
      const args = ["init", "--username", "fixture-admin", "--password-stdin"];
      assert.equal((await run("admin-account", args, "fixture-admin-password", env)).code, 0);
      assert.notEqual((await run("admin-account", args, "other-fixture-password", env)).code, 0);
      ({ database, access } = await openAccess(env, fixture.masterKey));
      const session = await access.createAdminSession("fixture-admin", "fixture-admin-password");
      await access.close();
      await database.close();
      const reset = await run("admin-account",
        ["reset", "--username", "fixture-admin-new", "--password-stdin"], "fixture-new-password", env);
      assert.equal(reset.code, 0, reset.stderr);
      ({ database, access } = await openAccess(env, fixture.masterKey));
      await assert.rejects(access.authenticate({ headers: {
        cookie: `sub_convert_session=${session.raw}`,
      } }), { status: 401 });
      assert.equal((await access.createAdminSession("fixture-admin-new", "fixture-new-password"))
        .principal.kind, "admin");
      await assert.rejects(access.createAdminSession("fixture-admin", "fixture-admin-password"),
        { status: 401 });
      await access.close();
      await database.close();

      const source = path.join(directory, "source");
      const legacy = path.join(source, "job-fixture");
      const output = path.join(directory, "output");
      await fs.mkdir(legacy, { recursive: true });
      await fs.writeFile(path.join(legacy, "job-meta.json"), JSON.stringify({
        email: "legacy@example.test", status: "completed",
        created_at: "2026-12-01T00:00:00.000Z",
      }));
      await fs.writeFile(path.join(legacy, "sub2api-import-oauth.json"), JSON.stringify({
        type: "sub2api-data",
        accounts: [{ name: "oauth---legacy@example.test", credentials: {
          email: "legacy@example.test", access_token: "fixture-access",
          refresh_token: "fixture-refresh", id_token: "fixture-id",
        } }],
      }));
      const importArgs = ["--source", source, "--target-output-root", output];
      const dryRun = await run("import-legacy", importArgs, "", env);
      assert.equal(dryRun.code, 0, dryRun.stderr);
      assert.match(dryRun.stdout, /dry-run only/);
      const copied = path.join(output, "job-fixture");
      const sentinel = path.join(copied, "existing.txt");
      await fs.mkdir(copied, { recursive: true });
      await fs.writeFile(sentinel, "existing target stays unchanged");
      const collision = await run("import-legacy", [...importArgs, "--apply"], "", env);
      assert.notEqual(collision.code, 0);
      assert.equal(await fs.readFile(sentinel, "utf8"), "existing target stays unchanged");
      await assert.rejects(fs.stat(path.join(copied, "job-meta.json")), { code: "ENOENT" });
      await fs.unlink(sentinel);
      await fs.rmdir(copied);

      ({ database, access } = await openAccess(env, fixture.masterKey));
      await database.transaction(({ exec }) => exec(driver === "sqlite"
        ? `CREATE TRIGGER reject_import BEFORE INSERT ON app_jobs
           BEGIN SELECT RAISE(ABORT, 'fixture import failure'); END;`
        : `CREATE FUNCTION reject_import() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN RAISE EXCEPTION 'fixture import failure'; END; $$;
           CREATE TRIGGER reject_import BEFORE INSERT ON app_jobs
           FOR EACH ROW EXECUTE FUNCTION reject_import();`));
      await access.close();
      await database.close();
      const failed = await run("import-legacy", [...importArgs, "--apply"], "", env);
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /fixture import failure/);
      await assert.rejects(fs.stat(copied), { code: "ENOENT" });
      assert.equal(await fs.stat(path.join(legacy, "job-meta.json")).then(() => true), true);
      ({ database, access } = await openAccess(env, fixture.masterKey));
      assert.equal(Number((await database.query("SELECT COUNT(*) AS total FROM app_jobs")).rows[0].total), 0);
      await database.transaction(({ exec }) => exec(driver === "sqlite"
        ? "DROP TRIGGER reject_import"
        : "DROP TRIGGER reject_import ON app_jobs; DROP FUNCTION reject_import();"));
      await access.close();
      await database.close();
      const imported = await run("import-legacy", [...importArgs, "--apply"], "", env);
      assert.equal(imported.code, 0, imported.stderr);
      assert.match(imported.stdout, /imported=1 skipped=0/);
      const repeated = await run("import-legacy", [...importArgs, "--apply"], "", env);
      assert.equal(repeated.code, 0, repeated.stderr);
      assert.match(repeated.stdout, /imported=0 skipped=1/);
      ({ database, access } = await openAccess(env, fixture.masterKey));
      const result = await database.query("SELECT scope,email FROM app_jobs");
      assert.deepEqual(result.rows, [{ scope: "admin:admin", email: "legacy@example.test" }]);
    } finally {
      await access?.close();
      await database?.close();
      await fixture.close();
      const relative = path.relative(os.tmpdir(), directory);
      assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
}

async function openAccess(env, key) {
  const database = createDatabase(readDatabaseConfig({}, env));
  await database.start();
  const access = createAccessService({
    store: createAccessStore({ database }), secrets: createSecretBox(key), env: {},
  });
  await access.initialize();
  return { database, access };
}

function run(name, args, input, env) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [path.join(root, "scripts", `${name}.mjs`), ...args], {
      cwd: root, env, timeout: 15_000, windowsHide: true, encoding: "utf8",
    }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
    child.stdin.end(input);
  });
}
