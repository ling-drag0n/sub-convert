import React from "react";
import { ChevronDown, Download, FileText, Pencil, Trash2 } from "lucide-react";
import { Feedback } from "../ui/Feedback.jsx";
import { JobLogs } from "../ui/JobLogs.jsx";
import { StatusBadge } from "../authorization-console/components/JobBadges.jsx";
import { TERMINAL_JOB_STATUSES, operationLabel } from "../authorization-console/model/jobs.mjs";
import { formatDateTime } from "../authorization-console/model/formatting.mjs";

const isActive = (job) => !TERMINAL_JOB_STATUSES.includes(job.status);

function JobDetails({ job }) {
  return (
    <div className="admin-job-details" id={`admin-job-${job.id}`}>
      <dl className="admin-job-facts">
        <div><dt>任务 ID</dt><dd>{job.id}</dd></div>
        <div><dt>所属工作区</dt><dd>{job.scope}</dd></div>
        <div><dt>创建时间</dt><dd>{formatDateTime(job.createdAt)}</dd></div>
        <div><dt>最近操作</dt><dd>{operationLabel(job.lastOperationType)} · {formatDateTime(job.lastOperationAt)}</dd></div>
        <div><dt>登录资料</dt><dd>{job.hasPassword ? "密码已配置" : "未保存密码"} / {job.hasTotpKey ? "2FA 已配置" : "未保存 2FA"}</dd></div>
        <div><dt>授权代理</dt><dd>{job.proxyConfigured ? "已配置" : "使用后台策略"} / 第 {job.attempt || 1} 次尝试</dd></div>
      </dl>
      <Feedback tone={job.lastError ? "danger" : "info"} message={job.lastError || job.prompt} />
      <JobLogs jobId={job.id} active={isActive(job)} allowClear ensureSession={false} />
    </div>
  );
}

export function AdminJobRow({
  job,
  selected,
  expanded,
  busy,
  processing,
  onSelect,
  onToggleExpanded,
  onAction,
  onEdit,
}) {
  const active = isActive(job);
  return (
    <article className={`admin-job-row${selected ? " is-selected" : ""}`} aria-label={`任务 ${job.email}`}>
      <div className="admin-job-select">
        <input type="checkbox" checked={selected} disabled={Boolean(busy)} onChange={() => onSelect(job.id)}
          aria-label={`选择任务 ${job.email}`} />
      </div>
      <div className="admin-job-main">
        <div className="admin-job-heading">
          <strong title={job.email}>{job.email}</strong>
          <StatusBadge status={job.status} />
        </div>
        <p className="admin-job-owner">{job.scope} · {String(job.id).slice(0, 8)}</p>
        <p className="admin-job-prompt">{job.prompt}</p>
      </div>
      <div className="admin-job-actions">
        <button type="button" className="admin-icon-button" aria-expanded={expanded}
          aria-controls={`admin-job-${job.id}`} onClick={() => onToggleExpanded(job.id)}>
          {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
          {expanded ? "收起详情" : "详情与日志"}
        </button>
        <button type="button" className="admin-icon-button" disabled={Boolean(busy) || active}
          title={active ? "请先取消任务再修改配置" : ""} onClick={() => onEdit(job)}>
          <Pencil size={14} aria-hidden="true" />编辑
        </button>
        {active ? (
          <button type="button" className="admin-icon-button" disabled={Boolean(busy)} onClick={() => onAction(job, "cancel")}>取消</button>
        ) : job.canRetry ? (
          <button type="button" className="admin-icon-button" disabled={Boolean(busy)} onClick={() => onAction(job, "retry")}>重试</button>
        ) : null}
        {job.canForceRelogin && (
          <button type="button" className="admin-icon-button" disabled={Boolean(busy)} onClick={() => onAction(job, "relogin")}>重新登录</button>
        )}
        {job.canDownload && (
          <button type="button" className="admin-icon-button" disabled={Boolean(busy)} onClick={() => onAction(job, "download")}>
            <Download size={14} aria-hidden="true" />导出结果
          </button>
        )}
        <button type="button" className="admin-icon-button admin-danger" disabled={Boolean(busy)} onClick={() => onAction(job, "delete")}>
          <Trash2 size={14} aria-hidden="true" />删除
        </button>
      </div>
      {processing && <p role="status" className="admin-muted admin-job-busy">正在处理此任务…</p>}
      {expanded && <JobDetails job={job} />}
    </article>
  );
}
