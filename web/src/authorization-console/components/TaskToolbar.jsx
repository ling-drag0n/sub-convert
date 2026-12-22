import React, { useEffect, useRef, useState } from "react";
import { Filter, ListPlus, LoaderCircle, Mail, Plus, Search, X } from "lucide-react";
import { countBatchLines } from "../model/jobs.mjs";
import { PROMOTION_STATUSES } from "../../../../shared/promotion-contract.mjs";

export function TaskToolbar({
  email,
  ready,
  busy,
  filtered,
  pagination,
  onEmailChange,
  onCreate,
  onOpenBatch,
}) {
  return (
    <div className="section-heading">
      <div>
        <h2>授权任务</h2>
        {pagination && (
          <p role="status">{filtered
            ? `匹配 ${pagination.total} 条任务`
            : (pagination.total ? `共 ${pagination.total} 条任务` : "添加邮箱后开始第一条任务")}</p>
        )}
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
      </form>
    </div>
  );
}

export function TaskFilters({ ready, filters, promotionOptions, onChange, onOpenFilter }) {
  const [draft, setDraft] = useState(filters.search);
  const input = useRef(null);
  const search = draft.trim().toLowerCase();
  const count = filters.emails.length;
  const offers = promotionOptions?.offers || [];
  const offerMissing = filters.promotionOffer && !offers.some((item) => item.value === filters.promotionOffer);
  useEffect(() => {
    if (search === filters.search) return undefined;
    const timer = setTimeout(() => onChange({ search }), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [search, filters.search, onChange]);

  function clearSearch() {
    setDraft("");
    input.current.focus();
  }
  function handleKey(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && draft) {
      event.preventDefault();
      clearSearch();
    }
    if (event.key === "Enter" && search !== filters.search) onChange({ search });
  }

  return (
    <div className="task-filters" role="search" aria-label="筛选授权任务">
      <div className="email-field task-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={input}
          type="search"
          aria-label="快速筛选邮箱"
          placeholder={count ? "在名单中搜索邮箱或域名" : "搜索邮箱或域名"}
          maxLength={254}
          autoComplete="off"
          spellCheck={false}
          value={draft}
          disabled={!ready}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKey}
        />
        {draft && (
          <button type="button" className="task-search-clear" aria-label="清空搜索" onClick={clearSearch}>
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>
      <button type="button" className={`secondary-button ${count ? "filter-active" : ""}`} onClick={onOpenFilter} disabled={!ready}>
        <Filter size={16} aria-hidden="true" />{count ? `名单 ${count}` : "筛选账号"}
      </button>
      {count > 0 && (
        <button type="button" className="selection-text-button clear-filter-button" onClick={() => onChange({ emails: [] })}>
          清除名单
        </button>
      )}
      <label className="promotion-filter">
        <span>是否有优惠</span>
        <select
          aria-label="是否有优惠"
          value={filters.promotionStatus || ""}
          disabled={!ready}
          onChange={(event) => {
            const promotionStatus = event.target.value;
            onChange(promotionStatus === "none" ? { promotionStatus, promotionOffer: "" } : { promotionStatus });
          }}
        >
          {PROMOTION_STATUSES.map(({ value, label }) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </label>
      <label className="promotion-filter promotion-offer-filter">
        <span>具体活动</span>
        <select
          aria-label="具体优惠活动"
          value={filters.promotionOffer || ""}
          disabled={!ready || (!offers.length && !filters.promotionOffer)}
          onChange={(event) => {
            const promotionOffer = event.target.value;
            onChange(promotionOffer && filters.promotionStatus === "none"
              ? { promotionOffer, promotionStatus: "eligible" } : { promotionOffer });
          }}
        >
          <option value="">全部活动</option>
          {offerMissing && <option value={filters.promotionOffer} disabled>所选活动暂无匹配</option>}
          {offers.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label || item.title || item.id || item.value}{item.count === undefined ? "" : `（${item.count}）`}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function DialogCount({ value }) {
  return countBatchLines(value);
}
