import React, { useEffect, useState } from "react";
import { ADMIN_PAGE_SIZES } from "../../../shared/admin-query.mjs";

export function Pagination({
  pagination, onPageChange, onPageSizeChange, busy = false, label = "分页",
}) {
  const { page = 1, pageSize = 20, total = 0, totalPages = 1 } = pagination || {};
  const [target, setTarget] = useState(String(page));
  useEffect(() => { setTarget(String(page)); }, [page]);
  const first = total ? (page - 1) * pageSize + 1 : 0;
  const last = Math.min(page * pageSize, total);

  return (
    <nav className="admin-pagination" aria-label={label}>
      <div className="admin-pagination-summary">
        <label className="admin-page-size">每页
          <select value={pageSize} disabled={busy} aria-label={`${label}每页数量`}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}>
            {ADMIN_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
          条
        </label>
        <span>第 {page} 页 / 共 {totalPages} 页 · {first}–{last} / {total} 条</span>
      </div>
      <div className="admin-pagination-controls">
        <button type="button" className="admin-icon-button" disabled={busy || page <= 1}
          onClick={() => onPageChange(1)}>首页</button>
        <button type="button" className="admin-icon-button" disabled={busy || page <= 1}
          onClick={() => onPageChange(page - 1)}>上一页</button>
        <form className="admin-page-jump" onSubmit={(event) => {
          event.preventDefault();
          const next = Number(target);
          if (Number.isSafeInteger(next) && next >= 1 && next <= totalPages) onPageChange(next);
        }}>
          <label>跳至
            <input type="number" min="1" max={totalPages} step="1" required
              aria-label={`${label}跳转页码`} value={target} disabled={busy}
              onChange={(event) => setTarget(event.target.value)} />
          </label>
          <button type="submit" className="admin-icon-button" disabled={busy}>跳转</button>
        </form>
        <button type="button" className="admin-icon-button" disabled={busy || page >= totalPages}
          onClick={() => onPageChange(page + 1)}>下一页</button>
        <button type="button" className="admin-icon-button" disabled={busy || page >= totalPages}
          onClick={() => onPageChange(totalPages)}>末页</button>
      </div>
    </nav>
  );
}
