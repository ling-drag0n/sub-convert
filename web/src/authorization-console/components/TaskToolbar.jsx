import React from "react";
import { Filter, ListPlus, LoaderCircle, Mail, Plus } from "lucide-react";
import { countBatchLines } from "../model/jobs.mjs";

export function TaskToolbar({
  email,
  ready,
  busy,
  emailFilter,
  pagination,
  onEmailChange,
  onCreate,
  onOpenBatch,
  onOpenFilter,
  onClearFilter,
}) {
  return (
    <div className="section-heading">
      <div>
        <h2>授权任务</h2>
        <p>{emailFilter.length
          ? `匹配 ${pagination?.total || 0} 条，共 ${pagination?.totalAll ?? pagination?.total ?? 0} 条任务`
          : (pagination?.total ? `共 ${pagination.total} 条任务` : "添加邮箱后开始第一条任务")}</p>
      </div>
      <form className="add-form" onSubmit={onCreate}>
        <div className="email-field">
          <Mail size={17} aria-hidden="true" />
          <input type="email" value={email} onChange={(event) => onEmailChange(event.target.value)} placeholder="输入邮箱地址" autoComplete="email" aria-label="邮箱地址" required />
        </div>
        <button className="primary-button" type="submit" disabled={!ready || busy}>
          {busy ? <LoaderCircle className="spin" size={17} /> : <Plus size={17} />}添加任务
        </button>
        <button className="secondary-button" type="button" onClick={onOpenBatch} disabled={!ready}><ListPlus size={17} />批量添加</button>
        <button className={`secondary-button ${emailFilter.length ? "filter-active" : ""}`} type="button" onClick={onOpenFilter} disabled={!ready}>
          <Filter size={17} />{emailFilter.length ? `筛选 ${emailFilter.length}` : "筛选账号"}
        </button>
        {emailFilter.length > 0 && <button className="selection-text-button clear-filter-button" type="button" onClick={onClearFilter}>清除筛选</button>}
      </form>
    </div>
  );
}

export function DialogCount({ value }) {
  return countBatchLines(value);
}
