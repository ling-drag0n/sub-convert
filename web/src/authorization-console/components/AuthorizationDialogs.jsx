import React from "react";
import { BatchDialog, FilterDialog } from "./BatchDialogs.jsx";
import { MailRequestDialog } from "./MailRequestDialog.jsx";
import { SmsProviderDialog } from "./SmsProviderDialog.jsx";
import { Sub2ApiDialog } from "./Sub2ApiDialog.jsx";
import { formatMonitorResult } from "../model/formatting.mjs";

export function AuthorizationDialogs({
  settings,
  actions,
  batchOpen,
  batchText,
  batchError,
  onBatchChange,
  onBatchClose,
  onBatchSubmit,
  filterOpen,
  filterText,
  filterError,
  onFilterChange,
  onFilterClose,
  onFilterSubmit,
}) {
  return (
    <>
      {settings.smsOpen && (
        <SmsProviderDialog
          definitions={settings.smsDefinitions}
          provider={settings.draftSmsProvider}
          source={settings.smsSource}
          isAdmin={settings.isAdmin}
          defaultConfigured={settings.smsDefaultConfigured}
          personalConfigured={settings.smsPersonalConfigured}
          options={settings.smsOptions}
          loading={settings.smsLoading}
          optionsQueried={settings.smsOptionsQueried}
          optionsError={settings.smsOptionsError}
          error={settings.smsError}
          onChangeProvider={settings.updateSmsProvider}
          onChangeField={settings.updateSmsField}
          onSelectPriceOptions={settings.selectSmsPriceOptions}
          onSourceChange={settings.setSmsSource}
          onClearPersonal={settings.clearSmsPersonal}
          onLoadOptions={settings.loadSmsOptions}
          onClose={() => settings.setSmsOpen(false)}
          onSave={settings.saveSms}
        />
      )}
      {settings.mailOpen && (
        <MailRequestDialog
          settings={settings.mailDraft}
          source={settings.mailSource}
          isAdmin={settings.isAdmin}
          defaultConfigured={settings.mailDefaultConfigured}
          personalConfigured={settings.mailPersonalConfigured}
          error={settings.mailError}
          saving={settings.mailSaving}
          onChange={(values) => settings.setMailDraft((current) => ({ ...current, ...values }))}
          onSourceChange={settings.setMailSource}
          onClearPersonal={settings.clearMailPersonal}
          onClose={() => settings.setMailOpen(false)}
          onSave={settings.saveMail}
        />
      )}
      {settings.sub2apiOpen && (
        <Sub2ApiDialog
          settings={settings.sub2apiDraft}
          source={settings.sub2apiSource}
          defaultConfigured={settings.sub2apiDefaultConfigured}
          personalConfigured={settings.sub2apiPersonalConfigured}
          isAdmin={settings.isAdmin}
          groups={settings.sub2apiGroups}
          proxies={settings.sub2apiProxies}
          monitorStatus={settings.monitorStatus}
          monitorError={settings.monitorError}
          features={settings.features}
          loading={settings.sub2apiLoading}
          saving={settings.sub2apiSaving}
          checking={settings.monitorChecking}
          error={settings.sub2apiError}
          onChange={settings.updateSub2Api}
          onSourceChange={settings.setSub2apiSource}
          onClearPersonal={settings.clearSub2ApiPersonal}
          onToggleGroup={settings.toggleSub2ApiGroup}
          onSelectAll={settings.selectAllSub2ApiGroups}
          onClearGroups={settings.clearSub2ApiGroups}
          onLoadOptions={() => settings.loadSub2ApiOptions()}
          onCheck={settings.checkMonitor}
          onClose={() => settings.setSub2apiOpen(false)}
          onSave={settings.saveSub2Api}
          formatMonitorResult={formatMonitorResult}
        />
      )}
      {batchOpen && (
        <BatchDialog
          text={batchText}
          busy={actions.batchBusy}
          error={batchError}
          method={settings.mailSettings.method}
          onChange={onBatchChange}
          onClose={onBatchClose}
          onSubmit={onBatchSubmit}
        />
      )}
      {filterOpen && (
        <FilterDialog
          text={filterText}
          error={filterError}
          onChange={onFilterChange}
          onClose={onFilterClose}
          onSubmit={onFilterSubmit}
        />
      )}
    </>
  );
}
