import { useEffect, useRef, useState } from "react";
import { consoleFetch, consoleJson } from "../api/console-client.mjs";
import { saveDownloadResponse } from "../authorization-console/adapters/downloads.mjs";
import { useRequestRegistry } from "../authorization-console/hooks/use-request-registry.mjs";
import { ADMIN_JOB_SORT_FIELDS, MAX_ADMIN_SELECTION } from "../../../shared/admin-query.mjs";
import { adminDateRange } from "./admin-date-range.mjs";

const EMPTY_FILTERS = Object.freeze({
  search: "", status: "", scopeType: "", scope: "", createdFrom: "", createdTo: "",
});
const ACTION_LABELS = {
  cancel: "已取消任务", retry: "已提交重试", relogin: "已提交重新登录",
  "clear-logs": "已清空日志", delete: "已删除任务",
};
const message = (error) => error instanceof Error ? error.message : String(error);

export function useAdminJobs({ jobs, onRefresh, onNotice }) {
  const [page, setPage] = useState(jobs?.pagination?.page || 1);
  const [pageSize, setPageSize] = useState(jobs?.pagination?.pageSize || 20);
  const [draft, setDraft] = useState(EMPTY_FILTERS);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [sort, setSort] = useState(null);
  const [selected, setSelected] = useState(() => new Map());
  const [expandedId, setExpandedId] = useState(null);
  const [editor, setEditor] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [queryReady, setQueryReady] = useState(false);
  const [queryError, setQueryError] = useState("");
  const [commandError, setCommandError] = useState("");
  const [failures, setFailures] = useState([]);
  const [busyId, setBusyId] = useState("");
  const [revision, setRevision] = useState(0);
  const selectPageRef = useRef(null);
  const request = useRequestRegistry();
  const items = queryReady ? jobs?.jobs || [] : [];
  const currentIds = items.map((job) => job.id);
  const selectedCount = currentIds.filter((id) => selected.has(id)).length;
  const allCurrentSelected = currentIds.length > 0 && selectedCount === currentIds.length;
  const commandBusy = Boolean(busyId);
  const queryLoading = refreshing && !queryReady;
  const filterCount = Object.values(filters).filter(Boolean).length;
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    if (selectPageRef.current) {
      selectPageRef.current.indeterminate = selectedCount > 0 && !allCurrentSelected;
    }
  }, [selectedCount, allCurrentSelected]);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      setRefreshing(true);
      try {
        const data = await onRefresh(page, { ...filters, ...sort, pageSize, signal: controller.signal });
        if (controller.signal.aborted || !data) return;
        setPage(data.pagination.page);
        setQueryReady(true);
        setQueryError("");
      } catch (error) {
        if (!controller.signal.aborted && error.name !== "AbortError") setQueryError(message(error));
      } finally {
        if (!controller.signal.aborted) {
          setRefreshing(false);
          timer = globalThis.setTimeout(load, 3_000);
        }
      }
    }
    void load();
    return () => { controller.abort(); globalThis.clearTimeout(timer); };
  }, [filters, page, pageSize, sort, onRefresh, revision]);

  function changeQuery(update) {
    setQueryReady(false);
    setExpandedId(null);
    setQueryError("");
    update();
  }
  function submitFilters() {
    const range = adminDateRange(draft.createdFrom, draft.createdTo);
    changeQuery(() => {
      setFilters({
        ...draft, search: draft.search.trim().toLowerCase(),
        createdFrom: range.from, createdTo: range.to,
      });
      setPage(1);
      setSelected(new Map());
      setFailures([]);
      refresh();
    });
  }
  function clearFilters() {
    changeQuery(() => {
      setDraft(EMPTY_FILTERS);
      setFilters(EMPTY_FILTERS);
      setPage(1);
      setSelected(new Map());
      setFailures([]);
      refresh();
    });
  }
  function changePage(next) {
    if (next !== page) changeQuery(() => setPage(next));
  }
  function changePageSize(next) {
    if (next !== pageSize) changeQuery(() => { setPageSize(next); setPage(1); });
  }
  function toggleSort(sortBy) {
    if (commandBusy || !ADMIN_JOB_SORT_FIELDS.includes(sortBy)) return;
    changeQuery(() => {
      setSort((current) => {
        if (current?.sortBy !== sortBy) return { sortBy, sortDir: "asc" };
        return current.sortDir === "asc" ? { sortBy, sortDir: "desc" } : null;
      });
      setPage(1);
    });
  }
  function toggleSelection(id) {
    if (!queryReady || commandBusy) return;
    const next = new Map(selected);
    if (next.has(id)) next.delete(id);
    else if (next.size < MAX_ADMIN_SELECTION) next.set(id, items.find((job) => job.id === id));
    else { setCommandError(`最多同时选择 ${MAX_ADMIN_SELECTION} 条任务`); return; }
    setSelected(next);
  }
  function toggleCurrentPage() {
    if (!queryReady || commandBusy) return;
    const next = new Map(selected);
    if (allCurrentSelected) currentIds.forEach((id) => next.delete(id));
    else {
      for (const job of items) {
        if (next.size >= MAX_ADMIN_SELECTION && !next.has(job.id)) continue;
        next.set(job.id, job);
      }
      if (items.some((job) => !next.has(job.id))) {
        setCommandError(`最多同时选择 ${MAX_ADMIN_SELECTION} 条任务，已选择可加入的账号`);
      }
    }
    setSelected(next);
  }

  async function command(id, operation, onSuccess, shouldRefresh = true) {
    const controller = request.start("admin-job-command");
    if (!controller) return;
    setBusyId(id);
    setCommandError("");
    try {
      const result = await operation(controller.signal);
      if (!request.isCurrent("admin-job-command", controller)) return;
      onSuccess(result);
      if (shouldRefresh) refresh();
    } catch (error) {
      if (request.isCurrent("admin-job-command", controller) && error.name !== "AbortError") {
        setCommandError(message(error));
      }
    } finally {
      if (request.isCurrent("admin-job-command", controller)) setBusyId("");
      request.finish("admin-job-command", controller);
    }
  }
  function runBatchAction(action) {
    const ids = [...selected.keys()];
    if (!ids.length || commandBusy) return;
    const confirmations = {
      delete: `确定删除已选择的 ${ids.length} 条任务吗？会同时清理服务端日志、凭据和授权文件。`,
      relogin: `确定让已选择的 ${ids.length} 个任务重新登录并授权吗？`,
      "clear-logs": `确定清空已选择的 ${ids.length} 条任务日志吗？`,
      cancel: `确定取消已选择的 ${ids.length} 条任务吗？`,
    };
    if (confirmations[action] && !globalThis.confirm(confirmations[action])) return;
    return command("batch", (signal) => consoleJson("/api/admin/jobs/bulk", {
      method: "POST", ensureSession: false, signal, body: JSON.stringify({ action, ids }),
    }), (result) => {
      const failed = result.results.filter((item) => !item.ok);
      const failedIds = new Set(failed.map((item) => item.id));
      setFailures(failed.map((item) => ({
        ...item, label: selected.get(item.id)?.email || item.id,
      })));
      setSelected((current) => new Map([...current].filter(([id]) => failedIds.has(id))));
      if (action === "delete") {
        const removed = new Set(result.results.filter((item) => item.ok).map((item) => item.id));
        setExpandedId((current) => removed.has(current) ? null : current);
      } else if (action === "clear-logs") {
        const cleared = new Set(result.results.filter((item) => item.ok).map((item) => item.id));
        setExpandedId((current) => cleared.has(current) ? null : current);
      }
      onNotice(result.failed
        ? `${ACTION_LABELS[action]} ${result.succeeded} 条，${result.failed} 条失败`
        : `${ACTION_LABELS[action]}（${result.succeeded} 条）`, result.failed ? "warning" : "ok");
    });
  }
  function downloadSelected() {
    if (!selected.size || commandBusy) return;
    // 跨页摘要会过期；由服务端按当前结果筛选，不在前端缓存可下载资格。
    return command("download", async (signal) => {
      const response = await consoleFetch("/api/jobs/download-batch", {
        method: "POST", ensureSession: false, signal,
        body: JSON.stringify({ ids: [...selected.keys()] }),
      });
      await saveDownloadResponse(response, "sub-convert-jobs.json");
    }, () => onNotice("已导出所选任务中的可用授权结果"), false);
  }
  function runSingleAction(job, action) {
    if (commandBusy || !queryReady) return;
    const confirmation = action === "delete"
      ? `确定删除任务「${job.email}」吗？会同时清理服务端日志、凭据和授权文件。`
      : action === "relogin" ? `确定让「${job.email}」重新登录并授权吗？` : "";
    if (confirmation && !globalThis.confirm(confirmation)) return;
    return command(job.id, async (signal) => {
      if (action === "download") {
        const response = await consoleFetch(`/api/jobs/${job.id}/download`, { ensureSession: false, signal });
        await saveDownloadResponse(response, `${job.email}.json`);
      } else if (action === "delete") {
        await consoleJson("/api/jobs/delete-batch", {
          method: "POST", ensureSession: false, signal, body: JSON.stringify({ ids: [job.id] }),
        });
      } else {
        await consoleJson(`/api/jobs/${job.id}/${action}`, {
          method: "POST", ensureSession: false, signal, body: "{}",
        });
      }
    }, () => {
      if (action === "delete") {
        setExpandedId((current) => current === job.id ? null : current);
        setSelected((current) => { const next = new Map(current); next.delete(job.id); return next; });
      }
      onNotice(action === "download" ? "已导出授权结果" : ACTION_LABELS[action]);
    }, action !== "download");
  }
  function saved(data, editing) {
    setEditor(null);
    if (!editing) {
      clearFilters();
      setCommandError("");
    }
    onNotice(editing ? "任务配置已保存，未修改的凭据保持不变"
      : data.created ? "授权任务已创建" : "已复用管理员工作区的同邮箱任务");
    refresh();
  }

  return {
    items, pagination: queryReady ? jobs?.pagination : {
      page: 1, pageSize, total: 0, totalPages: 1,
    }, draft, sort, selected, expandedId, editor,
    refreshing, queryLoading, queryReady, commandBusy, busyId, queryError, commandError,
    failures, filterCount, selectPageRef, allCurrentSelected, refresh,
    setExpandedId, setEditor, setCommandError, setFailures,
    updateDraft: (field, value) => setDraft((current) => ({ ...current, [field]: value })),
    clearSelection: () => { setSelected(new Map()); setFailures([]); },
    submitFilters, clearFilters, changePage, changePageSize, toggleSort, toggleSelection, toggleCurrentPage,
    runBatchAction, downloadSelected, runSingleAction, saved,
  };
}
