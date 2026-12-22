import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { createAccessService } from "../src/access/service.mjs";
import { createSecretBox } from "../src/console/infrastructure/secret-box.mjs";
import { createAccessStore } from "../src/console/infrastructure/access-store.mjs";

function makeDatabase() {
  const settings = new Map();
  const admins = new Map();
  const keys = new Map();
  const sessions = new Map();
  const audit = [];
  const database = {
    settings, admins, keys, sessions, audit,
    async query(sql, values = []) {
      const text = String(sql);
      if (text.startsWith("SELECT data, secret, version FROM app_settings")) {
        const value = settings.get(1);
        return { rows: value ? [value] : [] };
      }
      if (text.startsWith("SELECT s.kind")) {
        const row = sessions.get(values[0]);
        if (!row) return { rows: [] };
        const key = row.kind === "key" ? keys.get(row.subject_id) : null;
        const admin = row.kind === "admin" ? admins.get(row.subject_id) : null;
        return { rows: [{
          ...row,
          key_name: key?.name,
          key_enabled: key?.enabled,
          key_revoked: key?.revoked,
          key_expires_at: key?.expires_at,
          max_concurrency: key?.max_concurrency,
          current_revision: key?.revision,
          modules: key?.modules,
          username: admin?.username,
        }] };
      }
      if (text.includes("FROM access_keys WHERE token_hash")) {
        return { rows: [...keys.values()].filter((key) => key.token_hash === values[0]) };
      }
      if (text.startsWith("SELECT id, name, modules, enabled, revoked")) {
        return { rows: keys.has(values[0]) ? [keys.get(values[0])] : [] };
      }
      if (text.startsWith("SELECT id, name, modules")) return { rows: [...keys.values()] };
      if (text.includes("SELECT modules, enabled, revoked")) {
        return { rows: keys.has(values[0]) ? [keys.get(values[0])] : [] };
      }
      if (text.startsWith("SELECT") && text.includes("FROM app_sessions WHERE kind")) {
        return { rows: [...sessions.values()].filter((row) => row.kind === values[0] && row.subject_id === values[1]) };
      }
      if (text.startsWith("INSERT INTO app_sessions")) {
        sessions.set(values[0], {
          token_hash: values[0], kind: values[1], subject_id: values[2], scope: values[3],
          csrf: values[4], expires_at: values[5], key_revision: values[6],
        });
        return { rows: [] };
      }
      if (text.startsWith("DELETE FROM app_sessions WHERE token_hash")) {
        sessions.delete(values[0]);
        return { rows: [] };
      }
      if (text.startsWith("DELETE FROM app_sessions WHERE kind")) {
        for (const [hash, row] of sessions) {
          if (row.kind === values[0] && row.subject_id === values[1]) sessions.delete(hash);
        }
        return { rows: [] };
      }
      if (text.startsWith("INSERT INTO access_keys")) {
        const [id, name, token_hash, prefix, modules, enabled, revoked, expires_at, max_concurrency] = values;
        const row = { id, name, token_hash, prefix, modules, enabled: Boolean(enabled), revoked: Boolean(revoked), expires_at, max_concurrency, revision: 1, created_at: values[10] };
        keys.set(id, row);
        return { rows: [row] };
      }
      if (text.includes("SET token_hash")) {
        const row = keys.get(values[3]);
        if (!row || row.revoked !== false) return { rows: [] };
        Object.assign(row, { token_hash: values[0], prefix: values[1], revision: row.revision + 1 });
        return { rows: [row] };
      }
      if (text.includes("SET revoked")) {
        const row = keys.get(values[1]);
        if (!row || row.revoked !== false) return { rows: [] };
        Object.assign(row, { revoked: true, enabled: false });
        return { rows: [row] };
      }
      if (text.startsWith("DELETE FROM access_keys WHERE id")) {
        const row = keys.get(values[0]);
        if (!row) return { rows: [] };
        keys.delete(values[0]);
        return { rows: [row] };
      }
      if (text.startsWith("UPDATE access_keys SET")) {
        const id = values.at(-1);
        const row = keys.get(id);
        if (!row || row.revoked !== false) return { rows: [] };
        const assignments = text.match(/SET\s+([\s\S]+?)\s+WHERE/)[1].split(", ");
        assignments.forEach((assignment, index) => {
          const match = /^([a-z_]+) = \$([0-9]+)$/.exec(assignment);
          if (match) row[match[1]] = values[Number(match[2]) - 1];
        });
        return { rows: [row] };
      }
      if (text.startsWith("INSERT INTO app_settings")) {
        settings.set(1, { data: JSON.parse(values[1]), secret: values[2], version: values[3] });
        return { rows: [] };
      }
      if (text.startsWith("INSERT INTO app_audit")) {
        audit.push({ action: values[1], detail: JSON.parse(values[2]) });
        return { rows: [] };
      }
      if (text.startsWith("SELECT id, at, action")) return { rows: audit };
      if (text.startsWith("SELECT id, username")) {
        const row = admins.get(values[0]);
        return { rows: row ? [row] : [] };
      }
      throw new Error(`Unhandled SQL: ${text}`);
    },
  };
  database.kind = "postgres";
  database.transaction = async (callback) => callback({ query: database.query.bind(database) });
  return database;
}

