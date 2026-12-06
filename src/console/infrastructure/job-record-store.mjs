import { dateValue, jsonValue, listParameters } from "./database-values.mjs";

const TERMINAL_STATUSES = [
  "completed",
  "failed",
  "canceled",
  "reauth_required",
  "resume_available",
];
const ACTIVE_EXCLUDED_STATUSES = ["queued", ...TERMINAL_STATUSES];

export function createJobRecordStore({
  database,
  now = () => new Date().toISOString(),
} = {}) {
  if (!database || typeof database.query !== "function"
    || typeof database.transaction !== "function") {
    throw new TypeError("job record store requires database");
  }

  async function saveMetadata({
    id, scope, email, status, createdAt, updatedAt, payload, view, selection,
  }) {
    return saveMetadataWith(database.query.bind(database), {
      id, scope, email, status, createdAt, updatedAt, payload, view, selection,
    });
  }

  function saveMetadataWith(query, {
    id, scope, email, status, createdAt, updatedAt, payload, view, selection,
  }) {
    return query(
      `UPDATE app_jobs SET
         email=$3, status=$4, created_at=$5, updated_at=$6,
         payload=$7, view=$8, selection=$9
       WHERE id=$1 AND scope=$2`,
      [String(id), String(scope), String(email), String(status || "queued"),
        createdAt, updatedAt, payload, JSON.stringify(view), JSON.stringify(selection)],
    );
  }

  async function insert({
    id, scope, email, status, createdAt, updatedAt, payload, view, selection,
    credentials = null,
  }) {
    await database.transaction(async ({ query: tx }) => {
      await tx(
        `INSERT INTO app_jobs
           (id,scope,email,status,created_at,updated_at,payload,view,selection)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [String(id), String(scope), String(email), String(status || "queued"),
          createdAt, updatedAt, payload, JSON.stringify(view), JSON.stringify(selection)],
      );
      if (credentials?.sealed) {
        await upsertCredentialsWith(tx, scope, email, credentials.sealed);
      }
    });
  }

  async function upsertCredentialsWith(query, scope, email, sealed) {
    await query(
      `INSERT INTO app_credentials(scope,email,sealed,updated_at)
         VALUES ($1,$2,$3,$4)
       ON CONFLICT (scope,email) DO UPDATE
         SET sealed=EXCLUDED.sealed, updated_at=EXCLUDED.updated_at`,
      [String(scope), String(email), sealed, dateValue(now())],
    );
  }

  async function saveCredentials(scope, email, sealed) {
    await upsertCredentialsWith(database.query.bind(database), scope, email, sealed);
  }

  async function loadCredentials(scope, email) {
    const result = await database.query(
      "SELECT sealed FROM app_credentials WHERE scope=$1 AND email=$2",
      [String(scope), String(email)],
    );
    return result.rowCount ? result.rows[0].sealed : null;
  }

  async function deleteCredentials(scope, email) {
    return database.query(
      "DELETE FROM app_credentials WHERE scope=$1 AND email=$2",
      [String(scope), String(email)],
    );
  }

  async function get(id, scope) {
    const params = [String(id)];
    const filters = ["id=$1"];
    if (scope !== "*") {
      params.push(String(scope));
      filters.push("scope=$2");
    }
    const result = await database.query(
      `SELECT * FROM app_jobs WHERE ${filters.join(" AND ")}`,
      params,
    );
    return normalizeRow(result.rows[0]);
  }

  async function find(scope, email) {
    const result = await database.query(
      `SELECT * FROM app_jobs
        WHERE scope=$1 AND email=$2
        ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [String(scope), String(email)],
    );
    return normalizeRow(result.rows[0]);
  }

  function filterClause(scope, emails) {
    const params = [];
    const filters = [];
    if (scope !== "*") {
      params.push(String(scope));
      filters.push("scope=$1");
    }
    if (emails?.length) {
      const placeholders = listParameters(emails, params);
      filters.push(`email IN (${placeholders})`);
    }
    return {
      where: filters.length ? filters.join(" AND ") : "1=1",
      params,
    };
  }

  async function summary(where, params) {
    const result = await database.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status NOT IN (${ACTIVE_EXCLUDED_STATUSES.map((status) => `'${status}'`).join(",")})
             THEN 1 ELSE 0 END) AS active,
         SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued,
         SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed
       FROM app_jobs WHERE ${where}`,
      params,
    );
    const row = result.rows[0] || {};
    return {
      total: Number(row.total || 0),
      active: Number(row.active || 0),
      queued: Number(row.queued || 0),
      completed: Number(row.completed || 0),
    };
  }

  async function pageRows(where, params, page, pageSize) {
    const offset = (page - 1) * pageSize;
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const result = await database.query(
      `SELECT id,scope,email,status,created_at,updated_at,view,
         COUNT(*) OVER () AS total_count,
         COUNT(*) FILTER (
           WHERE status NOT IN (${ACTIVE_EXCLUDED_STATUSES.map((status) => `'${status}'`).join(",")})
         ) OVER () AS active_count,
         COUNT(*) FILTER (WHERE status='queued') OVER () AS queued_count,
         COUNT(*) FILTER (WHERE status='completed') OVER () AS completed_count
         FROM app_jobs
        WHERE ${where}
        ORDER BY updated_at DESC, id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, pageSize, offset],
    );
    return result.rows.map(normalizeRow);
  }

  async function query(scope, requestedPage = 1, emails = null) {
    const pageSize = 20;
    const requested = Math.max(1, Number.parseInt(requestedPage, 10) || 1);
    const normalizedEmails = emails?.length ? [...new Set(emails.map(String))] : null;
    const { where, params } = filterClause(scope, normalizedEmails);
    let rows = await pageRows(where, params, requested, pageSize);
    const stats = rows[0] ? {
      total: Number(rows[0].total_count || 0),
      active: Number(rows[0].active_count || 0),
      queued: Number(rows[0].queued_count || 0),
      completed: Number(rows[0].completed_count || 0),
    } : await summary(where, params);
    const totalPages = Math.max(1, Math.ceil(stats.total / pageSize));
    const page = Math.min(requested, totalPages);
    if (!rows.length && page !== requested) {
      rows = await pageRows(where, params, page, pageSize);
    }
    return {
      rows,
      pagination: { page, pageSize, total: stats.total, totalPages },
      stats: {
        active: stats.active,
        queued: stats.queued,
        completed: stats.completed,
      },
    };
  }

  async function selection(scope, cursor = null, emails = null) {
    const offset = decodeCursor(cursor);
    const normalizedEmails = emails?.length ? [...new Set(emails.map(String))] : null;
    const { where, params } = filterClause(scope, normalizedEmails);
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const result = await database.query(
      `SELECT id,scope,email,status,created_at,updated_at,view
         FROM app_jobs WHERE ${where}
        ORDER BY updated_at DESC, id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, 200, offset],
    );
    return {
      rows: result.rows.map(normalizeRow),
      nextCursor: result.rowCount === 200 ? encodeCursor(offset + 200) : null,
    };
  }

  async function remove(ids, scope) {
    const unique = [...new Set((ids || []).map(String))];
    if (!unique.length) return 0;
    return database.transaction(async ({ query: tx }) => {
      const params = [];
      const filters = [];
      if (scope !== "*") {
        params.push(String(scope));
        filters.push("scope=$1");
      }
      filters.push(`id IN (${listParameters(unique, params)})`);
      const where = filters.join(" AND ");
      const rows = await tx(`SELECT id,email,scope FROM app_jobs WHERE ${where}`, params);
      await tx(`DELETE FROM app_jobs WHERE ${where}`, params);
      for (const row of rows.rows) {
        await tx(
          "DELETE FROM app_credentials WHERE scope=$1 AND email=$2",
          [row.scope, row.email],
        );
      }
      return rows.rowCount;
    });
  }

  async function restore() {
    const result = await database.query(
      `SELECT * FROM app_jobs
        WHERE status NOT IN (${TERMINAL_STATUSES.map((status) => `'${status}'`).join(",")})
        ORDER BY created_at ASC`,
    );
    return result.rows.map(normalizeRow);
  }

  return Object.freeze({
    saveMetadata,
    insert,
    loadCredentials,
    saveCredentials,
    deleteCredentials,
    get,
    find,
    query,
    selection,
    remove,
    restore,
  });
}

function normalizeRow(row) {
  if (!row) return null;
  return {
    ...row,
    payload: jsonValue(row.payload) ?? null,
    view: jsonValue(row.view) || {},
    selection: jsonValue(row.selection) || {},
    created_at: dateValue(row.created_at),
    updated_at: dateValue(row.updated_at),
  };
}

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  if (!cursor) return 0;
  try {
    const value = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    return Math.max(0, Number(value.offset) || 0);
  } catch {
    return 0;
  }
}
