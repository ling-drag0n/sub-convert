import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { createAccessService } from "../src/access/service.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

const connectionString = process.env.SUB_CONVERT_TEST_DATABASE_URL;

function response() {
  const headers = new Map();
  return {
    headers,
    statusCode: 0,
    body: "",
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    writeHead(status) { this.statusCode = status; },
    end(value = "") { this.body = String(value); },
  };
}

function request(method, pathname, body = undefined, headers = {}) {
  return {
    method,
    url: pathname,
    headers: { host: "localhost:4400", ...headers },
    ...(body === undefined ? {} : { body }),
  };
}

function cookieValue(res) {
  return String(res.headers.get("set-cookie") || "").split(";")[0].split("=")[1];
}

async function withAccessFixture(run) {
  const fixture = await createDatabaseFixture();
  const access = createAccessService({
    store: createAccessStore({ database: fixture.database }),
    secrets: createSecretBox(crypto.randomBytes(32)),
    env: { NODE_ENV: "test" },
  });
  try {
    await access.initialize();
    return await run({ access, pool: fixture.pool });
  } finally {
    await access.close();
    await fixture.close();
  }
}

test("真实 PostgreSQL 隔离 schema 完成 guest bootstrap/session HTTP 闭环", {
  skip: !connectionString, timeout: 30_000,
}, async () => {
  const fixture = await createDatabaseFixture();
  const pool = fixture.pool;
  try {
    const salt = crypto.randomBytes(16);
    const digest = crypto.scryptSync("admin-password", salt, 64, {
      N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024,
    });
    await pool.query(
      "INSERT INTO app_admin(id, username, password_hash) VALUES ($1, $2, $3)",
      [
        "admin", "admin",
        `scrypt$1024$8$1$${salt.toString("base64url")}$${digest.toString("base64url")}`,
      ],
    );
    const store = createAccessStore({ database: fixture.database });
    const secrets = createSecretBox(crypto.randomBytes(32));
    let access = createAccessService({
      store,
      secrets,
      env: { NODE_ENV: "test" },
      features: { retry: true },
    });
    await access.initialize();
    const bootstrap = response();
    assert.equal(await access.handle(request("GET", "/api/bootstrap"), bootstrap, new URL("http://localhost:4400/api/bootstrap")), true);
    assert.equal(JSON.parse(bootstrap.body).modules.authorization, false);

    await access.saveSettings({ policies: { authorization: "public" } });
    await access.saveSettings({
      integrations: { sub2api: { baseUrl: "https://sub2api.fixture", adminApiKey: "SECRET_FIXTURE_KEY" } },
    });
    const persistedSettings = (await pool.query("SELECT data::text, secret FROM app_settings WHERE id = 1")).rows[0];
    assert.equal(persistedSettings.data.includes("SECRET_FIXTURE_KEY"), false);
    assert.equal(persistedSettings.secret.includes("SECRET_FIXTURE_KEY"), false);
    const adminView = await access.saveSettings({});
    assert.equal(JSON.stringify(adminView).includes("SECRET_FIXTURE_KEY"), false);
    assert.equal(adminView.integrations.sub2api.adminApiKey.configured, true);

    await access.close();
    const restarted = createAccessService({
      store,
      secrets,
      env: { NODE_ENV: "test" },
      features: { retry: true },
    });
    await restarted.initialize();
    assert.equal(
      restarted.getSettings().integrations.sub2api.adminApiKey,
      "SECRET_FIXTURE_KEY",
    );
    access = restarted;

    const adminLogin = response();
    await access.handle(
      request("POST", "/api/admin/session", { username: "admin", password: "admin-password" }),
      adminLogin,
      new URL("http://localhost:4400/api/admin/session"),
    );
    assert.equal(adminLogin.statusCode, 200);
    const adminCookie = cookieValue(adminLogin);
    const adminLoginBody = JSON.parse(adminLogin.body);
    const adminSettings = response();
    await access.handle(
      request("GET", "/api/admin/settings", undefined, {
        cookie: `sub_convert_session=${adminCookie}`,
      }),
      adminSettings,
      new URL("http://localhost:4400/api/admin/settings"),
    );
    assert.equal(adminSettings.statusCode, 200);
    assert.equal(JSON.stringify(adminSettings.body).includes("SECRET_FIXTURE_KEY"), false);

    const adminSettingsBody = response();
    await access.handle(
      request(
        "PATCH",
        "/api/admin/settings",
        { policies: { authorization: "public" } },
        {
          cookie: `sub_convert_session=${adminCookie}`,
          "x-csrf-token": adminLoginBody.csrf,
        },
      ),
      adminSettingsBody,
      new URL("http://localhost:4400/api/admin/settings"),
    );
    assert.equal(adminSettingsBody.statusCode, 200);
    const publicBootstrap = response();
    await access.handle(request("GET", "/api/bootstrap"), publicBootstrap, new URL("http://localhost:4400/api/bootstrap"));
    assert.equal(JSON.parse(publicBootstrap.body).modules.authorization, true);

    const guest = response();
    await access.handle(
      request("POST", "/api/auth/guest-session", {}),
      guest,
      new URL("http://localhost:4400/api/auth/guest-session"),
    );
    assert.equal(guest.statusCode, 201);
    const cookie = cookieValue(guest);
    assert.ok(cookie);

    const withSession = response();
    await access.handle(
      request("GET", "/api/bootstrap", undefined, { cookie: `sub_convert_session=${cookie}` }),
      withSession,
      new URL("http://localhost:4400/api/bootstrap"),
    );
    const sessionBootstrap = JSON.parse(withSession.body);
    assert.equal(sessionBootstrap.identity.kind, "guest");
    assert.equal(sessionBootstrap.modules.authorization, true);
  } finally {
    await fixture.close();
  }
});

test("真实 PostgreSQL 保证撤销单向生效并覆盖轮换并发", {
  skip: !connectionString, timeout: 30_000,
}, async () => {
  await withAccessFixture(async ({ access, pool }) => {
    const key = await access.createKey({ name: "revocable" });
    const originalSession = await access.createKeySession(key.secret);

    await access.revokeKey(key.id);
    await assert.rejects(
      () => access.updateKey(key.id, { name: "changed" }),
      (error) => error.status === 404 && error.code === "key_not_found",
    );
    await assert.rejects(
      () => access.rotateKey(key.id),
      (error) => error.status === 404 && error.code === "key_not_found",
    );
    await assert.rejects(
      () => access.createKeySession(key.secret),
      (error) => error.code === "invalid_key",
    );
    await assert.rejects(
      () => access.authenticate({
        headers: { cookie: `sub_convert_session=${originalSession.raw}` },
      }),
      (error) => error.status === 401,
    );

    const concurrent = await access.createKey({ name: "concurrent" });
    const outcomes = await Promise.allSettled([
      access.rotateKey(concurrent.id),
      access.revokeKey(concurrent.id),
    ]);
    const rotated = outcomes[0].status === "fulfilled" ? outcomes[0].value : null;
    assert.equal(outcomes[1].status, "fulfilled");
    const row = (await pool.query(
      "SELECT revoked, enabled FROM access_keys WHERE id = $1",
      [concurrent.id],
    )).rows[0];
    assert.deepEqual(row, { revoked: true, enabled: false });
    if (rotated) {
      await assert.rejects(
        () => access.createKeySession(rotated.secret),
        (error) => error.code === "invalid_key",
      );
    }
  });
});
