import {
  arrayParameter,
  booleanParameter,
  booleanValue,
  dateValue,
  jsonValue,
} from "./database-values.mjs";

/**
 * 访问域的唯一持久化边界。
 *
 * 这里不暴露 SQL 给业务层。PostgreSQL 与 SQLite 只在数据库适配器、
 * 迁移和列值编码上不同；访问服务只依赖这些语义方法。
 */
export function createAccessStore({
  database,
  now = () => Date.now(),
} = {}) {
  if (!database || typeof database.query !== "function"
    || typeof database.transaction !== "function") {
    throw new TypeError("createAccessStore requires database query and transaction");
  }

  const kind = database.kind === "sqlite" ? "sqlite" : "postgres";
  const at = () => new Date(now()).toISOString();
  const encodeModules = (value) => arrayParameter(value, kind);
  const encodeBoolean = (value) => booleanParameter(value, kind);
  const encodeSecret = (value) => value == null || typeof value === "string"
    ? value
    : JSON.stringify(value);
  const decodeRow = (row) => {
    if (!row) return row;
    const decoded = { ...row };
    for (const field of ["enabled", "revoked", "key_enabled", "key_revoked"]) {
      if (Object.hasOwn(row, field)) decoded[field] = booleanValue(row[field]);
    }
    for (const field of ["data", "detail", "modules"]) {
      if (Object.hasOwn(row, field) && row[field] != null) {
        decoded[field] = field === "modules" && typeof row[field] !== "string"
          ? row[field]
          : jsonValue(row[field]);
      }
    }
    for (const field of [
      "expires_at",
      "key_expires_at",
      "created_at",
      "updated_at",
      "expiresAt",
      "at",
    ]) {
      if (Object.hasOwn(row, field) && row[field] != null) {
        decoded[field] = dateValue(row[field]);
      }
    }
    return decoded;
  };
  const decodeRows = (result) => ({
    ...result,
    rows: (result?.rows || []).map(decodeRow),
  });

  async function settings() {
    const result = await database.query(
      "SELECT data, secret, version FROM app_settings WHERE id = $1",
      [1],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function sessionByTokenHash(tokenHash) {
    const result = await database.query(
      `SELECT s.kind, s.subject_id, s.scope, s.csrf, s.expires_at, s.key_revision,
              k.name AS key_name, k.modules, k.enabled AS key_enabled,
              k.revoked AS key_revoked, k.expires_at AS key_expires_at,
              k.max_concurrency, k.revision AS current_revision,
              a.username
         FROM app_sessions s
         LEFT JOIN access_keys k ON s.kind = 'key' AND k.id = s.subject_id
         LEFT JOIN app_admin a ON s.kind = 'admin' AND a.id = s.subject_id
        WHERE s.token_hash = $1`,
      [tokenHash],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function guestSession(subjectId) {
    const result = await database.query(
      "SELECT subject_id, scope, csrf, expires_at FROM app_sessions WHERE kind = $1 AND subject_id = $2",
      ["guest", subjectId],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function admin(id) {
    const result = await database.query("SELECT id, username FROM app_admin WHERE id = $1", [id]);
    return decodeRow(result.rows?.[0] || null);
  }

  async function key(id) {
    const result = await database.query(
      `SELECT id, name, modules, enabled, revoked, expires_at, max_concurrency, revision
         FROM access_keys WHERE id = $1`,
      [id],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function keyByTokenHash(tokenHash) {
    const result = await database.query(
      `SELECT id, name, modules, enabled, revoked, expires_at, max_concurrency, revision
         FROM access_keys WHERE token_hash = $1`,
      [tokenHash],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function adminByUsername(username) {
    const result = await database.query(
      "SELECT id, username, password_hash FROM app_admin WHERE username = $1",
      [username],
    );
    return decodeRow(result.rows?.[0] || null);
  }

  async function insertSession(session) {
    await database.query(
      `INSERT INTO app_sessions(token_hash, kind, subject_id, scope, csrf, expires_at, key_revision)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        session.tokenHash, session.kind, session.subjectId, session.scope,
        session.csrf, dateValue(session.expiresAt), session.keyRevision,
      ],
    );
  }

  async function renewSession(tokenHash, kindValue, currentTime, deadline) {
    // 重新检查所有者和失效时间。并发请求按较晚的期限续期，Key 的硬期限始终优先。
    const key = kindValue === "key";
    const later = kind === "sqlite" ? "max" : "GREATEST";
    const earlier = kind === "sqlite" ? "min" : "LEAST";
    const extended = `${later}(s.expires_at, $2)`;
    const expiry = key
      ? `COALESCE(${earlier}(owner.key_expiry, ${extended}), ${extended})`
      : extended;
    const owner = key
      ? `(SELECT id, revision, expires_at AS key_expiry FROM access_keys
            WHERE enabled = true AND revoked = false AND (expires_at IS NULL OR expires_at > $3))`
      : "app_admin";
    const result = await database.query(
      `UPDATE app_sessions AS s SET expires_at = ${expiry}
         FROM ${owner} AS owner
        WHERE s.token_hash = $1 AND s.expires_at > $3 AND s.kind = $4
          AND s.subject_id = owner.id ${key ? "AND s.key_revision = owner.revision" : ""}
        RETURNING expires_at`,
      [tokenHash, dateValue(deadline), dateValue(currentTime), kindValue],
    );
    return dateValue(result.rows[0]?.expires_at);
  }

  async function deleteExpiredSession(tokenHash, currentTime) {
    await database.query(
      "DELETE FROM app_sessions WHERE token_hash = $1 AND expires_at <= $2",
      [tokenHash, dateValue(currentTime)],
    );
  }

  async function deleteSession(tokenHash) {
    await database.query("DELETE FROM app_sessions WHERE token_hash = $1", [tokenHash]);
  }

  async function deleteSessionBySubject(kindValue, subjectId) {
    await database.query(
      "DELETE FROM app_sessions WHERE kind = $1 AND subject_id = $2",
      [kindValue, subjectId],
    );
  }

  async function deleteKeySessions(keyId, query = database.query.bind(database)) {
    await query("DELETE FROM app_sessions WHERE kind = $1 AND subject_id = $2", ["key", keyId]);
  }

  async function listKeys() {
    const result = await database.query(
      `SELECT id, name, prefix, modules, enabled, revoked, expires_at, max_concurrency,
              revision, created_at FROM access_keys ORDER BY created_at DESC, id DESC`,
      [],
    );
    return decodeRows(result).rows;
  }

  async function audit(query, action, detail) {
    await query(
      "INSERT INTO app_audit(at, action, detail) VALUES ($1, $2, $3)",
      [at(), action, JSON.stringify(detail || {})],
    );
  }

  async function createKey(input) {
    return database.transaction(async ({ query }) => {
      const result = await query(
        `INSERT INTO access_keys
          (id,name,token_hash,prefix,modules,enabled,revoked,expires_at,max_concurrency,revision,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          input.id, input.name, input.tokenHash, input.prefix, encodeModules(input.modules),
          encodeBoolean(true), encodeBoolean(false), dateValue(input.expiresAt),
          input.maxConcurrency, 1, at(),
        ],
      );
      const row = decodeRow(result.rows?.[0]);
      await audit(query, "key.create", { id: input.id, name: input.name, modules: input.modules });
      return row;
    });
  }

  async function updateKey(id, input) {
    return database.transaction(async ({ query }) => {
      const fields = [];
      const values = [];
      const add = (name, value) => {
        values.push(value);
        fields.push(`${name} = $${values.length}`);
      };
      if (Object.hasOwn(input, "name")) add("name", input.name);
      if (Object.hasOwn(input, "modules")) add("modules", encodeModules(input.modules));
      if (Object.hasOwn(input, "enabled")) add("enabled", encodeBoolean(input.enabled));
      if (Object.hasOwn(input, "expiresAt")) add("expires_at", dateValue(input.expiresAt));
      if (Object.hasOwn(input, "maxConcurrency")) add("max_concurrency", input.maxConcurrency);
      add("updated_at", at());
      values.push(id);
      const result = await query(
        `UPDATE access_keys SET ${fields.join(", ")}
          WHERE id = $${values.length} AND revoked = false
          RETURNING *`,
        values,
      );
      const row = decodeRow(result.rows?.[0]);
      if (!row) return null;
      await audit(query, "key.update", { id });
      return row;
    });
  }

  async function revokeKey(id) {
    return database.transaction(async ({ query }) => {
      const result = await query(
        `UPDATE access_keys SET revoked = true,
          enabled = false, updated_at = $1
          WHERE id = $2 AND revoked = false RETURNING *`,
        [at(), id],
      );
      const row = decodeRow(result.rows?.[0]);
      if (!row) return null;
      await deleteKeySessions(id, query);
      await audit(query, "key.revoke", { id });
      return row;
    });
  }

  async function deleteKey(id) {
    return database.transaction(async ({ query }) => {
      const result = await query(
        "DELETE FROM access_keys WHERE id = $1 RETURNING *",
        [id],
      );
      const row = decodeRow(result.rows?.[0]);
      if (!row) return null;
      await deleteKeySessions(id, query);
      await audit(query, "key.delete", { id, name: row.name });
      return row;
    });
  }

  async function rotateKey(id, input) {
    return database.transaction(async ({ query }) => {
      const result = await query(
        `UPDATE access_keys SET token_hash = $1, prefix = $2, revision = revision + 1,
          updated_at = $3
          WHERE id = $4 AND revoked = false RETURNING *`,
        [input.tokenHash, input.prefix, at(), id],
      );
      const row = decodeRow(result.rows?.[0]);
      if (!row) return null;
      await deleteKeySessions(id, query);
      await audit(query, "key.rotate", { id });
      return row;
    });
  }

  async function saveSettings(value) {
    return database.transaction(async ({ query }) => {
      await query(
        `INSERT INTO app_settings(id,data,secret,version,updated_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET
           data = EXCLUDED.data, secret = EXCLUDED.secret,
           version = EXCLUDED.version, updated_at = EXCLUDED.updated_at`,
        [1, JSON.stringify(value.data), encodeSecret(value.secret), value.version, at()],
      );
      await audit(query, "settings.update", value.auditDetail);
      return true;
    });
  }

  async function listAudit({
    page = 1,
    pageSize = 20,
    action = "",
    from = "",
    to = "",
  } = {}) {
    const params = [];
    const filters = [];
    if (action) {
      params.push(String(action));
      filters.push(`action = $${params.length}`);
    }
    if (from) {
      params.push(String(from));
      filters.push(`at >= $${params.length}`);
    }
    if (to) {
      params.push(String(to));
      filters.push(`at < $${params.length}`);
    }
    const where = filters.length ? filters.join(" AND ") : "1=1";
    const count = await database.query(
      `SELECT COUNT(*) AS total FROM app_audit WHERE ${where}`,
      params,
    );
    const total = Number(count.rows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(Math.max(1, Number(page) || 1), totalPages);
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const rows = await database.query(
      `SELECT id, at, action, detail
         FROM app_audit
        WHERE ${where}
        ORDER BY at DESC, id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, pageSize, (currentPage - 1) * pageSize],
    );
    return {
      entries: decodeRows(rows).rows,
      pagination: {
        page: currentPage,
        pageSize,
        total,
        totalPages,
      },
    };
  }

  return Object.freeze({
    settings,
    sessionByTokenHash,
    guestSession,
    admin,
    key,
    keyByTokenHash,
    adminByUsername,
    insertSession,
    renewSession,
    deleteExpiredSession,
    deleteSession,
    deleteSessionBySubject,
    listKeys,
    createKey,
    updateKey,
    revokeKey,
    deleteKey,
    rotateKey,
    saveSettings,
    listAudit,
  });
}
