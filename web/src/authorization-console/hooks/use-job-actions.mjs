import { useJobBulkActions } from "./use-job-bulk-actions.mjs";
import { useJobCreation } from "./use-job-creation.mjs";
import { useRequestRegistry } from "./use-request-registry.mjs";

export function useJobActions({ form, query, selection, settings, ui }) {
  const request = useRequestRegistry();
  const creation = useJobCreation({
    ...form,
    page: query.page,
    setPage: query.setPage,
    setJobs: query.setJobs,
    accountProxyUrl: settings.accountProxyUrl,
    setBatchError: ui.setBatchError,
    setError: ui.setError,
    request,
  });
  const bulk = useJobBulkActions({
    selection: {
      selectedIds: selection.selectedIds,
      selectedJobs: selection.selectedJobs,
      capabilities: selection.capabilities,
      clear: selection.clear,
      remove: selection.remove,
    },
    query: { setJobs: query.setJobs, stats: query.stats },
    settings: {
      accountProxyUrl: settings.accountProxyUrl,
      sub2apiReady: settings.sub2apiReady,
      openSub2Api: settings.openSub2Api,
    },
    ui: { setError: ui.setError, setNotice: ui.setNotice },
    request,
  });

  return {
    ...creation,
    ...bulk,
    selectedJobs: selection.selectedJobs,
  };
}
