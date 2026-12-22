import React from "react";
import { BadgePercent, Ban, Copy, Download, FileText, KeyRound, LoaderCircle, LogIn, RefreshCw, Send, ShieldCheck, Trash2 } from "lucide-react";

export function SelectionToolbar({
  features,
  jobsCount,
  selectedCount,
  downloadableCount,
  pageAllSelected,
  batchAction,
  stats,
  capabilities,
  onTogglePage,
  onClear,
  onCancelAll,
  onDownload,
  onCopySession,
  onCopyAt,
  onConvert,
  onUpload,
  onReauthorize,
  onSetupTotp,
  onAddPassword,
  onForceRelogin,
  onExportSource,
  onDelete,
  onCheckPromotions,
}) {
  return (
    <div className="selection-toolbar">
      <div className="selection-summary">
        <span>当前页 {jobsCount} 条，跨页已选 {selectedCount} 条，可下载 {downloadableCount} 条</span>
        <button type="button" className="selection-text-button" onClick={onTogglePage} disabled={!jobsCount}>{pageAllSelected ? "取消本页全选" : "本页全选"}</button>
        <button type="button" className="selection-text-button" onClick={onClear} disabled={!selectedCount}>清除选择</button>
      </div>
      <div className="bulk-actions">
        {features.cancelAll && <button type="button" className="stop-all-button" onClick={onCancelAll} disabled={!(stats.active || stats.queued) || Boolean(batchAction)}>{batchAction === "cancel-all" ? <LoaderCircle className="spin" size={16} /> : <Ban size={16} />}停止全部</button>}
        <button type="button" className="download-button" onClick={onDownload} disabled={!capabilities.canDownload || Boolean(batchAction)}>{batchAction === "download" ? <LoaderCircle className="spin" size={16} /> : <Download size={16} />}批量下载</button>
        <button type="button" className="secondary-button bulk-button" onClick={onCopySession} disabled={!capabilities.canCopySession || Boolean(batchAction)} title="复制原始 Web Session JSON，每个账号一行">{batchAction === "copy-session" ? <LoaderCircle className="spin" size={16} /> : <Copy size={16} />}复制 Session</button>
        <button type="button" className="secondary-button bulk-button" onClick={onCopyAt} disabled={!capabilities.canCopyAt || Boolean(batchAction)} title="复制纯 AT，每个账号一行">{batchAction === "copy-at" ? <LoaderCircle className="spin" size={16} /> : <Copy size={16} />}复制 AT</button>
        {features.promotions !== false && <button type="button" className="secondary-button bulk-button" onClick={onCheckPromotions} disabled={!capabilities.canCheckPromotions || Boolean(batchAction)} title="使用当前 Web Session 检测所选账号的优惠和试用资格">{batchAction === "promotion-check" ? <LoaderCircle className="spin" size={16} /> : <BadgePercent size={16} />}检测所选优惠</button>}
        <button type="button" className="secondary-button bulk-button" onClick={onConvert} disabled={!capabilities.canConvert}><FileText size={16} />送到格式转换</button>
        {features.sub2apiUpload && <button type="button" className="secondary-button bulk-button" onClick={onUpload} disabled={!capabilities.canUpload || Boolean(batchAction)}>{batchAction === "upload" ? <LoaderCircle className="spin" size={16} /> : <Send size={16} />}上传 Sub2API</button>}
        {(features.retry || features.regenerate) && <button type="button" className="regenerate-button bulk-button" onClick={onReauthorize} disabled={!capabilities.canReauthorize || Boolean(batchAction)}>{batchAction === "reauthorize" ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}批量重新授权</button>}
        {features.forceRelogin && <button type="button" className="relogin-button bulk-button" onClick={onForceRelogin} disabled={!capabilities.canForceRelogin || Boolean(batchAction)}>{batchAction === "relogin" ? <LoaderCircle className="spin" size={16} /> : <LogIn size={16} />}批量重新登录并授权</button>}
        {features.totpSetup && <button type="button" className="secondary-button bulk-button" onClick={onSetupTotp} disabled={!capabilities.canSetupTotp || Boolean(batchAction)}>{batchAction === "setup-2fa" ? <LoaderCircle className="spin" size={16} /> : <ShieldCheck size={16} />}批量设置 2FA</button>}
        {features.passwordAdd && <button type="button" className="secondary-button bulk-button" onClick={onAddPassword} disabled={!capabilities.canAddPassword || Boolean(batchAction)}>{batchAction === "add-password" ? <LoaderCircle className="spin" size={16} /> : <KeyRound size={16} />}批量添加密码</button>}
        {features.sourceExport && <button type="button" className="secondary-button bulk-button" onClick={onExportSource} disabled={!selectedCount || Boolean(batchAction)}>{batchAction === "source" ? <LoaderCircle className="spin" /> : <FileText size={16} />}导出原始信息</button>}
        <button type="button" className="delete-button bulk-button" onClick={onDelete} disabled={!selectedCount || Boolean(batchAction)}>{batchAction === "delete" ? <LoaderCircle className="spin" size={16} /> : <Trash2 size={16} />}批量删除</button>
      </div>
    </div>
  );
}
