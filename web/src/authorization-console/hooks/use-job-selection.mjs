import { useCallback, useEffect, useMemo, useState } from "react";
import { selectionCapabilities } from "../model/jobs.mjs";

export function useJobSelection({ jobs, selectionIndex, page, setPage, scope }) {
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [expandedJobId, setExpandedJobId] = useState(null);
  useEffect(() => {
    setSelectedIds(new Set());
    setExpandedJobId(null);
    setPage(1);
  }, [scope, setPage]);

  useEffect(() => {
    const valid = new Set(selectionIndex.map((job) => job.id));
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => valid.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [selectionIndex]);

  useEffect(() => {
    setExpandedJobId(null);
  }, [page]);

  const toggle = useCallback((jobId) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }, []);

  const clear = useCallback(() => setSelectedIds(new Set()), []);
  const remove = useCallback((ids) => {
    const removed = new Set(ids || []);
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => !removed.has(id)));
      return next.size === current.size ? current : next;
    });
  }, []);
  const pageIds = useMemo(() => jobs.map((job) => job.id), [jobs]);
  const pageAllSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
  const togglePage = useCallback(() => {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const id of pageIds) {
        if (pageAllSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, [pageAllSelected, pageIds]);

  return {
    selectedIds,
    setSelectedIds,
    selectedJobs: useMemo(
      () => selectionIndex.filter((job) => selectedIds.has(job.id)),
      [selectedIds, selectionIndex],
    ),
    capabilities: useMemo(
      () => selectionCapabilities(selectionIndex, selectedIds),
      [selectedIds, selectionIndex],
    ),
    pageAllSelected,
    toggle,
    togglePage,
    clear,
    remove,
    expandedJobId,
    setExpandedJobId,
    setPage,
  };
}
