import React from "react";
import { Plus, RefreshCw } from "lucide-react";
import { Feedback } from "../ui/Feedback.jsx";
import { Pagination } from "../ui/Pagination.jsx";
import { AdminJobEditor } from "./admin-job-editor.jsx";
import { AdminJobFilters } from "./admin-job-filters.jsx";
import { AdminJobBatchBar } from "./admin-job-batch-bar.jsx";
import { AdminJobRow } from "./admin-job-row.jsx";
import { useAdminJobs } from "./use-admin-jobs.mjs";

export function AdminJobsPanel({ jobs, keys = [], onRefresh, onNotice, proxyAvailable }) {
  const model = useAdminJobs({ jobs, onRefresh, onNotice });
  const busy = model.commandBusy;
  return (
    <section className="admin-card admin-operations-panel" aria-label="全局任务管理">
      <div className="admin-card-heading admin-jobs-heading">
        <div>
          <h2>全局任务</h2>
          <p className="admin-muted">筛选范围内分页查看；勾选任务后批量处理，日志按需展开。</p>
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
      <AdminJobFilters draft={model.draft} keys={keys} onChange={model.updateDraft}
        onSubmit={model.submitFilters} onClear={model.clearFilters} busy={busy}
        active={model.filterCount > 0 || Object.values(model.draft).some(Boolean)} />
      <p className="admin-muted admin-job-selection-hint">
        可跨页勾选，最多 500 条；更改筛选并提交后会清空原选择。
      </p>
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
        <label className="admin-job-select-all">
          <input ref={model.selectPageRef} type="checkbox" checked={model.allCurrentSelected}
            disabled={!model.queryReady || busy || !model.items.length}
            onChange={model.toggleCurrentPage} aria-label="选择当前页任务" />
          <span>选择当前页</span>
        </label>
        <span className="admin-job-list-meta">
          {model.selected.size ? `已选 ${model.selected.size} 条` : "支持跨页选择"}
          {model.refreshing && <span className="admin-job-refreshing" aria-live="polite">正在同步…</span>}
        </span>
      </div>
      {model.items.length ? (
        <div className="admin-job-list">
          {model.items.map((job) => (
            <AdminJobRow key={job.id} job={job} selected={model.selected.has(job.id)}
              expanded={model.expandedId === job.id} busy={busy} processing={model.busyId === job.id}
              onSelect={model.toggleSelection}
              onToggleExpanded={(id) => model.setExpandedId((current) => current === id ? null : id)}
              onAction={model.runSingleAction} onEdit={(item) => model.setEditor({ job: item })} />
          ))}
        </div>
      ) : (
        <div className="admin-empty" role="status">
          {model.queryLoading || !jobs ? "正在读取任务…"
            : model.queryError ? "查询失败，请调整条件或点击刷新重试。"
            : model.filterCount ? "当前筛选没有匹配的任务。"
            : "当前没有任务记录，可新建授权任务。"}
        </div>
      )}
      <Pagination pagination={model.pagination} busy={!model.queryReady || busy}
        label="全局任务分页" onPageChange={model.changePage} onPageSizeChange={model.changePageSize} />
      {model.editor && (
        <AdminJobEditor job={model.editor.job} proxyAvailable={proxyAvailable}
          onClose={() => model.setEditor(null)} onSaved={model.saved} />
      )}
    </section>
  );
}
