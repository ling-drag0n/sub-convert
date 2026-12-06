import React from "react";
import { Mail } from "lucide-react";
import { JobRowWithLogs } from "./JobRow.jsx";

export function JobTable({
  jobs,
  filtered,
  allPageSelected,
  onTogglePage,
  selectedJobIds,
  expandedJobId,
  onToggleLogs,
  onError,
  onToggleSelected,
  selectionSupported,
  smsProviderAvailable,
  smsProvider,
  onUpload,
  sub2apiUploadAvailable,
  totpSetupAvailable,
  passwordAddAvailable,
  forceReloginAvailable,
  retryAvailable,
  regenerateAvailable,
  accountProxyUrl,
  onConvert,
}) {
  return (
    <div className="table-frame">
      <table className="job-table">
        <thead>
          <tr>
            <th className="select-heading">
              <input type="checkbox" checked={allPageSelected} onChange={onTogglePage} disabled={!selectionSupported || !jobs.length} aria-label="选择当前页全部任务" />
            </th>
            <th>账号</th>
            <th>状态</th>
            <th>当前操作</th>
            <th>开始时间</th>
            <th>最近操作时间</th>
            <th className="actions-heading">操作</th>
          </tr>
        </thead>
        <tbody>
          {jobs.length ? jobs.map((job) => (
            <JobRowWithLogs
              key={job.id}
              job={job}
              expanded={expandedJobId === job.id}
              onToggleLogs={() => onToggleLogs(job.id)}
              onError={onError}
              selected={selectedJobIds.has(job.id)}
              onToggleSelected={() => onToggleSelected(job.id)}
              selectionSupported={selectionSupported}
              smsProviderAvailable={smsProviderAvailable}
              smsProvider={smsProvider}
              onUpload={() => onUpload?.([job])}
              sub2apiUploadAvailable={sub2apiUploadAvailable}
              totpSetupAvailable={totpSetupAvailable}
              passwordAddAvailable={passwordAddAvailable}
              forceReloginAvailable={forceReloginAvailable}
              retryAvailable={retryAvailable}
              regenerateAvailable={regenerateAvailable}
              accountProxyUrl={accountProxyUrl}
              onConvert={() => onConvert?.([job.id])}
            />
          )) : <EmptyState filtered={filtered} />}
        </tbody>
      </table>
    </div>
  );
}

function EmptyState({ filtered = false }) {
  return (
    <tr>
      <td colSpan="7">
        <div className="empty-state">
          <div><Mail size={24} /></div>
          <h3>{filtered ? "没有匹配账号" : "暂无授权任务"}</h3>
          <p>{filtered ? "当前筛选邮箱不在任务列表中。" : "在右上方输入邮箱地址开始登录。"}</p>
        </div>
      </td>
    </tr>
  );
}
