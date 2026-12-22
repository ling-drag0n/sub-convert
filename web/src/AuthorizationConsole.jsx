import React, { useCallback, useRef, useState } from "react";
import { Feedback } from "./ui/Feedback.jsx";
import { useModalFocus } from "./hooks/use-modal-focus.js";
import { useConsoleBootstrap } from "./authorization-console/hooks/use-console-bootstrap.mjs";
import { useJobActions } from "./authorization-console/hooks/use-job-actions.mjs";
import { useJobQuery } from "./authorization-console/hooks/use-job-query.mjs";
import { useJobSelection } from "./authorization-console/hooks/use-job-selection.mjs";
import { useSettingsController } from "./authorization-console/hooks/use-settings-controller.mjs";
import { parseEmailFilter } from "./authorization-console/model/jobs.mjs";
import { AuthorizationHeader } from "./authorization-console/components/AuthorizationHeader.jsx";
import { AuthorizationDialogs } from "./authorization-console/components/AuthorizationDialogs.jsx";
import { ConfigurationPanel } from "./authorization-console/components/ConfigurationPanel.jsx";
import { JobTable } from "./authorization-console/components/JobTable.jsx";
import { Pagination } from "./authorization-console/components/Pagination.jsx";
import { SelectionToolbar } from "./authorization-console/components/SelectionToolbar.jsx";
import { TaskFilters, TaskToolbar } from "./authorization-console/components/TaskToolbar.jsx";
import { usePersonalSettings } from "./personal-settings.mjs";
import "./console.css";
const POLL_INTERVAL_MS = 900;
export default function AuthorizationConsole({ onSnapshot, onConvert }) {
  const bootstrap = useConsoleBootstrap();
  const { identity } = bootstrap;
  const scope = `${identity.kind}:${identity.scope || identity.id || ""}`;
  return <TaskWorkspace key={scope} scope={scope} bootstrap={bootstrap} onSnapshot={onSnapshot} onConvert={onConvert} />;
}
function TaskWorkspace({ scope, bootstrap, onSnapshot, onConvert }) {
  const viewRootRef = useRef(null);
  const [email, setEmail] = useState("");
  const [batchOpen, setBatchOpen] = useState(false), [batchText, setBatchText] = useState("");
  const [batchError, setBatchError] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState("");
  const [page, setPage] = useState(1);
  const [error, setError] = useState(""), [authorizationMode, setAuthorizationMode] = useState("oauth");
  const [notice, showNotice] = useState(null);
  const setNotice = useCallback((message, tone = "ok") => {
    showNotice(message ? { message, tone } : null);
  }, []);
  const { ready: bootstrapReady, features, identity, modules, error: bootstrapError, retry: retryBootstrap } = bootstrap;
  const ready = bootstrapReady && !["visitor", "invalid"].includes(identity.kind);
  const personalSettings = usePersonalSettings(scope);
  const accountProxyUrl = String(personalSettings.proxyUrl || "");
  const query = useJobQuery({
    ready, scope, page, setPage, onSnapshot,
    intervalMs: POLL_INTERVAL_MS,
  });
  const selection = useJobSelection({
    jobs: query.jobs,
    selectionIndex: query.selectionIndex,
    page,
    setPage,
    scope: query.selectionScope,
  });
  const settings = useSettingsController({
    ready,
    features,
    identity,
    scope,
    setError,
    setNotice,
    accountProxyUrl,
  });
  const actions = useJobActions({
    form: { email, setEmail, batchText, setBatchText },
    query: { page, setPage, setJobs: query.setJobs, stats: query.stats, reload: query.reload },
    selection: {
      selectedIds: selection.selectedIds,
      selectedJobs: selection.selectedJobs,
      capabilities: selection.capabilities,
      clear: selection.clear,
      remove: selection.remove,
    },
    settings: {
      accountProxyUrl,
      integrations: settings.integrationPayload,
      authorizationMode,
      sub2apiReady: settings.sub2apiReady,
    },
    ui: { setBatchError, setError, setNotice },
  });
  function closeActiveDialog() {
    if (actions.batchBusy || settings.mailSaving || settings.sub2apiSaving) return;
    settings.setSmsOpen(false);
    settings.setMailOpen(false);
    settings.setSub2apiOpen(false);
    setBatchOpen(false);
    setFilterOpen(false);
  }
  const modalOpen = settings.smsOpen || settings.mailOpen || settings.sub2apiOpen || batchOpen || filterOpen;
  useModalFocus(modalOpen, closeActiveDialog, viewRootRef);
  const visibleError = error || query.error || bootstrapError;
  function openBatch() {
    setBatchError("");
    setBatchOpen(true);
  }
  function openFilter() {
    setFilterError("");
    setFilterText(query.filters.emails.join("\n"));
    setFilterOpen(true);
  }
  function applyFilter(event) {
    event.preventDefault();
    try {
      query.changeFilters({ emails: parseEmailFilter(filterText) });
      setFilterError("");
      setFilterOpen(false);
    } catch (filterError) {
      setFilterError(filterError.message);
    }
  }
  async function submitBatch(event) {
    const created = await actions.createBatch(event);
    if (created) {
      setBatchError("");
      setBatchOpen(false);
    }
  }
  function toggleLogs(jobId) {
    selection.setExpandedJobId((current) => (current === jobId ? null : jobId));
  }
  const showSelection = Boolean(features.bulkActions && query.jobs.length);
  return (
    <section ref={viewRootRef} className="authorization-console" aria-label="授权任务控制台">
      <AuthorizationHeader stats={query.stats} />
      <section className="workspace">
        <TaskToolbar
          email={email}
          ready={ready && modules.authorization === true}
          busy={actions.busy}
          filtered={query.filtered}
          pagination={query.pagination} promotionOptions={query.promotionOptions}
          onEmailChange={setEmail}
          onCreate={actions.createJob}
          onOpenBatch={openBatch}
        />
        <ConfigurationPanel
          ready={ready}
          activeSmsProvider={settings.activeSmsProvider}
          mailSettings={settings.mailSettings}
          mailSummary={settings.mailSummary}
          mailSource={settings.mailSource}
          sub2apiSettings={settings.sub2apiSettings}
          sub2apiSource={settings.sub2apiSource}
          sub2apiSummary={settings.sub2apiSummary}
          monitorStatus={settings.monitorStatus}
          monitorError={settings.monitorError}
          features={features}
          mailAvailable={modules.authorization === true || modules.account_setup === true}
          smsSource={settings.smsSource}
          smsProviderAvailable={settings.smsDefinitions.length > 0}
          accountProxyUrl={accountProxyUrl}
          authorizationMode={authorizationMode}
          onAuthorizationModeChange={setAuthorizationMode}
          authorizationModeDisabled={actions.busy || actions.batchBusy}
          onOpenSms={settings.openSms}
          onOpenMail={settings.openMail}
          onOpenSub2Api={settings.openSub2Api}
          onCheckMonitor={settings.checkMonitor}
          onProxyChange={settings.setAccountProxyUrl}
        />
        {visibleError && (
          <Feedback
            message={visibleError}
            actions={bootstrapError && <button type="button" className="selection-text-button" onClick={retryBootstrap}>重试连接</button>}
            onClose={error ? () => setError("") : undefined}
          />
        )}
        {notice && (
          <Feedback tone={notice.tone} message={notice.message} onClose={() => setNotice("")} />
        )}
        <TaskFilters
          ready={ready} filters={query.filters} promotionOptions={query.promotionOptions}
          onChange={query.changeFilters} onOpenFilter={openFilter}
        />
        {showSelection && (
          <SelectionToolbar
            features={features}
            jobsCount={query.jobs.length}
            selectedCount={selection.selectedIds.size}
            downloadableCount={selection.capabilities.downloadable}
            pageAllSelected={selection.pageAllSelected}
            batchAction={actions.batchAction}
            stats={query.stats}
            capabilities={selection.capabilities}
            onTogglePage={selection.togglePage}
            onClear={selection.clear}
            onCancelAll={actions.cancelAll}
            onDownload={actions.downloadSelected} onCopySession={actions.copySessions} onCopyAt={actions.copyAccessTokens} onCheckPromotions={actions.checkPromotionsSelected}
            onConvert={() => onConvert?.(selection.selectedJobs.filter((job) => job.canDownload && (job.resultAuthorizationMode || job.authorizationMode) !== "web").map((job) => job.id))}
            onUpload={() => actions.uploadSelected(selection.selectedJobs)}
            onReauthorize={actions.reauthorizeSelected}
            onSetupTotp={actions.setupTotpSelected}
            onAddPassword={actions.addPasswordSelected}
            onForceRelogin={actions.forceReloginSelected}
            onExportSource={actions.exportSource}
            onDelete={actions.deleteSelected}
          />
        )}
        <JobTable
            jobs={query.jobs}
            filtered={query.filtered}
            loading={ready && !query.pagination}
            retrying={Boolean(query.error)}
            sort={query.sort}
            onSort={query.toggleSort}
            allPageSelected={selection.pageAllSelected}
            onTogglePage={selection.togglePage}
            selectedJobIds={selection.selectedIds}
            expandedJobId={selection.expandedJobId}
            onToggleLogs={toggleLogs}
            onError={setError}
            onToggleSelected={selection.toggle}
            selectionSupported={Boolean(features.bulkActions)}
            smsProviderAvailable={settings.smsDefinitions.length > 0}
            smsProvider={settings.activeSmsProvider}
            onUpload={actions.uploadSelected}
            sub2apiUploadAvailable={Boolean(features.sub2apiUpload && settings.sub2apiReady)}
            totpSetupAvailable={Boolean(features.totpSetup)}
            passwordAddAvailable={Boolean(features.passwordAdd)}
            forceReloginAvailable={Boolean(features.forceRelogin)}
            retryAvailable={features.retry === true}
            regenerateAvailable={features.regenerate === true}
            accountProxyUrl={accountProxyUrl}
            integrations={settings.integrationPayload}
            authorizationMode={authorizationMode}
            onConvert={(ids) => onConvert?.(ids)} onCheckPromotion={actions.checkPromotion}
            promotionCheckingIds={actions.promotionCheckingIds} promotionsAvailable={features.promotions !== false}
        />
        {features.pagination && <Pagination pagination={query.pagination} onPageChange={setPage} />}
      </section>
      <AuthorizationDialogs
        settings={{ ...settings, features }}
        actions={actions}
        batchOpen={batchOpen}
        batchText={batchText}
        batchError={batchError}
        onBatchChange={setBatchText}
        onBatchClose={() => setBatchOpen(false)}
        onBatchSubmit={submitBatch}
        filterOpen={filterOpen}
        filterText={filterText}
        filterError={filterError}
        onFilterChange={setFilterText}
        onFilterClose={() => setFilterOpen(false)}
        onFilterSubmit={applyFilter}
      />
    </section>
  );
}
