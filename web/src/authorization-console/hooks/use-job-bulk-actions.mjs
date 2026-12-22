import { useState } from "react";
import { useJobCommandActions } from "./use-job-command-actions.mjs";
import { useJobExportActions } from "./use-job-export-actions.mjs";
import { useJobCopyActions } from "./use-job-copy-actions.mjs";
import { useJobPromotionActions } from "./use-job-promotion-actions.mjs";

export function useJobBulkActions({ selection, query, settings, ui, request }) {
  const [batchAction, setBatchAction] = useState("");
  const state = { batchAction, setBatchAction };
  const commands = useJobCommandActions({ selection, query, settings, ui, state, request });
  const copy = useJobCopyActions({ selection, ui, state, request });
  const exports = useJobExportActions({
    selectedIds: selection.selectedIds,
    downloadableIds: selection.selectedJobs.filter((job) => job.canDownload).map((job) => job.id),
    capabilities: selection.capabilities,
    ...state,
    setError: ui.setError,
    request,
  });
  const promotions = useJobPromotionActions({ selection, query, ui, state, request });

  return { batchAction, ...commands, ...exports, ...copy, ...promotions };
}