function makeService(database, overrides = {}) {
  const baseStore = createAccessStore({ database, now: overrides.now || (() => Date.now()) });
  return createAccessService({
    store: baseStore,
    secrets: overrides.secrets || createSecretBox(crypto.randomBytes(32)),
    features: { retry: true, regenerate: true, sub2apiMonitor: true },
    env: { NODE_ENV: "test", ...(overrides.env || {}) },
    fingerprintProfiles: overrides.fingerprintProfiles || (() => ["chrome146", "chrome145"]),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
}

function makeJsonResponse() {
  const headers = new Map();
  let body = "";
  return {
    headers,
    statusCode: 0,
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    writeHead(status) { this.statusCode = status; },
    end(value = "") { body = String(value); },
    json() { return body ? JSON.parse(body) : null; },
  };
}

test("Key 会话按模块授权，撤销后 checkScope 立即失效", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const created = await access.createKey({ name: "A", modules: ["authorization"] });
  const session = await access.createKeySession(created.secret);
  assert.equal(session.principal.kind, "key");
  assert.equal(access.bootstrap(session.principal).modules.authorization, true);
  assert.equal(access.bootstrap(session.principal).modules.account_setup, false);
  assert.equal((await access.checkScope(session.principal.scope, "authorization")).kind, "key");
  await access.revokeKey(created.id);
  await assert.rejects(
    () => access.checkScope(session.principal.scope, "authorization"),
    (error) => error.status === 401,
  );
});

test("机器授权只校验 Authorization Service Key，返回模块权限且不泄露密钥", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const key = await access.createKey({
    name: "machine",
    modules: ["authorization", "token_refresh"],
  });

  const principal = await access.authenticateMachine({
    headers: {
      cookie: "sub_convert_session=unrelated-cookie",
      "x-authorization-service-key": key.secret,
    },
  });
  assert.deepEqual(principal, {
    kind: "key",
    id: key.id,
    scope: `key:${key.id}`,
    csrf: null,
    expiresAt: key.expiresAt,
    keyExpiresAt: key.expiresAt,
    maxConcurrency: key.maxConcurrency,
    modules: ["authorization", "token_refresh"],
    name: "machine",
  });
  assert.equal(JSON.stringify(principal).includes(key.secret), false);
  assert.equal(await access.authenticateMachine({
    headers: {
      cookie: `sub_convert_session=${key.secret}`,
      "x-authorization-service-key": `${key.secret}-wrong`,
    },
  }), null);

  await access.revokeKey(key.id);
  assert.equal(await access.authenticateMachine({
    headers: { "x-authorization-service-key": key.secret },
  }), null);

  const disabled = await access.createKey({ name: "disabled", modules: ["authorization"] });
  await access.updateKey(disabled.id, { enabled: false });
  assert.equal(await access.authenticateMachine({
    headers: { "x-authorization-service-key": disabled.secret },
  }), null);

  let current = Date.now();
  const expiringAccess = makeService(makeDatabase(), { now: () => current });
  await expiringAccess.initialize();
  const expiring = await expiringAccess.createKey({
    name: "expiring",
    modules: ["authorization"],
    expiresAt: new Date(current + 1_000).toISOString(),
  });
  current += 2_000;
  assert.equal(await expiringAccess.authenticateMachine({
    headers: { "x-authorization-service-key": expiring.secret },
  }), null);
});

