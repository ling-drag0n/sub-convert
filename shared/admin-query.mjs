export const ADMIN_PAGE_SIZES = Object.freeze([20, 50, 100]);
export const MAX_ADMIN_SELECTION = 500;
export const ADMIN_JOB_STATUS_FILTERS = Object.freeze([
  { value: "", label: "全部状态" },
  { value: "active", label: "执行中 / 等待验证" },
  { value: "queued", label: "排队中" },
  { value: "completed", label: "已完成" },
  { value: "failed", label: "失败" },
  { value: "canceled", label: "已取消" },
  { value: "reauth_required", label: "需要重新授权" },
  { value: "resume_available", label: "可继续流程" },
]);
export const ADMIN_JOB_BATCH_ACTIONS = Object.freeze([
  "cancel", "retry", "relogin", "clear-logs", "delete",
]);
export const ADMIN_JOB_SORT_FIELDS = Object.freeze([
  "email", "source", "status", "prompt", "createdAt", "lastOperationAt",
]);

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function text(value, limit, label) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.trim().length > limit) {
    throw invalid(`${label}格式错误`);
  }
  return value.trim();
}

function pageOptions(input) {
  const page = input.page === undefined || input.page === "" ? 1 : Number(input.page);
  const pageSize = input.pageSize === undefined || input.pageSize === "" ? 20 : Number(input.pageSize);
  if (!Number.isSafeInteger(page) || page < 1) throw invalid("页码必须为正整数");
  if (!ADMIN_PAGE_SIZES.includes(pageSize)) throw invalid("每页数量必须为 20、50 或 100");
  return { page, pageSize };
}

function dateRange(fromValue, toValue) {
  function timestamp(value) {
    if (!value) return "";
    const raw = text(value, 40, "时间");
    const time = Date.parse(raw);
    if (!Number.isFinite(time)) throw invalid("时间格式错误");
    return new Date(time).toISOString();
  }
  const from = timestamp(fromValue);
  const to = timestamp(toValue);
  if (from && to && from >= to) throw invalid("结束时间必须晚于开始时间");
  return { from, to };
}

export function normalizeAdminJobQuery(input = {}) {
  const status = text(input.status, 40, "任务状态");
  if (!ADMIN_JOB_STATUS_FILTERS.some((item) => item.value === status)) {
    throw invalid("任务状态筛选无效");
  }
  const scopeType = text(input.scopeType, 20, "工作区类型");
  if (!["", "admin", "key", "guest"].includes(scopeType)) throw invalid("工作区类型筛选无效");
  const scope = text(input.scope, 200, "工作区");
  if (scope === "*") throw invalid("请选择具体工作区");
  const email = text(input.email, 254, "邮箱").toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid("筛选邮箱格式错误");
  const { from, to } = dateRange(input.createdFrom, input.createdTo);
  const sortBy = text(input.sortBy, 40, "排序字段");
  const sortDir = text(input.sortDir, 10, "排序方向");
  if (Boolean(sortBy) !== Boolean(sortDir)
    || (sortBy && !ADMIN_JOB_SORT_FIELDS.includes(sortBy))
    || (sortDir && !["asc", "desc"].includes(sortDir))) {
    throw invalid("任务排序字段或方向无效");
  }
  return {
    ...pageOptions(input),
    search: text(input.search, 254, "邮箱搜索").toLowerCase(),
    email, status, scopeType, scope,
    createdFrom: from, createdTo: to,
    ...(sortBy ? { sortBy, sortDir } : {}),
  };
}

export function normalizeAdminAuditQuery(input = {}) {
  const { from, to } = dateRange(input.from, input.to);
  return {
    ...pageOptions(input),
    action: text(input.action, 100, "操作类型"),
    from, to,
  };
}
