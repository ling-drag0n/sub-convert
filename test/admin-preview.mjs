import { createAdminFixture, FIXTURE_PASSWORD } from "./helpers/admin-fixture.mjs";

const fixture = await createAdminFixture({ production: false, hmrPort: 0 });
console.log(JSON.stringify({ baseUrl: fixture.baseUrl, username: "admin", password: FIXTURE_PASSWORD }));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => { await fixture.close(); process.exit(0); });
}
