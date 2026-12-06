import { useCallback, useEffect, useRef, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";

const DEFAULT_PAGINATION = { page: 1, pageSize: 20, total: 0, totalPages: 1 };
const DEFAULT_STATS = { active: 0, queued: 0, completed: 0 };

export function useJobQuery({
  ready,
  scope,
  page,
  emailFilter,
  onSnapshot,
  onPageClamp,
  intervalMs = 900,
}) {
  const [jobs, setJobs] = useState([]);
  const [selectionIndex, setSelectionIndex] = useState([]);
  const [pagination, setPagination] = useState(DEFAULT_PAGINATION);
  const [stats, setStats] = useState(DEFAULT_STATS);
  const [error, setError] = useState("");
  const requestIdRef = useRef(0);
  const selectionCacheRef = useRef({ context: "", jobs: new Map() });
  const context = JSON.stringify([scope, emailFilter]);
  if (selectionCacheRef.current.context !== context) {
    selectionCacheRef.current = { context, jobs: new Map() };
  }
  useEffect(() => {
    setJobs([]);
    setSelectionIndex([]);
    setPagination(DEFAULT_PAGINATION);
    setStats(DEFAULT_STATS);
    setError("");
  }, [context]);

  const load = useCallback(async ({ signal } = {}) => {
    const requestId = ++requestIdRef.current;
    const data = emailFilter.length
      ? await consoleJson("/api/jobs/query", {
        method: "POST",
        body: JSON.stringify({ page, emails: emailFilter }),
        signal,
      })
      : await consoleJson(`/api/jobs?page=${page}`, { signal });
    if (signal?.aborted || requestId !== requestIdRef.current
      || selectionCacheRef.current.context !== context) return null;
    const nextPagination = data.pagination || {
      ...DEFAULT_PAGINATION,
      page,
      total: data.jobs?.length || 0,
    };
    const clampedPage = Number(nextPagination.page);
    if (Number.isInteger(clampedPage) && clampedPage > 0 && clampedPage !== page) {
      onPageClamp?.(clampedPage);
    }
    const pageJobs = data.jobs;
    setJobs(pageJobs);
    // 只缓存用户实际访问过的页；跨页选择不在每次轮询下载全量历史。
    for (const job of pageJobs) selectionCacheRef.current.jobs.set(job.id, job);
    setSelectionIndex([...selectionCacheRef.current.jobs.values()]);
    setPagination(nextPagination);
    setStats(data.stats || DEFAULT_STATS);
    setError("");
    onSnapshot?.({ ...data, connected: true });
    return data;
  }, [context, emailFilter, onPageClamp, onSnapshot, page]);

  useEffect(() => {
    if (!ready) return undefined;
    const controller = new AbortController();
    let timer;
    let stopped = false;

    const poll = async () => {
      try {
        await load({ signal: controller.signal });
      } catch (requestError) {
        if (!stopped && !controller.signal.aborted) {
          setError(requestError.message);
          onSnapshot?.({ connected: false });
        }
      } finally {
        if (!stopped && !controller.signal.aborted) {
          timer = globalThis.setTimeout(poll, intervalMs);
        }
      }
    };

    void poll();
    return () => {
      stopped = true;
      controller.abort();
      globalThis.clearTimeout(timer);
      requestIdRef.current += 1;
    };
  }, [intervalMs, load, onSnapshot, page, ready]);

  return {
    jobs,
    setJobs,
    selectionIndex,
    pagination,
    stats,
    error,
    setError,
    reload: load,
  };
}