test("Key 撤销状态不可通过 PATCH 修改，停用后可重新启用", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const key = await access.createKey({ name: "mutable" });

  for (const revoked of [false, true]) {
    await assert.rejects(
      () => access.updateKey(key.id, { revoked }),
      (error) => error.status === 400 && error.code === "revoked_immutable",
    );
  }

  await access.updateKey(key.id, { enabled: false });
  await assert.rejects(
    () => access.createKeySession(key.secret),
    (error) => error.code === "invalid_key",
  );
  await access.updateKey(key.id, { enabled: true });
  const session = await access.createKeySession(key.secret);
  assert.equal(session.principal.kind, "key");
});

test("Key 删除会清理会话并记录审计，重复删除返回 404", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const key = await access.createKey({ name: "deletable" });
  const session = await access.createKeySession(key.secret);

  const deleted = await access.deleteKey(key.id);
  assert.equal(deleted.id, key.id);
  assert.equal(database.keys.has(key.id), false);
  assert.equal(database.sessions.size, 0);
  assert.ok(database.audit.some((entry) => entry.action === "key.delete"));

  await assert.rejects(
    () => access.deleteKey(key.id),
    (error) => error.status === 404 && error.code === "key_not_found",
  );
  await assert.rejects(
    () => access.checkScope(session.principal.scope, "authorization"),
    (error) => error.status === 401,
  );
});

test("撤销后 Key 不可编辑、不可轮换，旧会话不可继续使用", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const key = await access.createKey({ name: "revocable" });
  const session = await access.createKeySession(key.secret);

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
    () => access.authenticate({
      headers: { cookie: `sub_convert_session=${session.raw}` },
    }),
    (error) => error.status === 401,
  );
  assert.equal(database.sessions.size, 0);
});

test("guest 会话只在管理员将模块公开后可用", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const session = await access.createGuestSession();
  await assert.rejects(
    () => access.checkScope(session.principal.scope, "authorization"),
    (error) => error.status === 403,
  );
  await access.saveSettings({ policies: { authorization: "public" } });
  assert.equal((await access.checkScope(session.principal.scope, "authorization")).kind, "guest");
  assert.equal(access.bootstrap(session.principal).modules.authorization, true);
  assert.equal(access.bootstrap(session.principal).features.retry, true);
});

test("默认设置包含固定浏览器指纹", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  assert.deepEqual(access.getSettings().fingerprint, {
    mode: "fixed",
    fixedProfile: "chrome146",
    disabledProfiles: [],
  });
  const view = await access.getFingerprintProfiles();
  assert.equal(view.mode, "fixed");
  assert.equal(view.fixedProfile, "chrome146");
  assert.deepEqual(view.profiles.map((row) => row.profile), ["chrome146", "chrome145"]);
});

test("管理接口标记已配置但当前运行时不支持的固定指纹", async () => {
  const database = makeDatabase();
  const access = makeService(database, {
    fingerprintProfiles: () => ["chrome145"],
  });
  await access.initialize();

  const view = await access.getFingerprintProfiles();
  assert.equal(view.fixedProfile, "chrome146");
  assert.deepEqual(view.profiles.map((row) => ({
    profile: row.profile,
    supported: row.supported,
    enabled: row.enabled,
  })), [
    { profile: "chrome146", supported: false, enabled: false },
    { profile: "chrome145", supported: true, enabled: true },
  ]);
  await assert.rejects(
    () => access.assertFingerprintConfiguration(),
    (error) => error.code === "FINGERPRINT_CONFIG_INVALID",
  );
});

