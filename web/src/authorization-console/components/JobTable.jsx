import React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Mail } from "lucide-react";
import { JobRowWithLogs } from "./JobRow.jsx";

const COLUMNS = [
  ["email", "账号"],
  ["status", "状态"],
  ["prompt", "当前操作"],
  ["createdAt", "开始时间"],
  ["lastOperationAt", "最近操作时间"],
];

function SortHeading({ label, direction, onClick }) {
  const ascending = direction === "asc";
  const Icon = !direction ? ArrowUpDown : ascending ? ArrowUp : ArrowDown;
  const title = !direction ? `按${label}升序排列` : ascending ? `按${label}降序排列` : "恢复默认排序";
  return (
    <th scope="col" aria-sort={direction && (ascending ? "ascending" : "descending")}>
      <button type="button" className="job-sort" onClick={onClick} title={title}>
        {label}<Icon size={14} aria-hidden="true" />
      </button>
    </th>
  );
}

export function JobTable({
  jobs,
  filtered,
  loading,
  retrying,
  sort,
  onSort,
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
  integrations,
  authorizationMode,
  onConvert,
  onCheckPromotion,
  promotionCheckingIds,
  promotionsAvailable = true,
}) {
  return (
    <div className="table-frame">
      <table className="job-table" aria-busy={loading}>
        <thead>
          <tr>
            <th className="select-heading">
              <input type="checkbox" checked={allPageSelected} onChange={onTogglePage} disabled={!selectionSupported || !jobs.length} aria-label="选择当前页全部任务" />
            </th>
            {COLUMNS.map(([field, label]) => (
              <SortHeading
                key={field}
                label={label}
                direction={sort?.sortBy === field ? sort.sortDir : undefined}
                onClick={() => onSort(field)}
              />
            ))}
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
              integrations={integrations}
              authorizationMode={authorizationMode}
              onConvert={() => onConvert?.([job.id])}
              onCheckPromotion={onCheckPromotion}
              promotionChecking={promotionCheckingIds?.has(job.id)}
              promotionsAvailable={promotionsAvailable}
            />
          )) : <EmptyState filtered={filtered} loading={loading} retrying={retrying} />}
        </tbody>
      </table>
    </div>
  );
}

function EmptyState({ filtered, loading, retrying }) {
  if (loading) {
    return (
      <tr><td colSpan="7"><div className="empty-state" role="status">
        {retrying ? "暂未获取任务，正在重试…" : "正在读取任务…"}
      </div></td></tr>
    );
  }
  return (
    <tr>
      <td colSpan="7">
        <div className="empty-state">
          <div><Mail size={24} /></div>
          <h3>{filtered ? "没有匹配账号" : "暂无授权任务"}</h3>
          <p>{filtered ? "请修改搜索内容或清除邮箱名单。" : "在右上方输入邮箱地址开始登录。"}</p>
        </div>
      </td>
    </tr>
  );
}
