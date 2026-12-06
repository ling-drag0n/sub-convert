import { useCallback } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import { splitBatches } from "../../lib/job-batches.mjs";
import { proxyOverride } from "../model/settings.mjs";

function supportsBatchAction(job, action) {
  if (action === "canReauthorize") return Boolean(job.canRegenerate || job.canRetry);
  if (action === "canForceRelogin") return Boolean(job.canForceRelogin);
  if (action === "canSetupTotp") return Boolean(job.canSetupTotp);
  if (action === "canAddPassword") return Boolean(job.canAddPassword);
  return true;
}

export function useJobCommandActions({
  selection: { selectedIds, capabilities, clear: clearSelection, remove: removeSelection },
  query: { setJobs, stats },
  settings: { accountProxyUrl, sub2apiReady, openSub2Api },
  ui: { setError, setNotice },
  state: { batchAction, setBatchAction },
  request,
}) {
  const runBatch = useCallback(async (action, path, { confirmMessage, notice } = {}) => {
    if (!selectedIds.size || batchAction || capabilities[action] !== true) return;
    if (confirmMessage && !globalThis.confirm(confirmMessage)) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const selected = [...selectedIds];
    const selectedJobs = new Map((capabilities.selected || []).map((job) => [job.id, job]));
    const eligible = selected.filter((id) => supportsBatchAction(selectedJobs.get(id), action));
    const completedIds = [];
    let started = 0;
    let skipped = selected.length - eligible.length;
    setBatchAction(action);
    try {
      for (const ids of splitBatches(eligible)) {
        const data = await consoleJson(path, {
          method: "POST",
          body: JSON.stringify({ ids, ...proxyOverride(accountProxyUrl) }),
          signal: controller.signal,
        });
        if (!request.isCurrent("batch-action", controller)) return;
        const batchSkipped = Number(data.skipped || 0);
        if (!batchSkipped) completedIds.push(...ids);
        started += Number(data.started || 0);
        skipped += batchSkipped;
      }
      if (notice) setNotice(notice({ started, skipped }));
      if (completedIds.length) removeSelection?.(completedIds);
      setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) {
        if (completedIds.length) removeSelection?.(completedIds);
        setError(completedIds.length
          ? `已完成 ${completedIds.length} 条，剩余 ${selected.length - completedIds.length} 条失败：${error.message}`
          : error.message);
      }
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [
    accountProxyUrl,
    batchAction,
    capabilities,
    clearSelection,
    removeSelection,
    request,
    selectedIds,
    setBatchAction,
    setError,
    setNotice,
  ]);

  const deleteSelected = useCallback(async () => {
    if (!selectedIds.size || batchAction || !globalThis.confirm(`确定删除选中的 ${selectedIds.size} 条任务吗？对应的本地授权文件也会被删除。`)) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const selected = [...selectedIds];
    const completedIds = [];
    setBatchAction("delete");
    try {
      for (const ids of splitBatches(selected)) {
        await consoleJson("/api/jobs/delete-batch", {
          method: "POST",
          body: JSON.stringify({ ids }),
          signal: controller.signal,
        });
        if (!request.isCurrent("batch-action", controller)) return;
        completedIds.push(...ids);
        const deleted = new Set(ids);
        setJobs((current) => current.filter((job) => !deleted.has(job.id)));
      }
      clearSelection?.();
      setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) {
        if (completedIds.length) removeSelection?.(completedIds);
        setError(completedIds.length
          ? `已删除 ${completedIds.length} 条，剩余 ${selected.length - completedIds.length} 条失败：${error.message}`
          : error.message);
      }
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [
    batchAction,
    clearSelection,
    removeSelection,
    request,
    selectedIds,
    setBatchAction,
    setError,
    setJobs,
  ]);

  const cancelAll = useCallback(async () => {
    const runningCount = (stats.active || 0) + (stats.queued || 0);
    if (!runningCount || batchAction || !globalThis.confirm(`确定停止全部 ${runningCount} 条进行中和排队任务吗？`)) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    setBatchAction("cancel-all");
    try {
      await consoleJson("/api/jobs/cancel-all", { method: "POST", signal: controller.signal });
      if (!request.isCurrent("batch-action", controller)) return;
      clearSelection?.();
      setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) setError(error.message);
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [batchAction, clearSelection, request, setBatchAction, setError, stats.active, stats.queued]);

  const uploadSelected = useCallback(async (jobs) => {
    if (!sub2apiReady) {
      setNotice("管理员尚未完整配置 Sub2API 目标");
      return;
    }
    if (batchAction) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const selected = [...new Map(jobs.map((job) => [job.id, job])).values()];
    const eligible = selected.filter((job) => job.canDownload).map((job) => job.id);
    const completedIds = [];
    let uploaded = 0;
    let failed = 0;
    let skipped = selected.length - eligible.length;
    setBatchAction("upload");
    setNotice("");
    try {
      for (const batch of splitBatches(eligible)) {
        const data = await consoleJson("/api/sub2api/upload", {
          method: "POST",
          body: JSON.stringify({ ids: batch }),
          signal: controller.signal,
        });
        if (!request.isCurrent("batch-action", controller)) return;
        const result = data.result || {};
        const batchFailed = Number(result.account_failed ?? result.failed ?? 0);
        const batchSkipped = Number(data.skipped || 0);
        uploaded += Number(result.account_created ?? result.success ?? data.uploaded ?? 0);
        failed += batchFailed;
        skipped += batchSkipped;
        if (!batchFailed && !batchSkipped) completedIds.push(...batch);
      }
      setNotice(`已上传 ${uploaded} 条${failed ? `，失败 ${failed} 条` : ""}${skipped ? `，跳过未完成任务 ${skipped} 条` : ""}`);
      if (completedIds.length) removeSelection?.(completedIds);
      setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) {
        if (completedIds.length) removeSelection?.(completedIds);
        setError(completedIds.length
          ? `已处理 ${completedIds.length} 条，剩余 ${selected.length - completedIds.length} 条失败：${error.message}`
          : error.message);
      }
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [
    batchAction,
    openSub2Api,
    removeSelection,
    request,
    setBatchAction,
    setError,
    setNotice,
    sub2apiReady,
  ]);

  const reauthorizeSelected = useCallback(
    () => runBatch("canReauthorize", "/api/jobs/reauthorize-batch"),
    [runBatch],
  );
  const setupTotpSelected = useCallback(() => runBatch("canSetupTotp", "/api/jobs/setup-2fa-batch", {
    confirmMessage: `确定为选中的 ${capabilities.totp} 个账号设置 2FA 吗？`,
    notice: (data) => `已开始为 ${data.started} 个账号设置 2FA${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`,
  }), [capabilities.totp, runBatch]);
  const addPasswordSelected = useCallback(() => runBatch("canAddPassword", "/api/jobs/add-password-batch", {
    confirmMessage: `确定为选中的 ${capabilities.password} 个无密码账号生成并添加随机强密码吗？`,
    notice: (data) => `已开始为 ${data.started} 个账号添加密码${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`,
  }), [capabilities.password, runBatch]);
  const forceReloginSelected = useCallback(() => runBatch("canForceRelogin", "/api/jobs/relogin-batch", {
    confirmMessage: `确定让选中的 ${capabilities.forceRelogin} 个账号跳过刷新令牌，重新登录并授权吗？`,
    notice: (data) => `已开始重新登录并授权 ${data.started} 个账号${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`,
  }), [capabilities.forceRelogin, runBatch]);

  return {
    reauthorizeSelected,
    setupTotpSelected,
    addPasswordSelected,
    forceReloginSelected,
    deleteSelected,
    cancelAll,
    uploadSelected,
  };
}