test("指纹设置会持久化并在重启后恢复", async () => {
  const database = makeDatabase();
  const secrets = createSecretBox(crypto.randomBytes(32));
  const access = makeService(database, {
    secrets,
    fingerprintProfiles: () => ["chrome146", "chrome145"],
  });
  await access.initialize();
  await access.saveSettings({
    fingerprint: {
      mode: "random",
      fixedProfile: "chrome145",
      disabledProfiles: ["chrome146"],
    },
  });
  assert.deepEqual(database.settings.get(1).data.fingerprint, {
    mode: "random",
    fixedProfile: "chrome145",
    disabledProfiles: ["chrome146"],
  });
  assert.deepEqual(access.getSettings().fingerprint, database.settings.get(1).data.fingerprint);

  const restarted = makeService(database, {
    secrets,
    fingerprintProfiles: () => ["chrome146", "chrome145"],
  });
  await restarted.initialize();
  assert.deepEqual(restarted.getSettings().fingerprint, {
    mode: "random",
    fixedProfile: "chrome145",
    disabledProfiles: ["chrome146"],
  });
});

test("不支持或全部禁用的指纹设置拒绝保存且不落库", async () => {
  const database = makeDatabase();
  const access = makeService(database, {
    fingerprintProfiles: () => ["chrome146", "chrome145"],
  });
  await access.initialize();
  await access.saveSettings({ fingerprint: { mode: "fixed", fixedProfile: "chrome145" } });
  const persistedBefore = JSON.stringify(database.settings.get(1).data.fingerprint);

  await assert.rejects(
    () => access.saveSettings({ fingerprint: { mode: "fixed", fixedProfile: "chrome999" } }),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  await assert.rejects(
    () => access.saveSettings({
      fingerprint: { mode: "fixed", fixedProfile: "chrome145", disabledProfiles: ["chrome145"] },
    }),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  await assert.rejects(
    () => access.saveSettings({
      fingerprint: { mode: "random", fixedProfile: "chrome145", disabledProfiles: ["chrome145"] },
    }),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  await assert.rejects(
    () => access.saveSettings({
      fingerprint: { mode: "random", disabledProfiles: ["chrome146", "chrome145"] },
    }),
    (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
  );
  for (const fingerprint of [
    null,
    [],
    { mode: "" },
    { disabledProfiles: "chrome146" },
    { fixedProfile: null },
    { unknownOption: true },
  ]) {
    await assert.rejects(
      () => access.saveSettings({ fingerprint }),
      (error) => error.status === 400 && error.code === "FINGERPRINT_CONFIG_INVALID",
    );
  }
  assert.equal(JSON.stringify(database.settings.get(1).data.fingerprint), persistedBefore);
});

test("管理员指纹 Profile 接口返回目录，访客不能读取", async () => {
  const database = makeDatabase();
  const raw = "admin-fingerprint-session";
  const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");
  database.admins.set("admin-1", { id: "admin-1", username: "admin" });
  database.sessions.set(tokenHash, {
    token_hash: tokenHash,
    kind: "admin",
    subject_id: "admin-1",
    scope: "admin:admin-1",
    csrf: "fixture-csrf",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    key_revision: null,
  });
  const access = makeService(database);
  await access.initialize();

  const visitor = makeJsonResponse();
  await access.handle(
    { method: "GET", headers: {} },
    visitor,
    new URL("http://localhost/api/admin/fingerprint-profiles"),
  );
  assert.equal(visitor.statusCode, 403);

  const admin = makeJsonResponse();
  await access.handle(
    {
      method: "GET",
      headers: { cookie: `sub_convert_session=${raw}` },
    },
    admin,
    new URL("http://localhost/api/admin/fingerprint-profiles"),
  );
  assert.equal(admin.statusCode, 200);
  const payload = admin.json();
  assert.deepEqual(payload.profiles.map((row) => ({
    profile: row.profile,
    supported: row.supported,
    enabled: row.enabled,
  })), [
    { profile: "chrome146", supported: true, enabled: true },
    { profile: "chrome145", supported: true, enabled: true },
  ]);
});

test("Key 可以显式设置为长期有效", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const created = await access.createKey({ name: "long", expiresAt: null });
  assert.equal(created.expiresAt, null);
  const session = await access.createKeySession(created.secret);
  assert.equal(session.principal.kind, "key");
});

test("off 策略对管理员也禁止启动模块", async () => {
  const database = makeDatabase();
  database.admins.set("admin-1", { id: "admin-1", username: "admin" });
  const access = makeService(database);
  await access.initialize();
  await access.saveSettings({ policies: { authorization: "off" } });
  const principal = await access.checkScope("admin:admin-1");
  assert.equal(principal.kind, "admin");
  await assert.rejects(
    () => access.checkScope("admin:admin-1", "authorization"),
    (error) => error.status === 403,
  );
  assert.throws(
    () => access.require(principal, "authorization"),
    (error) => error.status === 403,
  );
});

test("过期和停用 Key 不能创建新会话", async () => {
  const database = makeDatabase();
  let current = Date.now();
  const access = makeService(database, { now: () => current });
  await access.initialize();
  const expiring = await access.createKey({
    name: "expiring",
    expiresAt: new Date(current + 1_000).toISOString(),
  });
  current += 2_000;
  await assert.rejects(
    () => access.createKeySession(expiring.secret),
    (error) => error.code === "invalid_key",
  );

  const disabled = await access.createKey({ name: "disabled" });
  await access.updateKey(disabled.id, { enabled: false });
  await assert.rejects(
    () => access.createKeySession(disabled.secret),
    (error) => error.code === "invalid_key",
  );
});

test("会话过期后 authenticate 删除会话并返回 401", async () => {
  const database = makeDatabase();
  let current = Date.now();
  const access = makeService(database, { now: () => current });
  await access.initialize();
  const session = await access.createGuestSession();
  current = new Date(session.principal.expiresAt).getTime() + 1;
  await assert.rejects(
    () => access.authenticate({
      headers: { cookie: `sub_convert_session=${session.raw}` },
    }),
    (error) => error.status === 401 && error.code === "session_expired",
  );
  assert.equal(database.sessions.size, 0);
});

test("并发保存设置按提交顺序合并，空字符串清除集成秘密", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  await Promise.all([
    access.saveSettings({ limits: { network: 3 } }),
    access.saveSettings({ limits: { queue: 7 } }),
  ]);
  assert.equal(access.getSettings().limits.network, 3);
  assert.equal(access.getSettings().limits.queue, 7);

  await access.saveSettings({
    integrations: {
      sub2api: { baseUrl: "https://fixture", adminApiKey: "fixture-secret" },
    },
  });
  await access.saveSettings({ integrations: { sub2api: { adminApiKey: "" } } });
  assert.equal(access.getSettings().integrations.sub2api.baseUrl, "https://fixture");
  assert.equal("adminApiKey" in access.getSettings().integrations.sub2api, false);
});

test("管理端一次提交集成配置，秘密仅存在密文中", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const adminView = await access.saveSettings({
    integrations: { sub2api: { baseUrl: "https://fixture", adminApiKey: "fixture-secret" } },
  });
  assert.equal(access.getSettings().integrations.sub2api.baseUrl, "https://fixture");
  assert.equal(access.getSettings().integrations.sub2api.adminApiKey, "fixture-secret");
  assert.equal(adminView.integrations.sub2api.adminApiKey.configured, true);
  assert.equal(JSON.stringify(adminView).includes("fixture-secret"), false);
  const version = access.getSettings().version;
  await assert.rejects(access.saveSettings({ integrations: { mail: { method: "INVALID" } } }),
    (error) => error.status === 400);
  assert.equal(access.getSettings().version, version, "非法配置不落库，也不修改当前运行状态");
});

test("Sub2API 管理密钥只对原地址有效，换域名、换部署路径或移除地址需要明确处理密钥", async () => {
  const access = makeService(makeDatabase());
  await access.initialize();
  const save = (sub2api) => access.saveSettings({ integrations: { sub2api } });
  await save({
    baseUrl: "https://first.invalid/team", adminApiKey: "first-fixture-key",
    groupIds: [8], proxyId: 4, monitorEnabled: true,
  });
  await save({ baseUrl: "https://FIRST.invalid:443/team///" });
  await save({ priority: 3 });
  const before = access.getSettings();
  assert.equal(before.integrations.sub2api.baseUrl, "https://first.invalid/team");
  assert.equal(before.integrations.sub2api.adminApiKey, "first-fixture-key");
  assert.deepEqual(before.integrations.sub2api.groupIds, [8]);
  assert.equal(before.integrations.sub2api.proxyId, 4);
  assert.equal(before.integrations.sub2api.monitorEnabled, true);

  for (const baseUrl of ["https://second.invalid/team", "https://first.invalid/other", "", null]) {
    await assert.rejects(save({ baseUrl }), { status: 400, code: "invalid_sub2api_config" });
    assert.deepEqual(access.getSettings(), before);
  }
  await assert.rejects(save({ baseUrl: "", adminApiKey: "orphan-fixture-key" }), { status: 400 });
  await assert.rejects(save({ baseUrl: "https://second.invalid", adminApiKey: { configured: true } }),
    { status: 400 });
  assert.deepEqual(access.getSettings(), before);

  const replaced = await save({ baseUrl: "https://second.invalid", adminApiKey: "second-fixture-key" });
  assert.deepEqual(replaced.integrations.sub2api.adminApiKey, { configured: true });
  const next = access.getSettings().integrations.sub2api;
  assert.equal(next.adminApiKey, "second-fixture-key");
  assert.deepEqual(next.groupIds, []);
  assert.equal(next.proxyId, 0);
  assert.equal(next.monitorEnabled, false);

  await save({ baseUrl: "https://second.invalid/team", adminApiKey: null });
  assert.deepEqual(access.getSettings().integrations.sub2api, { baseUrl: "https://second.invalid/team" });
  await save({ adminApiKey: "team-fixture-key", groupIds: [10], proxyId: 6, monitorEnabled: true });
  await save({ baseUrl: null, adminApiKey: null });
  assert.deepEqual(access.getSettings().integrations.sub2api, {});
  for (const baseUrl of ["https://user:private@fixture.test", "https://fixture.test?key=private", "https://fixture.test/#"]) {
    await assert.rejects(save({ baseUrl }), (error) => error.status === 400 && !error.message.includes("private"));
  }
  assert.deepEqual(access.getSettings().integrations.sub2api, {});
});

test("集成秘密返回配置状态，省略字段不会覆盖已保存代理和请求头", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  await access.saveSettings({
    integrations: {
      proxyUrl: "http://proxy-user:proxy-pass@fixture.test:8080",
      mail: {
        method: "POST",
        url: "https://mail.fixture/messages",
        headers: { authorization: "Bearer fixture-mail-token" },
      },
    },
  });
  const view = await access.saveSettings({
    integrations: {
      mail: { method: "GET", url: "" },
    },
  });
  assert.equal(view.integrations.proxyUrl.configured, true);
  assert.equal(view.integrations.mail.headers.configured, true);
  assert.equal(access.getSettings().integrations.proxyUrl, "http://proxy-user:proxy-pass@fixture.test:8080/");
  assert.equal(access.getSettings().integrations.mail.headers.authorization, "Bearer fixture-mail-token");
  assert.equal(access.getSettings().integrations.mail.method, "GET");
});

