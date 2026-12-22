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
    integrations: settings.integrations,
    authorizationMode: settings.authorizationMode,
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
    query: { setJobs: query.setJobs, stats: query.stats, reload: query.reload },
    settings: {
      accountProxyUrl: settings.accountProxyUrl,
      integrations: settings.integrations,
      authorizationMode: settings.authorizationMode,
      sub2apiReady: settings.sub2apiReady,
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
