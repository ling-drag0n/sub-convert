import { useCallback } from "react";
import { consoleFetch } from "../../api/console-client.mjs";
import { localTimestamp, saveDownloadResponse } from "../adapters/downloads.mjs";
import { mergeDownloadPayloads, mergeSourceText, splitBatches } from "../../lib/job-batches.mjs";

async function readBatchResponse(response, fallbackMessage) {
  if (response.ok) return response;
  const payload = await response.json().catch(() => null);
  throw new Error(payload?.error || fallbackMessage);
}

export function useJobExportActions({
  selectedIds,
  downloadableIds,
  capabilities,
  batchAction,
  setBatchAction,
  setError,
  request,
}) {
  const downloadSelected = useCallback(async () => {
    if (!capabilities.canDownload || batchAction) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const selected = [...downloadableIds];
    const payloads = [];
    setBatchAction("download");
    try {
      for (const ids of splitBatches(selected)) {
        const response = await readBatchResponse(await consoleFetch("/api/jobs/download-batch", {
          method: "POST",
          body: JSON.stringify({ ids }),
          signal: controller.signal,
        }), "批量下载失败");
        payloads.push(await response.json());
        if (!request.isCurrent("batch-action", controller)) return;
      }
      const merged = mergeDownloadPayloads(payloads);
      const output = merged.type === "authorization-results"
        ? { ...merged, exported_at: new Date().toISOString() }
        : {
          type: "sub2api-data",
          version: 1,
          exported_at: new Date().toISOString(),
          ...merged,
        };
      const response = new Response(JSON.stringify(output), {
        headers: { "content-type": "application/json" },
      });
      await saveDownloadResponse(
        response,
        `${output.type === "authorization-results"
          ? "chatgpt-authorization-results"
          : "sub2api-import-oauth"}-${capabilities.downloadable}-accounts-${localTimestamp()}.json`,
      );
      if (request.isCurrent("batch-action", controller)) setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) setError(error.message);
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [
    batchAction,
    capabilities.canDownload,
    capabilities.downloadable,
    downloadableIds,
    request,
    selectedIds,
    setBatchAction,
    setError,
  ]);

  const exportSource = useCallback(async () => {
    if (!selectedIds.size || batchAction) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const selected = [...selectedIds];
    const parts = [];
    setBatchAction("source");
    try {
      for (const ids of splitBatches(selected)) {
        const response = await readBatchResponse(await consoleFetch("/api/jobs/export-source", {
          method: "POST",
          body: JSON.stringify({ ids }),
          signal: controller.signal,
        }), "原始信息导出失败");
        parts.push(await response.text());
        if (!request.isCurrent("batch-action", controller)) return;
      }
      const response = new Response(mergeSourceText(parts), {
        headers: { "content-type": "text/plain" },
      });
      await saveDownloadResponse(
        response,
        `chatgpt-account-source-${selectedIds.size}-accounts-${localTimestamp()}.txt`,
      );
      if (request.isCurrent("batch-action", controller)) setError("");
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) setError(error.message);
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      if (current) setBatchAction("");
    }
  }, [batchAction, request, selectedIds, setBatchAction, setError]);

  return { downloadSelected, exportSource };
}