test("代理池开关默认关闭、只接受布尔值，并在 bootstrap 中只暴露能力状态", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();

  const initial = access.bootstrap(null);
  assert.equal(initial.features.proxyEnabled, false);
  assert.equal(initial.features.proxyConfigured, false);
  assert.equal(initial.features.proxyAvailable, false);
  assert.equal(initial.features.proxyRequired, true);
  assert.equal(JSON.stringify(initial).includes("proxy-pass"), false);

  await assert.rejects(
    () => access.saveSettings({ integrations: { proxyEnabled: "true" } }),
    (error) => error.status === 400,
  );

  const enabledWithoutPool = await access.saveSettings({
    integrations: { proxyEnabled: true },
  });
  assert.equal(enabledWithoutPool.integrations.proxyEnabled, true);
  assert.equal(access.getSettings().integrations.proxyEnabled, true);
  assert.equal(access.bootstrap(null).features.proxyAvailable, false);

  const enabled = await access.saveSettings({
    integrations: {
      proxyUrl: "http://proxy-user:proxy-pass@fixture.test:8080",
      proxyEnabled: true,
    },
  });
  assert.equal(enabled.integrations.proxyEnabled, true);
  assert.equal(enabled.integrations.proxyUrl.configured, true);
  assert.equal(access.bootstrap(null).features.proxyAvailable, true);
  assert.equal(JSON.stringify(enabled).includes("proxy-pass"), false);
  assert.equal(JSON.stringify(access.bootstrap(null)).includes("proxy-pass"), false);

  const disabled = await access.saveSettings({ integrations: { proxyEnabled: false } });
  assert.equal(disabled.integrations.proxyEnabled, false);
  assert.equal(access.bootstrap(null).features.proxyAvailable, false);
});

