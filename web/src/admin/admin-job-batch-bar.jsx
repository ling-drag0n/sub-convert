import React from "react";
import { Download, Play, RefreshCw, Trash2, X } from "lucide-react";

const actions = [
  ["cancel", "取消任务", X],
  ["retry", "重试任务", RefreshCw],
  ["relogin", "重新登录", Play],
  ["clear-logs", "清空日志", Trash2],
  ["delete", "删除任务", Trash2],
];

export function AdminJobBatchBar({
  count,
  onAction,
  onDownload,
  onClear,
  busy = false,
}) {
  if (!count) return null;
  return (
    <div className="admin-job-batch-bar" role="region" aria-label="批量任务操作">
      <strong>已选择 {count} 条</strong>
      <span className="admin-job-batch-note">批量操作只作用于明确勾选的任务</span>
      <div className="admin-job-batch-actions">
        {actions.map(([action, label, Icon]) => (
          <button
            type="button"
            key={action}
            className={`admin-icon-button${action === "delete" ? " admin-danger" : ""}`}
            disabled={busy}
            onClick={() => onAction(action)}
          >
            <Icon size={14} aria-hidden="true" />{label}
          </button>
        ))}
        <button type="button" className="admin-icon-button" disabled={busy} onClick={onDownload}>
          <Download size={14} aria-hidden="true" />导出结果
        </button>
        <button type="button" className="admin-icon-button admin-job-batch-clear" disabled={busy} onClick={onClear}>
          <X size={14} aria-hidden="true" />取消选择
        </button>
      </div>
    </div>
  );
}
