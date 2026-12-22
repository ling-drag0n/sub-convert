import { useCallback, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import { splitBatches } from "../../lib/job-batches.mjs";
import { canCheckPromotions, promotionStatusLabel } from "../model/jobs.mjs";

export function useJobPromotionActions({
  selection,
  query,
  ui: { setError, setNotice },
  state: { batchAction, setBatchAction },
  request,
}) {
  const [checkingIds, setCheckingIds] = useState(() => new Set());

  const setChecking = useCallback((id, active) => {
    setCheckingIds((current) => {
      const next = new Set(current);
      if (active) next.add(id);
      else next.delete(id);
      return next.size === current.size && [...next].every((value) => current.has(value))
        ? current : next;
    });
  }, []);

  const checkPromotion = useCallback(async (job) => {
    if (!job?.id || !canCheckPromotions(job) || batchAction) return;
    const key = `promotion-check:${job.id}`;
    const controller = request.start(key);
    if (!controller) return;
    setChecking(job.id, true);
    try {
      const data = await consoleJson(`/api/jobs/${job.id}/promotions/check`, {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      });
      if (!request.isCurrent(key, controller)) return;
      await query.reload({ signal: controller.signal });
      if (!request.isCurrent(key, controller)) return;
      setError("");
      const status = promotionStatusLabel(data?.promotion?.status || "unknown");
      const tone = ["error", "expired", "unknown", "unsupported"].includes(data?.promotion?.status)
        ? "warning" : "ok";
      setNotice(`${job.email} 的优惠检测完成：${status}`, tone);
    } catch (error) {
      if (request.isCurrent(key, controller) && error?.name !== "AbortError") {
        setError(error.message);
      }
    } finally {
      const current = request.isCurrent(key, controller);
      request.finish(key, controller);
      setChecking(job.id, false);
      if (!current) return;
    }
  }, [batchAction, query, request, setChecking, setError, setNotice]);

  const checkPromotionsSelected = useCallback(async () => {
    if (batchAction || !selection.capabilities.canCheckPromotions) return;
    const selected = (selection.selectedJobs || []).filter(canCheckPromotions);
    if (!selected.length) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    setBatchAction("promotion-check");
    setError("");
    setNotice("");
    let completed = 0;
    const summary = { succeeded: 0, failed: 0, unsupported: 0 };
    try {
      for (const ids of splitBatches(selected.map((job) => job.id))) {
        const data = await consoleJson("/api/jobs/promotions/check-batch", {
          method: "POST",
          body: JSON.stringify({ ids }),
          signal: controller.signal,
        });
        if (!request.isCurrent("batch-action", controller)) return;
        completed += ids.length;
        summary.succeeded += Number(data?.succeeded || 0);
        summary.failed += Number(data?.failed || 0);
        summary.unsupported += Number(data?.unsupported || 0);
      }
      await query.reload({ signal: controller.signal });
      if (!request.isCurrent("batch-action", controller)) return;
      const parts = [`已检测 ${completed} 个账号`];
      if (summary.succeeded) parts.push(`成功 ${summary.succeeded}`);
      if (summary.failed) parts.push(`失败 ${summary.failed}`);
      if (summary.unsupported) parts.push(`不支持 ${summary.unsupported}`);
      setNotice(parts.join("，"), summary.failed || summary.unsupported ? "warning" : "ok");
    } catch (error) {
      if (request.isCurrent("batch-action", controller) && error?.name !== "AbortError") {
        setError(completed ? `已完成 ${completed} 个，剩余检测失败：${error.message}` : error.message);
      }
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [
    batchAction, query, request, selection.capabilities.canCheckPromotions,
    selection.selectedJobs, setBatchAction, setError, setNotice,
  ]);

  return {
    checkPromotion,
    checkPromotionsSelected,
    promotionCheckingIds: checkingIds,
  };
}
