import { useCallback } from "react";
import { loadAuthorizationCopyText } from "../adapters/copy-results.mjs";
import { writeClipboardText } from "../../lib/clipboard.mjs";

export function useJobCopyActions({ selection, state, ui, request }) {
  const { selectedIds, selectedJobs, capabilities } = selection;
  const { batchAction, setBatchAction } = state;
  const { setError, setNotice } = ui;
  const copySelected = useCallback(async (kind) => {
    const eligible = kind === "session" ? capabilities.canCopySession : capabilities.canCopyAt;
    if (!eligible || batchAction) return;
    const controller = request.start("batch-action");
    if (!controller) return;
    const assertCurrent = () => {
      if (!request.isCurrent("batch-action", controller)) {
        throw new DOMException("Aborted", "AbortError");
      }
    };
    const jobIndex = new Map(selectedJobs.map((job) => [job.id, job]));
    const jobs = [...selectedIds].map((id) => jobIndex.get(id));
    setBatchAction(`copy-${kind}`);
    setNotice("");
    setError("");
    try {
      const value = await loadAuthorizationCopyText(jobs, kind, {
        signal: controller.signal, assertCurrent,
      });
      assertCurrent();
      await writeClipboardText(value);
      if (request.isCurrent("batch-action", controller)) {
        setNotice(`已复制 ${jobs.length} 个账号的 ${kind === "session" ? "Session JSON" : "AT"}`);
      }
    } catch (error) {
      if (request.isCurrent("batch-action", controller)) setError(error.message);
    } finally {
      const current = request.isCurrent("batch-action", controller);
      request.finish("batch-action", controller);
      controller.abort();
      if (current) setBatchAction("");
    }
  }, [batchAction, capabilities.canCopyAt, capabilities.canCopySession, request, selectedIds, selectedJobs,
    setBatchAction, setError, setNotice]);
  return {
    copySessions: useCallback(() => copySelected("session"), [copySelected]),
    copyAccessTokens: useCallback(() => copySelected("at"), [copySelected]),
  };
}
