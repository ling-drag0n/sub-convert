import React, { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { AdminJobsPanel } from "./admin-jobs.jsx";
import { adminDateRange } from "./admin-date-range.mjs";
import { Pagination } from "../ui/Pagination.jsx";
import { Feedback } from "../ui/Feedback.jsx";

const AUDIT_ACTIONS = [
  "settings.update",
  "key.create",
  "key.update",
  "key.rotate",
  "key.revoke",
  "key.delete",
];

function AuditPanel({ audit, onRefreshAudit }) {
  const [page, setPage] = useState(audit?.pagination?.page || 1);
  const [pageSize, setPageSize] = useState(audit?.pagination?.pageSize || 20);
  const [actionInput, setActionInput] = useState("");
  const [fromInput, setFromInput] = useState("");
  const [toInput, setToInput] = useState("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [queryReady, setQueryReady] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const range = adminDateRange(from, to);
    setRefreshing(true);
    setError("");
    void Promise.resolve(onRefreshAudit(page, {
      signal: controller.signal,
      pageSize,
      action,
      from: range.from,
      to: range.to,
    }))
      .then((data) => {
        if (controller.signal.aborted || !data) return;
        setQueryReady(true);
        if (data.pagination.page !== page) {
          setPage(data.pagination.page);
        }
      })
      .catch((requestError) => {
        if (!controller.signal.aborted && requestError?.name !== "AbortError") {
          setError(requestError instanceof Error ? requestError.message : String(requestError));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRefreshing(false);
      });
    return () => controller.abort();
  }, [action, from, onRefreshAudit, page, pageSize, revision, to]);

  function submitFilters(event) {
    event.preventDefault();
    setQueryReady(false);
    setAction(actionInput.trim());
    setFrom(fromInput);
    setTo(toInput);
    setPage(1);
    setRevision((value) => value + 1);
  }

  function clearFilters() {
    setQueryReady(false);
    setActionInput("");
    setFromInput("");
    setToInput("");
    setAction("");
    setFrom("");
    setTo("");
    setPage(1);
    setRevision((value) => value + 1);
  }

  const entries = queryReady && Array.isArray(audit?.entries) ? audit.entries : [];
  const pagination = queryReady ? audit?.pagination : {
    page: 1, pageSize, total: 0, totalPages: 1,
  };

  return (
    <section className="admin-card admin-operations-panel" aria-label="管理记录">
      <div className="admin-card-heading">
        <div>
          <p className="admin-kicker">AUDIT LOG</p>
          <h2>管理记录</h2>
          <p className="admin-muted">服务端分页记录管理员操作，不在浏览器加载全部历史。</p>
        </div>
        <button type="button" className="admin-icon-button" disabled={refreshing}
          onClick={() => setRevision((value) => value + 1)}>
          <RefreshCw size={14} aria-hidden="true" />{refreshing ? "正在刷新" : "刷新"}
        </button>
      </div>

      <form className="admin-jobs-toolbar admin-audit-toolbar" onSubmit={submitFilters}>
        <label className="admin-job-search">
          <span>操作类型</span>
          <input type="search" list="admin-audit-actions" value={actionInput}
            onChange={(event) => setActionInput(event.target.value)}
            placeholder="例如 settings.update" />
          <datalist id="admin-audit-actions">
            {AUDIT_ACTIONS.map((item) => <option key={item} value={item} />)}
          </datalist>
        </label>
        <label className="admin-job-search admin-date-filter">
          <span>开始日期</span>
          <input type="date" value={fromInput} max={toInput || undefined}
            onChange={(event) => setFromInput(event.target.value)} />
        </label>
        <label className="admin-job-search admin-date-filter">
          <span>结束日期</span>
          <input type="date" value={toInput} min={fromInput || undefined}
            onChange={(event) => setToInput(event.target.value)} />
        </label>
        <button type="submit" className="admin-icon-button">筛选</button>
        {(action || from || to) && (
          <button type="button" className="admin-icon-button" onClick={clearFilters}>清除筛选</button>
        )}
      </form>

      <Feedback message={error} onClose={() => setError("")} />

      {entries.length ? (
        <div className="admin-audit-list" aria-busy={refreshing}>
          {entries.map((entry) => (
            <div className="admin-audit-row" key={entry.id}>
              <strong>{entry.action}</strong>
              <span>{entry.at ? new Date(entry.at).toLocaleString() : ""}</span>
              <details className="admin-audit-detail">
                <summary>查看操作详情</summary>
                <pre>{typeof entry.detail === "string"
                  ? entry.detail : JSON.stringify(entry.detail || {}, null, 2)}</pre>
              </details>
            </div>
          ))}
        </div>
      ) : (
        <div className="admin-empty" role="status">
          {refreshing ? "正在读取管理记录…"
            : !queryReady ? "查询失败，请调整条件或点击刷新重试。"
            : "当前筛选没有管理记录。"}
        </div>
      )}

      <Pagination
        pagination={pagination}
        busy={refreshing || !queryReady}
        label="管理记录分页"
        onPageChange={(nextPage) => {
          if (nextPage === page) return;
          setQueryReady(false);
          setPage(nextPage);
        }}
        onPageSizeChange={(nextPageSize) => {
          setQueryReady(false);
          setPageSize(nextPageSize);
          setPage(1);
        }}
      />
    </section>
  );
}

export function OperationsPanel({
  panel = "jobs",
  audit,
  onRefreshAudit,
  ...jobProps
}) {
  if (panel === "audit") {
    return <AuditPanel audit={audit} onRefreshAudit={onRefreshAudit} />;
  }
  if (panel === "all") {
    return (
      <div className="admin-operations-grid">
        <AdminJobsPanel {...jobProps} />
        <AuditPanel audit={audit} onRefreshAudit={onRefreshAudit} />
      </div>
    );
  }
  return <AdminJobsPanel {...jobProps} />;
}
