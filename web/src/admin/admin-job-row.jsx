import React from "react";
import { ChevronDown, Download, FileText, Pencil, Trash2 } from "lucide-react";
import { Feedback } from "../ui/Feedback.jsx";
import { JobLogs } from "../ui/JobLogs.jsx";
import { StatusBadge } from "../authorization-console/components/JobBadges.jsx";
import { TERMINAL_JOB_STATUSES, operationLabel } from "../authorization-console/model/jobs.mjs";
import { formatDateTime } from "../authorization-console/model/formatting.mjs";

const isActive = (job) => !TERMINAL_JOB_STATUSES.includes(job.status);

function authorizationProfileLabel(job) {
  if (job.authorizationProfile === "siwc") return "SIWC";
  if (job.authorizationMode === "web") return "Web Session";
  return "Codex OAuth";
}

function siwcStatusLabel(status) {
  if (status === "callback_ready") return "回调已捕获 · 等待换票";
  if (status === "interaction_required") return "需要浏览器交互";
  return status || "未开始";
}

function progressText(job) {
  if (job.authorizationProfile === "siwc") {
    if (job.siwcStatus === "callback_ready") {
      return "SIWC 回调已捕获，等待授权服务兑换 Token";
    }
    if (job.siwcStatus === "interaction_required") {
      return "SIWC 需要完成浏览器同意或额外验证";
    }
  }
  return job.lastError || job.prompt || "—";
}

function JobDetails({ job }) {
  const profile = authorizationProfileLabel(job);
  return (
    <div className="admin-job-details" id={`admin-job-${job.id}`}>
      <dl className="admin-job-facts">
        <div><dt>任务 ID</dt><dd>{job.id}</dd></div>
        <div><dt>所属工作区</dt><dd>{job.scope}</dd></div>
        <div><dt>授权配置</dt><dd>{profile}</dd></div>
        {job.authorizationProfile === "siwc" && (
          <div><dt>SIWC 状态</dt><dd>{siwcStatusLabel(job.siwcStatus)}</dd></div>
        )}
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
  ownerName,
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
  const owner = ownerName || (job.scope?.startsWith("admin:") ? "管理员"
    : job.scope?.startsWith("guest:") ? "访客" : "Key 工作区");
  return (
    <tbody className={`admin-job-row${selected ? " is-selected" : ""}`} aria-label={`任务 ${job.email}`}>
      <tr className="admin-job-summary-row">
        <td className="admin-job-checkbox-cell admin-job-select">
          <input type="checkbox" checked={selected} disabled={Boolean(busy)} onChange={() => onSelect(job.id)}
            aria-label={`选择任务 ${job.email}`} />
        </td>
        <th scope="row" className="admin-job-account">
          <strong title={job.email}>{job.email}</strong>
          <span title={job.id}>{authorizationProfileLabel(job)} · {String(job.id).slice(0, 8)}</span>
        </th>
        <td className="admin-job-owner"><strong>{owner}</strong><span title={job.scope}>{job.scope}</span></td>
        <td><StatusBadge status={job.status} /></td>
        <td className="admin-job-progress">
          <span title={progressText(job)}>{progressText(job)}</span>
          {job.authorizationProfile === "siwc" && job.siwcStatus && (
            <small>{siwcStatusLabel(job.siwcStatus)}</small>
          )}
          {processing && <small role="status">正在处理此任务…</small>}
        </td>
        <td className="admin-job-time">
          <time dateTime={job.createdAt || undefined} title="创建时间">{formatDateTime(job.createdAt)}</time>
          <span title={`${operationLabel(job.lastOperationType)} · ${formatDateTime(job.lastOperationAt)}`}>
            最近 {formatDateTime(job.lastOperationAt || job.updatedAt || job.createdAt)}
          </span>
        </td>
        <td><div className="admin-job-actions">
          <button type="button" className="admin-icon-button" aria-expanded={expanded}
            aria-label={expanded ? "收起详情" : "详情与日志"}
            aria-controls={`admin-job-${job.id}`} onClick={() => onToggleExpanded(job.id)}>
            {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
            {expanded ? "收起" : "详情"}
          </button>
          <button type="button" className="admin-icon-button" disabled={Boolean(busy) || active}
            aria-label="编辑" title={active ? "请先取消任务再修改配置" : "编辑任务配置"} onClick={() => onEdit(job)}>
            <Pencil size={14} aria-hidden="true" />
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
            <button type="button" className="admin-icon-button" disabled={Boolean(busy)} aria-label="导出结果" title="导出结果" onClick={() => onAction(job, "download")}>
              <Download size={14} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="admin-icon-button admin-danger" disabled={Boolean(busy)} aria-label="删除" title="删除任务" onClick={() => onAction(job, "delete")}>
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div></td>
      </tr>
      {expanded && <tr className="admin-job-expanded-row"><td colSpan={7}><JobDetails job={job} /></td></tr>}
    </tbody>
  );
}
