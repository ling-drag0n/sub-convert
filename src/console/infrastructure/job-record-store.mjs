import { dateValue, jsonValue, listParameters } from "./database-values.mjs";
import { LEGACY_PROMOTION_COVERAGE, normalizePromotionFilters } from "../../../shared/promotion-contract.mjs";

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

  const sortColumns = new Map([
    ["email", "email"],
    ["source", `CASE
      WHEN scope LIKE 'admin:%' THEN '管理员'
      WHEN scope LIKE 'guest:%' THEN '访客'
      WHEN scope LIKE 'key:%' THEN COALESCE(
        (SELECT NULLIF(name, '') FROM access_keys WHERE id=SUBSTR(app_jobs.scope, 5)), 'Key 工作区')
      ELSE 'Key 工作区'
    END`],
    ["status", "status"],
    ["prompt", "COALESCE(view ->> 'prompt', '')"],
    ["createdAt", "created_at"],
    ["lastOperationAt", database.kind === "sqlite"
      ? "COALESCE(NULLIF(view ->> 'lastOperationAt', ''), created_at)"
      : "COALESCE(NULLIF(view ->> 'lastOperationAt', '')::timestamptz, created_at)"],
  ]);

  function orderClause({ sortBy, sortDir, adminSort = false }) {
    if (sortBy === undefined && sortDir === undefined) return "updated_at DESC, id DESC";
    const column = sortBy === "prompt" && adminSort
      ? "COALESCE(NULLIF(view ->> 'lastError', ''), NULLIF(view ->> 'prompt', ''), '')"
      : sortColumns.get(sortBy);
    if (!column || !["asc", "desc"].includes(sortDir)) {
      throw Object.assign(new Error("任务排序字段或方向无效"), { status: 400 });
    }
    // 显式文本排序采用确定性字符顺序，避免 PG 的系统区域设置与 SQLite
    // 默认二进制顺序不同，导致相同筛选在两种后端下出现不同的跨页结果。
    const expression = database.kind === "postgres"
      && ["email", "source", "status", "prompt"].includes(sortBy)
      ? `(${column}) COLLATE "C"` : column;
    const tieBreaker = database.kind === "postgres" ? 'id COLLATE "C" DESC' : "id DESC";
    return `${expression} ${sortDir === "asc" ? "ASC" : "DESC"}, ${tieBreaker}`;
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

  async function snapshots(scope, ids) {
    const params = [scope];
    const result = await database.query(
      `SELECT id,scope,email,payload FROM app_jobs
        WHERE scope=$1 AND id IN (${listParameters(ids, params)})`,
      params,
    );
    return result.rows;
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

  // app_jobs 以 id 为主键，业务层依据加密快照确认 profile；
  // app_credentials 仍以 scope+email 共享账号登录资料，不存 OAuth grant。
  async function findCandidates(scope, email) {
    const result = await database.query(
      `SELECT * FROM app_jobs
        WHERE scope=$1 AND email=$2
        ORDER BY updated_at DESC, id DESC`,
      [String(scope), String(email)],
    );
    return result.rows.map(normalizeRow);
  }

  function baseFilterClause(scope, emails, options = {}) {
    const params = [];
    const filters = [];
    if (scope !== "*") {
      params.push(String(scope));
      filters.push("scope=$1");
    }
    if (scope === "*" && options.scope) {
      params.push(String(options.scope));
      filters.push(`scope=$${params.length}`);
    } else if (scope !== "*" && options.scope && String(options.scope) !== String(scope)) {
      filters.push("1=0");
    }
    if (emails?.length) {
      const placeholders = listParameters(emails, params);
      filters.push(`email IN (${placeholders})`);
    }
    if (options.search) {
      const search = String(options.search).replace(/[\\%_]/g, (value) => `\\${value}`);
      params.push(`%${search}%`);
      filters.push(`email LIKE $${params.length} ESCAPE '\\'`);
    }
    if (options.status === "active") {
      filters.push(`status NOT IN (${ACTIVE_EXCLUDED_STATUSES.map((status) => `'${status}'`).join(",")})`);
    } else if (options.status) {
      params.push(String(options.status));
      filters.push(`status=$${params.length}`);
    }
    if (options.scopeType === "admin") {
      filters.push("scope LIKE 'admin:%'");
    } else if (options.scopeType === "key") {
      filters.push("scope LIKE 'key:%'");
    } else if (options.scopeType === "guest") {
      filters.push("scope LIKE 'guest:%'");
    }
    if (options.createdFrom) {
      params.push(String(options.createdFrom));
      filters.push(`created_at >= $${params.length}`);
    }
    if (options.createdTo) {
      params.push(String(options.createdTo));
      filters.push(`created_at < $${params.length}`);
    }
    return {
      where: filters.length ? filters.join(" AND ") : "1=1",
      params,
    };
  }

  function promotionStatusExpression() {
    const status = "view->'promotion'->>'status'";
    const stale = `view->'promotion'->>'stale'=${database.kind === "sqlite" ? "1" : "'true'"}`;
    const saved = database.kind === "sqlite"
      ? "(view->>'canDownload'=1 OR view->>'resultSaved'=1)"
      : "(view->>'canDownload'='true' OR view->>'resultSaved'='true')";
    const mode = "COALESCE(NULLIF(view->>'resultAuthorizationMode', ''), NULLIF(view->>'authorizationMode', ''), 'oauth')";
    return `CASE
      WHEN ${status}='checking' THEN 'checking'
      WHEN view->'promotion'->>'coverage'='${LEGACY_PROMOTION_COVERAGE}' THEN 'not_checked'
      WHEN ${stale} AND ${status} IN ('eligible', 'none') THEN 'not_checked'
      ELSE COALESCE(NULLIF(${status}, ''), CASE WHEN ${saved} AND ${mode}<>'web'
        THEN 'unsupported' ELSE 'not_checked' END)
    END`;
  }

  function promotionOffersExpression() {
    return database.kind === "sqlite"
      ? "CASE WHEN json_type(view, '$.promotion.offers')='array' THEN json_extract(view, '$.promotion.offers') ELSE '[]' END"
      : "CASE WHEN jsonb_typeof(view->'promotion'->'offers')='array' THEN view->'promotion'->'offers' ELSE '[]'::jsonb END";
  }

  function promotionOfferField(name) {
    // json_each 的字符串条目是原始文本，不应再次按 JSON 解析。
    return database.kind === "sqlite"
      ? `CASE WHEN offer.type='object' THEN json_extract(offer.value, '$.${name}') END`
      : `(offer->>'${name}')`;
  }

  function promotionOfferRows() {
    return database.kind === "sqlite"
      ? `json_each(${promotionOffersExpression()}) AS offer`
      : `jsonb_array_elements(${promotionOffersExpression()}) AS offer`;
  }

  function filterClause(scope, emails, options = {}, { includePromotion = true } = {}) {
    const base = baseFilterClause(scope, emails, options);
    if (!includePromotion) return base;
    const filters = [base.where];
    const params = [...base.params];
    const { promotionStatus, promotionOffer } = normalizePromotionFilters(options);
    if (promotionStatus) {
      params.push(promotionStatus);
      filters.push(`${promotionStatusExpression()}=$${params.length}`);
    }
    if (promotionOffer) {
      if (promotionStatus !== "eligible") filters.push(`${promotionStatusExpression()}='eligible'`);
      params.push(promotionOffer);
      filters.push(`EXISTS (SELECT 1 FROM ${promotionOfferRows()} WHERE ${promotionOfferField("key")}=$${params.length})`);
    }
    return { where: filters.join(" AND "), params };
  }

  async function promotionOptions(where, params) {
    // 轻量单元测试替身可能没有数据库 kind；真实 SQLite/PostgreSQL 才读取 JSON 投影。
    if (!["sqlite", "postgres"].includes(database.kind)) {
      return { offers: [] };
    }

    // 只传回聚合项，不为筛选下拉框把全量账号 view 加载进应用内存。
    const facets = await database.query(
      `WITH eligible AS (
         SELECT id,view FROM app_jobs
          WHERE ${where} AND ${promotionStatusExpression()}='eligible'
       ), offers AS (
         SELECT eligible.id, ${promotionOfferField("key")} AS key,
                ${promotionOfferField("id")} AS campaign_id,
                NULLIF(${promotionOfferField("label")}, '') AS label
           FROM eligible CROSS JOIN ${promotionOfferRows()}
       )
       SELECT key AS value, COALESCE(MIN(NULLIF(label, campaign_id)), MIN(label), MIN(campaign_id)) AS label,
              COUNT(DISTINCT id) AS count
         FROM offers WHERE key IS NOT NULL AND key<>'' GROUP BY key`,
      [...params],
    );
    const offers = facets.rows
      .map(({ value, label, count }) => ({ value: String(value), label: String(label || value), count: Number(count) }))
      .sort((left, right) => left.label.localeCompare(right.label, "zh-CN"));
    return { offers };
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

  async function pageRows(where, params, page, pageSize, order) {
    const offset = (page - 1) * pageSize;
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const result = await database.query(
      `SELECT id,scope,email,status,created_at,updated_at,view
         FROM app_jobs
        WHERE ${where}
        ORDER BY ${order}
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, pageSize, offset],
    );
    return result.rows.map(normalizeRow);
  }

  async function query(scope, requestedPage = 1, emails = null, options = {}) {
    const pageSize = [20, 50, 100].includes(Number(options.pageSize))
      ? Number(options.pageSize) : 20;
    const requested = Math.max(1, Number.parseInt(requestedPage, 10) || 1);
    const normalizedEmails = emails?.length ? [...new Set(emails.map(String))] : null;
    const base = filterClause(scope, normalizedEmails, options, { includePromotion: false });
    const { where, params } = filterClause(scope, normalizedEmails, options);
    const order = orderClause(options);
    const stats = await summary(where, params);
    const totalPages = Math.max(1, Math.ceil(stats.total / pageSize));
    const page = Math.min(requested, totalPages);
    const rows = await pageRows(where, params, page, pageSize, order);
    const facets = options.includePromotionOptions
      ? await promotionOptions(base.where, base.params)
      : { offers: [] };
    return {
      rows,
      pagination: { page, pageSize, total: stats.total, totalPages },
      stats: {
        active: stats.active,
        queued: stats.queued,
        completed: stats.completed,
      },
      promotionOptions: facets,
    };
  }

  async function selection(scope, cursor = null, emails = null, options = {}) {
    const offset = decodeCursor(cursor);
    const normalizedEmails = emails?.length ? [...new Set(emails.map(String))] : null;
    const { where, params } = filterClause(scope, normalizedEmails, options);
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

  async function scanIds(scope, afterId = "") {
    // 后台扫描按不可变主键前进，任务更新时间变化不会造成 OFFSET 分页漂移。
    const result = await database.query(
      `SELECT id,email FROM app_jobs
        WHERE scope=$1 AND id>$2 ORDER BY id ASC LIMIT 200`,
      [String(scope), String(afterId)],
    );
    return result.rows;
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
          `DELETE FROM app_credentials WHERE scope=$1 AND email=$2
             AND NOT EXISTS (SELECT 1 FROM app_jobs WHERE scope=$1 AND email=$2)`,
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
    snapshots,
    find,
    findCandidates,
    query,
    selection,
    scanIds,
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
