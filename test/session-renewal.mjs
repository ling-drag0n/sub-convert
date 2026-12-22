import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { createAccessService } from "../src/access/service.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture, seedAdminAccount } from "./helpers/database-fixture.mjs";

const HOUR = 3_600_000;
const ORIGIN = "https://fixture.test";
const RENEW = "/api/auth/session/renew";
const drivers = process.env.SUB_CONVERT_TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"];

async function fixture(t, driver) {
  const db = await createDatabaseFixture(t, { driver });
  const admin = await seedAdminAccount(db.pool);
  let current = Date.UTC(2026, 0, 1);
  const now = () => current;
  const store = createAccessStore({ database: db.database, now });
  const access = createAccessService({
    store, now, secrets: createSecretBox(db.masterKey),
    env: { SUB_CONVERT_ORIGIN: ORIGIN, SUB_CONVERT_COOKIE_SAMESITE: "Strict" },
  });
  await access.initialize();
  t.after(() => access.close());
  const request = async (session, path = RENEW, headers = {}) => {
    const response = {
      headers: new Headers(),
      setHeader(name, value) { this.headers.set(name, value); },
      end(value) { this.body = value ? JSON.parse(value) : null; },
    };
    const req = {
      method: path === "/api/bootstrap" ? "GET" : "POST",
      headers: {
        origin: ORIGIN,
        ...(session && {
          cookie: `sub_convert_session=${session.raw}`,
          "x-csrf-token": session.principal.csrf,
        }),
        ...headers,
      },
    };
    assert.equal(await access.handle(req, response, new URL(path, ORIGIN)), true);
    return response;
  };
  return {
    access, store, now, request, admin,
    advance(hours) { current += hours * HOUR; },
    deadline(hours) { return new Date(current + hours * HOUR).toISOString(); },
  };
}

