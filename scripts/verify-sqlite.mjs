import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const env = { ...process.env, SUB_CONVERT_TEST_DRIVER: "sqlite" };
delete env.SUB_CONVERT_TEST_DATABASE_URL;

await run(["node_modules/vite/bin/vite.js", "build", "web"]);
await run([
  "--test", "--test-timeout=60000",
  "test/database-adapters.mjs", "test/database-backends.mjs",
  "test/access-atomicity.mjs", "test/database-cli.mjs",
  "test/monitor-policy.mjs", "test/admin-fixture-isolation.mjs",
  "test/integration-settings.mjs", "test/personal-settings.mjs", "test/personal-integrations.mjs",
  "test/sqlite-application.mjs", "test/production-console.mjs",
]);
for (const filename of [
  "test/reference-browser.mjs", "test/authorization-settings-browser.mjs",
  "test/authorization-actions-browser.mjs", "test/admin-ui-browser.mjs",
  "test/relogin-layout-browser.mjs",
]) await run([filename]);
console.log("SQLite storage, HTTP, production and browser verification passed");

function run(args) {
  console.log(`\n[sqlite] node ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`SQLite verification failed: ${args.join(" ")} (${signal || code})`));
    });
  });
}
