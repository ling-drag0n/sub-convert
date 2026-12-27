import React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Plus, RefreshCw } from "lucide-react";
import { Feedback } from "../ui/Feedback.jsx";
import { Pagination } from "../ui/Pagination.jsx";
import { AdminJobEditor } from "./admin-job-editor.jsx";
import { AdminJobFilters } from "./admin-job-filters.jsx";
import { AdminJobBatchBar } from "./admin-job-batch-bar.jsx";
import { AdminJobRow } from "./admin-job-row.jsx";
import { useAdminJobs } from "./use-admin-jobs.mjs";

const COLUMNS = [
  ["email", "账号"], ["source", "所属来源"], ["status", "状态"], ["prompt", "当前进度"],
];
const SORT_LABELS = Object.fromEntries([...COLUMNS, ["createdAt", "创建时间"], ["lastOperationAt", "最近操作"]]);
const ariaSort = (direction) => direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined;

function SortButton({ field, label, sort, busy, onSort }) {
  const direction = sort?.sortBy === field ? sort.sortDir : undefined;
  const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ArrowUpDown;
  const title = !direction ? `按${label}升序排列`
    : direction === "asc" ? `按${label}降序排列` : "恢复默认排序（最近更新优先）";
  return (
    <button type="button" className={`admin-job-sort${direction ? " is-active" : ""}`}
      title={title} disabled={busy} onClick={() => onSort(field)}>
      {label}<Icon size={13} aria-hidden="true" />
    </button>
  );
}

export function AdminJobsPanel({ jobs, keys = [], onRefresh, onNotice, proxyAvailable }) {
  const model = useAdminJobs({ jobs, onRefresh, onNotice });
  const busy = model.commandBusy;
  const ownerNames = new Map(keys.map((item) => [`key:${item.id}`, item.name]));
  return (
    <section className="admin-card admin-operations-panel admin-jobs-panel" aria-label="全局任务管理">
      <div className="admin-card-heading admin-jobs-heading">
        <div>
          <h2>全局任务</h2>
          <p className="admin-muted">跨工作区统一查看，详情与协议日志按需展开。</p>
        </div>
        <div className="admin-jobs-heading-actions">
          <button type="button" className="admin-icon-button" disabled={model.refreshing || busy}
            onClick={model.refresh}>
            <RefreshCw size={14} aria-hidden="true" />{model.refreshing ? "正在刷新" : "刷新"}
          </button>
          <button type="button" className="admin-button admin-button-primary" disabled={busy}
            onClick={() => model.setEditor({})}>
            <Plus size={15} aria-hidden="true" />新建任务
          </button>
        </div>
      </div>
      <div className="admin-jobs-summary" aria-label="任务统计">
        <span>筛选内 <strong>{model.pagination.total || 0}</strong> 条</span>
        <span>运行中 <strong>{jobs?.stats?.active || 0}</strong></span>
        <span>排队 <strong>{jobs?.stats?.queued || 0}</strong></span>
        <span>已完成 <strong>{jobs?.stats?.completed || 0}</strong></span>
        <span className="admin-job-list-meta" aria-live="polite">
          {model.refreshing ? "正在同步…" : "每 3 秒自动同步"}
        </span>
      </div>
      <AdminJobFilters draft={model.draft} keys={keys} onChange={model.updateDraft}
        onSubmit={model.submitFilters} onClear={model.clearFilters} busy={busy}
        active={model.filterCount > 0 || Object.values(model.draft).some(Boolean)} />
      <AdminJobBatchBar count={model.selected.size} busy={busy || !model.queryReady}
        onAction={model.runBatchAction} onDownload={model.downloadSelected}
        onClear={model.clearSelection} />
      <Feedback message={model.queryError} />
      <Feedback message={model.commandError} onClose={() => model.setCommandError("")} />
      {model.failures.length > 0 && (
        <section className="admin-batch-failures" aria-label="批量操作失败明细">
          <div className="admin-card-heading">
            <strong>{model.failures.length} 条未完成，已保留选择</strong>
            <button type="button" className="admin-icon-button"
              onClick={() => model.setFailures([])}>收起失败明细</button>
          </div>
          <ul>{model.failures.map((item) => (
            <li key={item.id}><strong>{item.label}</strong><span>{item.error}</span></li>
          ))}</ul>
        </section>
      )}
      <div className="admin-job-list-header">
        <span>可跨页勾选，最多 500 条；提交筛选会清空选择。</span>
        <span className="admin-job-list-meta">
          {model.selected.size ? `已选 ${model.selected.size} 条`
            : model.sort ? `${SORT_LABELS[model.sort.sortBy]}${model.sort.sortDir === "asc" ? "升序" : "降序"}`
            : "最近更新优先 · 点击表头排序"}
        </span>
      </div>
      <div className="admin-job-list admin-job-table-scroll" role="region" aria-label="全局任务表格滚动区" tabIndex={0}>
        <table className="admin-jobs-table" aria-label="全局任务表格" aria-busy={model.queryLoading}>
          <thead>
            <tr>
              <th scope="col" className="admin-job-checkbox-cell">
                <input ref={model.selectPageRef} type="checkbox" checked={model.allCurrentSelected}
                  disabled={!model.queryReady || busy || !model.items.length}
                  onChange={model.toggleCurrentPage} aria-label="选择当前页任务" />
              </th>
              {COLUMNS.map(([field, label]) => (
                <th key={field} scope="col" aria-sort={ariaSort(model.sort?.sortBy === field ? model.sort.sortDir : undefined)}>
                  <SortButton field={field} label={label} sort={model.sort} busy={busy} onSort={model.toggleSort} />
                </th>
              ))}
              <th scope="col" aria-label="时间" className="admin-job-time-heading"
                aria-sort={ariaSort(["createdAt", "lastOperationAt"].includes(model.sort?.sortBy) ? model.sort.sortDir : undefined)}>
                <SortButton field="createdAt" label="创建时间" sort={model.sort} busy={busy} onSort={model.toggleSort} />
                <SortButton field="lastOperationAt" label="最近操作" sort={model.sort} busy={busy} onSort={model.toggleSort} />
              </th>
              <th scope="col" className="admin-job-action-heading">操作</th>
            </tr>
          </thead>
          {model.items.length ? model.items.map((job) => (
            <AdminJobRow key={job.id} job={job} selected={model.selected.has(job.id)}
              ownerName={ownerNames.get(job.scope)}
              expanded={model.expandedId === job.id} busy={busy} processing={model.busyId === job.id}
              onSelect={model.toggleSelection}
              onToggleExpanded={(id) => model.setExpandedId((current) => current === id ? null : id)}
              onAction={model.runSingleAction} onEdit={(item) => model.setEditor({ job: item })} />
          )) : <tbody><tr><td colSpan={7}>
            <div className="admin-empty" role="status">
              {model.queryLoading || !jobs ? "正在读取任务…"
                : model.queryError ? "查询失败，请调整条件或点击刷新重试。"
                : model.filterCount ? "当前筛选没有匹配的任务。"
                : "当前没有任务记录，可新建授权任务。"}
            </div>
          </td></tr></tbody>}
        </table>
      </div>
      <Pagination pagination={model.pagination} busy={!model.queryReady || busy}
        label="全局任务分页" onPageChange={model.changePage} onPageSizeChange={model.changePageSize} />
      {model.editor && (
        <AdminJobEditor job={model.editor.job} proxyAvailable={proxyAvailable}
          onClose={() => model.setEditor(null)} onSaved={model.saved} />
      )}
    </section>
  );
}