for (const driver of drivers) {
  test(`${driver} 管理员和 Key 活动刷新原会话，读取及纯空闲不续期`, async (t) => {
    const { access, admin, request, advance, deadline } = await fixture(t, driver);
    const key = await access.createKey({ name: "fixture", expiresAt: null });
    for (const [kind, ttl] of [["admin", 72], ["key", 168]]) {
      const session = kind === "admin"
        ? await access.createAdminSession(admin.username, admin.password) : await access.createKeySession(key.secret);
      const original = session.principal.expiresAt;
      assert.equal(original, deadline(ttl));
      advance(ttl - 1);
      const before = await request(session, "/api/bootstrap");
      assert.equal(before.body.identity.expiresAt, original);
      assert.equal(before.headers.has("set-cookie"), false);
      const renewed = await request(session);
      assert.equal(renewed.statusCode, 200, JSON.stringify(renewed.body));
      assert.deepEqual(renewed.body, { expiresAt: deadline(ttl) });
      const cookie = renewed.headers.get("set-cookie");
      assert.equal(cookie.split(";")[0], `sub_convert_session=${session.raw}`);
      assert.ok(cookie.includes(`Expires=${new Date(deadline(ttl)).toUTCString()}`));
      for (const attribute of ["Path=/", "HttpOnly", "Secure", "SameSite=Strict"]) assert.ok(cookie.includes(attribute));
      advance(2);
      const active = await request(session, "/api/bootstrap");
      assert.equal(active.body.identity.expiresAt, renewed.body.expiresAt);
      assert.equal(active.body.csrf, session.principal.csrf);
      assert.equal(active.body.identity.scope, session.principal.scope);
      advance(ttl - 2);
      const expired = await request(session);
      assert.equal(expired.statusCode, 401);
      assert.equal(expired.headers.has("set-cookie"), false);
    }
  });

  test(`${driver} 访客会话固定 24 小时，读取和续期请求都不会延长`, async (t) => {
    const { access, request, advance, deadline } = await fixture(t, driver);
    const guest = await access.createGuestSession();
    const expiresAt = deadline(24);
    assert.equal(guest.principal.expiresAt, expiresAt);
    advance(23);
    const renewed = await request(guest);
    assert.equal(renewed.statusCode, 403);
    assert.equal(renewed.body.code, "session_not_renewable");
    assert.equal(renewed.headers.has("set-cookie"), false);
    const active = await request(guest, "/api/bootstrap");
    assert.equal(active.statusCode, 200);
    assert.equal(active.body.identity.expiresAt, expiresAt);
    assert.equal(active.headers.has("set-cookie"), false);
    advance(1);
    const expired = await request(guest, "/api/bootstrap");
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.body.code, "session_expired");
  });

  test(`${driver} 续期受 Key 期限、版本、停用和主动退出约束`, async (t) => {
    const { access, store, request, advance, deadline, now } = await fixture(t, driver);
    const shortExpiry = deadline(26);
    const shortKey = await access.createKey({ name: "short", expiresAt: shortExpiry });
    assert.equal((await access.createKeySession(shortKey.secret)).principal.expiresAt, shortExpiry);
    const hardExpiry = deadline(170);
    const key = await access.createKey({ name: "limited", expiresAt: hardExpiry });
    const session = await access.createKeySession(key.secret);
    assert.equal(session.principal.expiresAt, deadline(168));
    const hash = crypto.createHash("sha256").update(session.raw).digest("hex");
    advance(5);
    const renewed = await request(session);
    assert.equal(renewed.statusCode, 200);
    assert.equal(renewed.body.expiresAt, hardExpiry);
    assert.equal((await request(session, "/api/bootstrap")).body.identity.keyExpiresAt, hardExpiry);
    await access.updateKey(key.id, { expiresAt: deadline(1) });
    assert.equal((await request(session)).body.expiresAt, deadline(1));
    advance(1);
    assert.equal((await request(session)).statusCode, 401);
    assert.equal(await store.renewSession(hash, "key", now(), now() + HOUR), null);
    for (const action of ["disable", "rotate", "revoke", "logout"]) {
      const item = await access.createKey({ name: action });
      const logged = await access.createKeySession(item.secret);
      const tokenHash = crypto.createHash("sha256").update(logged.raw).digest("hex");
      if (action === "disable") await access.updateKey(item.id, { enabled: false });
      if (action === "rotate") await access.rotateKey(item.id);
      if (action === "revoke") await access.revokeKey(item.id);
      if (action === "logout") await store.deleteSession(tokenHash);
      // 模拟鉴权后、真正写库前发生的并发失效。
      assert.equal(await store.renewSession(tokenHash, "key", now(), now() + HOUR), null);
      const denied = await request(logged);
      assert.equal(denied.statusCode, 401);
      assert.equal(denied.headers.has("set-cookie"), false);
    }
  });

  test(`${driver} 续期校验来源及 CSRF，乱序写入和过期清理不覆盖新期限`, async (t) => {
    const { access, store, request, advance, deadline, now } = await fixture(t, driver);
    assert.equal((await request(null)).statusCode, 401);
    const key = await access.createKey({ name: "race", expiresAt: null });
    const session = await access.createKeySession(key.secret);
    const hash = crypto.createHash("sha256").update(session.raw).digest("hex");
    advance(4);
    for (const headers of [{ origin: "https://other.test" }, { "x-csrf-token": "" }]) {
      const response = await request(session, RENEW, headers);
      assert.equal(response.statusCode, 403);
      assert.equal(response.headers.has("set-cookie"), false);
    }
    assert.equal((await store.sessionByTokenHash(hash)).expires_at, session.principal.expiresAt);
    const updates = Array.from({ length: 20 }, (_, i) => store.renewSession(hash, "key", now(), deadline(168 - i / 10)));
    await Promise.all(updates);
    await store.deleteExpiredSession(hash, session.principal.expiresAt);
    assert.equal((await store.sessionByTokenHash(hash)).expires_at, deadline(168));
  });
}
