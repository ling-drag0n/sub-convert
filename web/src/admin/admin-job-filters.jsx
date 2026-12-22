import React from "react";
import { RotateCcw, Search } from "lucide-react";
import { ADMIN_JOB_STATUS_FILTERS } from "../../../shared/admin-query.mjs";

export function AdminJobFilters({
  draft,
  keys = [],
  onChange,
  onSubmit,
  onClear,
  busy = false,
  active = false,
}) {
  const keyItems = Array.isArray(keys) ? keys : [];
  return (
    <form className="admin-jobs-toolbar admin-job-filters" onSubmit={(event) => {
      event.preventDefault();
      onSubmit();
    }}>
      <label className="admin-job-search">
        <span>邮箱搜索</span>
        <input
          type="search"
          aria-label="按邮箱精确筛选"
          value={draft.search}
          onChange={(event) => onChange("search", event.target.value)}
          placeholder="完整邮箱或片段"
          autoComplete="off"
        />
      </label>
      <label className="admin-job-filter-field">
        <span>任务状态</span>
        <select value={draft.status} onChange={(event) => onChange("status", event.target.value)}>
          {ADMIN_JOB_STATUS_FILTERS.map((item) => (
            <option value={item.value} key={item.value}>{item.label}</option>
          ))}
        </select>
      </label>
      <label className="admin-job-filter-field">
        <span>所属来源</span>
        <select
          value={draft.scope || draft.scopeType}
          onChange={(event) => {
            const value = event.target.value;
            onChange("scope", value.startsWith("key:") ? value : "");
            onChange("scopeType", value.startsWith("key:") ? "" : value);
          }}
        >
          <option value="">全部工作区</option>
          <option value="admin">管理员工作区</option>
          <option value="key">全部 Key 工作区</option>
          <option value="guest">访客工作区</option>
          {keyItems.map((item) => (
            <option key={item.id} value={`key:${item.id}`}>
              {item.name || item.prefix || item.id} · Key
            </option>
          ))}
        </select>
      </label>
      <label className="admin-job-filter-field">
        <span>创建开始</span>
        <input type="date" value={draft.createdFrom} max={draft.createdTo || undefined}
          onChange={(event) => onChange("createdFrom", event.target.value)} />
      </label>
      <label className="admin-job-filter-field">
        <span>创建结束</span>
        <input type="date" value={draft.createdTo} min={draft.createdFrom || undefined}
          onChange={(event) => onChange("createdTo", event.target.value)} />
      </label>
      <div className="admin-job-filter-actions">
        <button type="submit" className="admin-icon-button admin-button-primary" disabled={busy}>
          <Search size={14} aria-hidden="true" />筛选
        </button>
        {active && (
          <button type="button" className="admin-icon-button" disabled={busy} onClick={onClear}>
            <RotateCcw size={14} aria-hidden="true" />清除筛选
          </button>
        )}
      </div>
    </form>
  );
}
