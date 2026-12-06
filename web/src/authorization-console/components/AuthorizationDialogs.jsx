import React from "react";
import { BatchDialog, FilterDialog } from "./BatchDialogs.jsx";
import { MailRequestDialog } from "./MailRequestDialog.jsx";
import { SmsProviderDialog } from "./SmsProviderDialog.jsx";
import { Sub2ApiDialog } from "./Sub2ApiDialog.jsx";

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
          options={settings.smsOptions}
          loading={settings.smsLoading}
          error={settings.smsError}
          onChangeProvider={settings.updateSmsProvider}
          onChangeField={settings.updateSmsField}
          onLoadOptions={settings.loadSmsOptions}
          onClose={() => settings.setSmsOpen(false)}
          onSave={settings.saveSms}
        />
      )}
      {settings.mailOpen && (
        <MailRequestDialog
          settings={settings.mailDraft}
          error={settings.mailError}
          saving={settings.mailSaving}
          onChange={(values) => settings.setMailDraft((current) => ({ ...current, ...values }))}
          onClose={() => settings.setMailOpen(false)}
          onSave={settings.saveMail}
        />
      )}
      {settings.sub2apiOpen && (
        <Sub2ApiDialog
          settings={settings.sub2apiDraft}
          groups={settings.sub2apiGroups}
          proxies={settings.sub2apiProxies}
          monitorStatus={settings.monitorStatus}
          features={settings.features}
          loading={settings.sub2apiLoading}
          saving={settings.sub2apiSaving}
          checking={settings.monitorChecking}
          error={settings.sub2apiError}
          onChange={settings.updateSub2Api}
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

function formatMonitorResult(result) {
  if (!result || typeof result !== "object") return "号池巡检已完成";
  const parts = [`检查 ${Number(result.checked || 0)} 条异常记录`];
  if (result.started) parts.push(`已启动自动修复 ${result.started} 条`);
  if (result.updated) parts.push(`已更新 ${result.updated} 条`);
  if (result.blocked) parts.push(`永久跳过 ${result.blocked} 条`);
  if (result.ineligible) parts.push(`需人工 ${result.ineligible} 条`);
  if (result.missingTask) parts.push(`本地无任务 ${result.missingTask} 条`);
  if (result.busy) parts.push(`正在运行 ${result.busy} 条`);
  if (result.cooldown) parts.push(`冷却中 ${result.cooldown} 条`);
  return parts.join("，");
}
