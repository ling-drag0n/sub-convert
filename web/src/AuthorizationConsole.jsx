import React, { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, X } from "lucide-react";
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
import { TaskToolbar } from "./authorization-console/components/TaskToolbar.jsx";
import "./console.css";
const POLL_INTERVAL_MS = 900;
export default function AuthorizationConsole({ onSnapshot, onConvert }) {
  const viewRootRef = useRef(null);
  const [email, setEmail] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [batchError, setBatchError] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState("");
  const [emailFilter, setEmailFilter] = useState([]);
  const [page, setPage] = useState(1);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [accountProxyUrl, setAccountProxyUrl] = useState("");
  const bootstrap = useConsoleBootstrap();
  const { ready, features, identity, modules, error: bootstrapError, retry: retryBootstrap } = bootstrap;
  const scope = `${identity.kind}:${identity.scope || identity.id || ""}`;
  useEffect(() => setAccountProxyUrl(""), [scope]);
  const query = useJobQuery({
    ready: ready && !["visitor", "invalid"].includes(identity.kind), scope, page, emailFilter,
    onSnapshot,
    onPageClamp: setPage,
    intervalMs: POLL_INTERVAL_MS,
  });
  const selection = useJobSelection({
    jobs: query.jobs,
    selectionIndex: query.selectionIndex,
    page,
    setPage,
    scope,
  });
  const settings = useSettingsController({
    ready,
    features,
    identity,
    setError,
    setNotice,
    accountProxyUrl,
    setAccountProxyUrl,
  });
  const actions = useJobActions({
    form: { email, setEmail, batchText, setBatchText },
    query: { page, setPage, setJobs: query.setJobs, stats: query.stats },
    selection: {
      selectedIds: selection.selectedIds,
      selectedJobs: selection.selectedJobs,
      capabilities: selection.capabilities,
      clear: selection.clear,
      remove: selection.remove,
    },
    settings: {
      accountProxyUrl,
      sub2apiReady: Boolean(features.sub2apiConfigured),
      openSub2Api: settings.openSub2Api,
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
    setFilterText(emailFilter.join("\n"));
    setFilterOpen(true);
  }
  function applyFilter(event) {
    event.preventDefault();
    try {
      const next = parseEmailFilter(filterText);
      setEmailFilter(next);
      selection.clear();
      selection.setExpandedJobId(null);
      setPage(1);
      setFilterError("");
      setFilterOpen(false);
    } catch (filterError) {
      setFilterError(filterError.message);
    }
  }
  function clearFilter() {
    setEmailFilter([]);
    setFilterText("");
    selection.clear();
    selection.setExpandedJobId(null);
    setPage(1);
    setFilterError("");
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

  const mailSummary = settings.formatMailRequestSummary(settings.mailSettings);
  const sub2apiReady = Boolean(features.sub2apiConfigured);
  const showSelection = Boolean(features.bulkActions && query.jobs.length);

  return (
    <section ref={viewRootRef} className="authorization-console" aria-label="授权任务控制台">
      <AuthorizationHeader stats={query.stats} />
      <section className="workspace">
        <TaskToolbar
          email={email}
          ready={ready && modules.authorization === true}
          busy={actions.busy}
          emailFilter={emailFilter}
          pagination={query.pagination}
          onEmailChange={setEmail}
          onCreate={actions.createJob}
          onOpenBatch={openBatch}
          onOpenFilter={openFilter}
          onClearFilter={clearFilter}
        />
        <ConfigurationPanel
          ready={ready}
          activeSmsProvider={settings.activeSmsProvider}
          mailSettings={settings.mailSettings}
          mailSummary={mailSummary}
          sub2apiSettings={settings.sub2apiSettings}
          monitorStatus={settings.monitorStatus}
          features={features}
          isAdmin={identity?.kind === "admin"}
          smsProviderAvailable={settings.smsDefinitions.length > 0}
          accountProxyUrl={accountProxyUrl}
          onOpenSms={settings.openSms}
          onOpenMail={settings.openMail}
          onOpenSub2Api={settings.openSub2Api}
          onCheckMonitor={settings.checkMonitor}
          onProxyChange={setAccountProxyUrl}
        />
        {visibleError && (
          <div className="global-error" role="alert">
            <CircleAlert size={17} />
            <span>{visibleError}</span>
            {bootstrapError && <button type="button" className="selection-text-button" onClick={retryBootstrap}>重试连接</button>}
            <button type="button" onClick={() => setError("")} title="关闭" aria-label="关闭错误提示"><X size={16} /></button>
          </div>
        )}
        {notice && (
          <div className="global-success" role="status">
            <Check size={17} />
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice("")} title="关闭" aria-label="关闭成功提示"><X size={16} /></button>
          </div>
        )}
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
            onDownload={actions.downloadSelected}
            onConvert={() => onConvert?.(selection.selectedJobs.filter((job) => job.canDownload).map((job) => job.id))}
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
            filtered={emailFilter.length > 0}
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
            sub2apiUploadAvailable={Boolean(features.sub2apiUpload && sub2apiReady)}
            totpSetupAvailable={Boolean(features.totpSetup)}
            passwordAddAvailable={Boolean(features.passwordAdd)}
            forceReloginAvailable={Boolean(features.forceRelogin)}
            retryAvailable={features.retry === true}
            regenerateAvailable={features.regenerate === true}
            accountProxyUrl={accountProxyUrl}
            onConvert={(ids) => onConvert?.(ids)}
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