test("Key 会话注销必须带 CSRF", async () => {
  const database = makeDatabase();
  const access = makeService(database);
  await access.initialize();
  const key = await access.createKey({ name: "logout" });
  const session = await access.createKeySession(key.secret);
  const makeResponse = () => {
    const headers = new Map();
    return {
      headers,
      statusCode: 0,
      setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
      writeHead(status) { this.statusCode = status; },
      end() {},
    };
  };
  const request = {
    method: "DELETE",
    headers: { cookie: `sub_convert_session=${session.raw}` },
  };
  const missingCsrf = makeResponse();
  await access.handle(request, missingCsrf, new URL("http://localhost/api/auth/key-session"));
  assert.equal(missingCsrf.statusCode, 403);
  assert.equal(database.sessions.size, 1);

  const validCsrf = makeResponse();
  await access.handle({
    ...request,
    headers: { ...request.headers, "x-csrf-token": session.principal.csrf },
  }, validCsrf, new URL("http://localhost/api/auth/key-session"));
  assert.equal(validCsrf.statusCode, 204);
  assert.equal(database.sessions.size, 0);
});

test("HTTPS origin 默认设置 Secure Cookie，HTTP 本地开发不设置", async () => {
  const database = makeDatabase();
  const secureAccess = createAccessService({
    store: createAccessStore({ database }),
    secrets: {
      seal: async (value) => JSON.stringify(value),
      open: async (value) => typeof value === "string" ? JSON.parse(value) : value,
    },
    env: { SUB_CONVERT_ORIGIN: "https://console.fixture" },
  });
  await secureAccess.initialize();
  const secureResponse = {
    headers: new Map(),
    setHeader(name, value) { this.headers.set(String(name).toLowerCase(), value); },
    end() {},
  };
  await secureAccess.handle(
    { method: "POST", headers: { origin: "https://console.fixture", host: "console.fixture" } },
    secureResponse,
    new URL("https://console.fixture/api/auth/guest-session"),
  );
  assert.match(secureResponse.headers.get("set-cookie"), /;\s*Secure(?:;|$)/);
});

test("bootstrap 保持 features 类型，手机输入不受短信权限门控", async () => {
  const database = makeDatabase();
  const access = createAccessService({
    store: createAccessStore({ database }),
    secrets: {
      seal: async (value) => JSON.stringify(value),
      open: async (value) => typeof value === "string" ? JSON.parse(value) : value,
    },
    features: {
      phoneContext: true,
      smsProviders: [{ id: "fixture", label: "Fixture" }],
    },
    env: { NODE_ENV: "test" },
  });
  await access.initialize();
  assert.equal(access.bootstrap().features.phoneContext, true);
  assert.deepEqual(access.bootstrap().features.smsProviders, []);
  await access.saveSettings({ policies: { sms: "public" } });
  assert.deepEqual(access.bootstrap().features.smsProviders, [{ id: "fixture", label: "Fixture" }]);
});
