import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { createAccessService } from "../src/access/service.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createDatabaseFixture } from "./helpers/database-fixture.mjs";

const CLOCK = Date.parse("2026-12-06T00:00:00.000Z");

const backends = (process.env.SUB_CONVERT_TEST_DRIVER === "sqlite" ? [
  { name: "SQLite", options: { driver: "sqlite" } },
] : [
  { name: "SQLite", options: { driver: "sqlite" } },
  { name: "PostgreSQL", options: { driver: "postgres" } },
]);

for (const backend of backends) {
  test(`真实 ${backend.name} 访问域事务与服务一致性`, {
    timeout: 60_000,
  }, async (t) => {
    const fixture = await createDatabaseFixture(t, backend.options);
    let failAudit = false;
    const database = fixture.database;
    const store = createAccessStore({
      database: {
        kind: database.kind,
        query: database.query,
        transaction: (operation) => database.transaction((tx) => operation({
          ...tx,
          query: (sql, values) => {
            if (failAudit && sql.startsWith("INSERT INTO app_audit")) {
              throw new Error("fixture audit failure");
            }
            return tx.query(sql, values);
          },
        })),
      },
      now: () => CLOCK,
    });

    const created = await store.createKey({
      id: "key-1",
      name: "fixture",
      tokenHash: "hash-1",
      prefix: "hash-1",
      modules: ["authorization"],
      expiresAt: null,
      maxConcurrency: 2,
    });
    assert.equal(created.id, "key-1");
    assert.deepEqual(created.modules, ["authorization"]);
    assert.equal(created.enabled, true);
    assert.equal(created.revoked, false);
    assert.equal(Object.hasOwn(created, "data"), false);

    const settingsBefore = await store.settings();
    assert.equal(settingsBefore, null);

    const session = {
      tokenHash: "session-1",
      kind: "key",
      subjectId: "key-1",
      scope: "key:key-1",
      csrf: "csrf-1",
      expiresAt: new Date(CLOCK + 60_000).toISOString(),
      keyRevision: 1,
    };
    await store.insertSession(session);

    const updated = await store.updateKey("key-1", {
      name: "updated",
      modules: ["authorization", "sms"],
      maxConcurrency: 4,
    });
    assert.equal(updated.name, "updated");
    assert.deepEqual(updated.modules, ["authorization", "sms"]);
    assert.equal(updated.max_concurrency, 4);

    const rotated = await store.rotateKey("key-1", {
      tokenHash: "hash-2",
      prefix: "hash-2",
    });
    assert.equal(rotated.token_hash, "hash-2");
    assert.equal(rotated.revision, 2);
    assert.equal(await store.sessionByTokenHash(session.tokenHash), null);

    await store.insertSession({
      ...session,
      tokenHash: "session-2",
      keyRevision: 2,
    });
    const revoked = await store.revokeKey("key-1");
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.enabled, false);
    assert.equal(await store.sessionByTokenHash("session-2"), null);

    const failureKey = await store.createKey({
      id: "key-2",
      name: "before-failure",
      tokenHash: "hash-before-failure",
      prefix: "hash-bef",
      modules: ["authorization"],
      expiresAt: null,
      maxConcurrency: 3,
    });
    await store.insertSession({
      tokenHash: "failure-session",
      kind: "key",
      subjectId: failureKey.id,
      scope: `key:${failureKey.id}`,
      csrf: "failure-csrf",
      expiresAt: new Date(CLOCK + 60_000).toISOString(),
      keyRevision: failureKey.revision,
    });

    const beforeUpdateRow = await store.key(failureKey.id);
    const beforeUpdateSession = await store.sessionByTokenHash("failure-session");
    const beforeUpdateAuditCount = (await store.listAudit()).pagination.total;
    failAudit = true;
    await assert.rejects(store.createKey({
      id: "key-rollback", name: "must-rollback", tokenHash: "rollback-hash",
      prefix: "rollback", modules: ["authorization"], expiresAt: null, maxConcurrency: 1,
    }), /fixture audit failure/);
    assert.equal(await store.key("key-rollback"), null);
    await assert.rejects(
      store.updateKey(failureKey.id, { name: "must-rollback" }),
      /fixture audit failure/,
    );
    assert.deepEqual(await store.key(failureKey.id), beforeUpdateRow);
    assert.deepEqual(await store.sessionByTokenHash("failure-session"), beforeUpdateSession);
    assert.equal((await store.listAudit()).pagination.total, beforeUpdateAuditCount);

    const beforeRotateRow = await store.key(failureKey.id);
    const beforeRotateSession = await store.sessionByTokenHash("failure-session");
    await assert.rejects(
      store.rotateKey(failureKey.id, {
        tokenHash: "hash-must-rollback",
        prefix: "hash-mus",
      }),
      /fixture audit failure/,
    );
    assert.deepEqual(await store.key(failureKey.id), beforeRotateRow);
    assert.deepEqual(await store.sessionByTokenHash("failure-session"), beforeRotateSession);

    const beforeRevokeRow = await store.key(failureKey.id);
    const beforeRevokeSession = await store.sessionByTokenHash("failure-session");
    await assert.rejects(store.revokeKey(failureKey.id), /fixture audit failure/);
    assert.deepEqual(await store.key(failureKey.id), beforeRevokeRow);
    assert.deepEqual(await store.sessionByTokenHash("failure-session"), beforeRevokeSession);

    await assert.rejects(store.deleteKey(failureKey.id), /fixture audit failure/);
    assert.deepEqual(await store.key(failureKey.id), beforeRevokeRow);
    assert.deepEqual(await store.sessionByTokenHash("failure-session"), beforeRevokeSession);
    assert.equal((await store.listAudit()).pagination.total, beforeUpdateAuditCount);

    failAudit = false;
    await store.saveSettings({
      data: { policies: { authorization: "key" } },
      secret: null,
      version: 1,
      auditDetail: { source: "fixture" },
    });
    const beforeSettings = await store.settings();
    const beforeSettingsAuditCount = (await store.listAudit()).pagination.total;
    failAudit = true;
    await assert.rejects(
      store.saveSettings({
        data: { policies: { authorization: "public" } },
        secret: null,
        version: 2,
        auditDetail: { source: "must-rollback" },
      }),
      /fixture audit failure/,
    );
    assert.deepEqual(await store.settings(), beforeSettings);
    assert.equal((await store.listAudit()).pagination.total, beforeSettingsAuditCount);

    const secrets = createSecretBox(fixture.masterKey);
    const access = createAccessService({
      store,
      secrets,
      env: { NODE_ENV: "test" },
      now: () => CLOCK,
    });
    await access.initialize();

    failAudit = false;
    const serviceKey = await access.createKey({
      name: "service-key",
      modules: ["authorization"],
    });
    const serviceSession = await access.createKeySession(serviceKey.secret);
    const serviceSessionHash = crypto.createHash("sha256")
      .update(serviceSession.raw)
      .digest("hex");
    const changes = [];
    const unsubscribe = access.subscribe((reason) => {
      changes.push(reason);
    });
    const memoryBeforeFailure = access.getSettings();
    const persistedBeforeFailure = await store.settings();

    failAudit = true;
    await assert.rejects(
      access.saveSettings({ limits: { network: 99 } }),
      /fixture audit failure/,
    );
    assert.deepEqual(access.getSettings(), memoryBeforeFailure);
    assert.deepEqual(await store.settings(), persistedBeforeFailure);
    assert.equal(changes.length, 0);

    await assert.rejects(
      access.rotateKey(serviceKey.id),
      /fixture audit failure/,
    );
    assert.equal(changes.length, 0);
    assert.ok(await store.sessionByTokenHash(serviceSessionHash));

    failAudit = false;
    await access.saveSettings({ limits: { network: 99 } });
    assert.equal(changes.length, 1);

    changes.length = 0;
    const rotatedServiceKey = await access.rotateKey(serviceKey.id);
    assert.equal(changes.length, 1);
    assert.equal(await store.sessionByTokenHash(serviceSessionHash), null);
    assert.equal(rotatedServiceKey.revision, serviceKey.revision + 1);
    unsubscribe();
  });
}
