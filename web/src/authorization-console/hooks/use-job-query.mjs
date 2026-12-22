import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";

const DEFAULT_PAGINATION = { page: 1, pageSize: 20, total: 0, totalPages: 1 };
const DEFAULT_STATS = { active: 0, queued: 0, completed: 0 };
const DEFAULT_PROMOTION_OPTIONS = { offers: [] };

export function useJobQuery({
  ready,
  scope,
  page,
  setPage,
  onSnapshot,
  intervalMs = 900,
}) {
  const [filters, setFilters] = useState({
    emails: [], search: "", promotionStatus: "", promotionOffer: "",
  });
  const [sort, setSort] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [selectionIndex, setSelectionIndex] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [stats, setStats] = useState(DEFAULT_STATS);
  const [promotionOptions, setPromotionOptions] = useState(DEFAULT_PROMOTION_OPTIONS);
  const [error, setError] = useState("");
  const [revision, refresh] = useReducer((value) => value + 1, 0);
  const customQuery = useRef(false);
  const requestIdRef = useRef(0);
  const selectionCacheRef = useRef({ context: "", jobs: new Map() });
  const filtered = Boolean(filters.emails.length || filters.search
    || filters.promotionStatus || filters.promotionOffer);
  const applyJobUpdate = useCallback((update) => {
    // 操作返回前可能切换了筛选或排序。自定义视图由服务端重新计算所在页。
    if (customQuery.current) refresh();
    else setJobs(update);
  }, []);
  // 排序只改变行的位置，筛选才改变可选择的任务范围。
  const context = JSON.stringify([scope, filters]);
  if (selectionCacheRef.current.context !== context) {
    selectionCacheRef.current = { context, jobs: new Map() };
  }
  const changeFilters = useCallback((patch) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  }, [setPage]);
  function toggleSort(sortBy) {
    setSort((current) => {
      if (current?.sortBy !== sortBy) return { sortBy, sortDir: "asc" };
      return current.sortDir === "asc" ? { sortBy, sortDir: "desc" } : null;
    });
    setPage(1);
  }
  useEffect(() => {
    setJobs([]);
    setSelectionIndex([]);
    setPagination(null);
    setStats(DEFAULT_STATS);
    setError("");
  }, [context]);
  useEffect(() => { setPromotionOptions(DEFAULT_PROMOTION_OPTIONS); }, [scope]);

  const load = useCallback(async ({ signal } = {}) => {
    const requestId = ++requestIdRef.current;
    const data = filtered || sort
      ? await consoleJson("/api/jobs/query", {
        method: "POST",
        body: JSON.stringify({
          page,
          emails: filters.emails.length ? filters.emails : undefined,
          search: filters.search || undefined,
          promotionStatus: filters.promotionStatus || undefined,
          promotionOffer: filters.promotionOffer || undefined,
          ...sort,
        }),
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
      setPage(clampedPage);
    }
    const pageJobs = data.jobs;
    setJobs(pageJobs);
    // 只缓存用户实际访问过的页；跨页选择不在每次轮询下载全量历史。
    for (const job of pageJobs) selectionCacheRef.current.jobs.set(job.id, job);
    setSelectionIndex([...selectionCacheRef.current.jobs.values()]);
    setPagination(nextPagination);
    setStats(data.stats || DEFAULT_STATS);
    setPromotionOptions(Array.isArray(data.promotionOptions?.offers)
      ? { offers: data.promotionOptions.offers } : DEFAULT_PROMOTION_OPTIONS);
    setError("");
    onSnapshot?.({ ...data, connected: true });
    return data;
  }, [context, filtered, filters, onSnapshot, page, setPage, sort]);

  useEffect(() => {
    customQuery.current = filtered || Boolean(sort);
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
  }, [filtered, intervalMs, load, onSnapshot, ready, revision, sort]);

  return {
    jobs,
    setJobs: applyJobUpdate,
    filters,
    filtered,
    changeFilters,
    sort,
    toggleSort,
    selectionScope: context,
    selectionIndex,
    pagination,
    stats,
    promotionOptions,
    error,
    setError,
    reload: load,
  };
}
