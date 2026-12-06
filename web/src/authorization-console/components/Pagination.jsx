import React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export function Pagination({ pagination, onPageChange }) {
  if (!pagination || pagination.totalPages <= 1) return null;
  return (
    <nav className="pagination" aria-label="任务分页">
      <button type="button" className="icon-button" onClick={() => onPageChange(Math.max(1, pagination.page - 1))} disabled={pagination.page <= 1} title="上一页"><ChevronLeft size={17} /></button>
      <span>第 <strong>{pagination.page}</strong> / {pagination.totalPages} 页</span>
      <button type="button" className="icon-button" onClick={() => onPageChange(Math.min(pagination.totalPages, pagination.page + 1))} disabled={pagination.page >= pagination.totalPages} title="下一页"><ChevronRight size={17} /></button>
    </nav>
  );
}
