import React from "react";
import { Check, CircleAlert, LoaderCircle, RefreshCw, ShieldCheck, X } from "lucide-react";
import { formatSub2ApiProxy } from "../model/settings.mjs";

export function Sub2ApiDialog({
  settings,
  source = "default",
  defaultConfigured = false,
  personalConfigured = false,
  isAdmin = false,
  groups,
  proxies,
  monitorStatus,
  monitorError = "",
  features,
  loading,
  saving,
  checking,
  error,
  onChange,
  onSourceChange,
  onClearPersonal,
  onToggleGroup,
  onSelectAll,
  onClearGroups,
  onLoadOptions,
  onCheck,
  onClose,
  onSave,
  formatMonitorResult,
}) {
  const selectedIds = new Set(settings.groupIds);
  const groupOptions = new Map(groups.map((group) => [String(group.id), group.name]));
  const allSelected = groups.every((group) => selectedIds.has(String(group.id)));
  for (const id of selectedIds) {
    if (!groupOptions.has(id)) groupOptions.set(id, "未加载或不在候选中");
  }
  const missingProxy = settings.proxyId && !proxies.some((proxy) => String(proxy.id) === settings.proxyId);
  const monitorServerError = String(monitorStatus?.lastError || "").trim();
  const monitorRequestError = String(monitorError || "").trim();
  const monitorStateUnavailable = Boolean(monitorRequestError);
  const showMonitorStatus = source === "default"
    && isAdmin
    && features.sub2apiMonitor
    && (monitorStateUnavailable || monitorStatus.configured || monitorServerError);
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <form className="batch-dialog sub2api-settings-dialog" onSubmit={onSave} role="dialog" aria-modal="true" aria-labelledby="sub2api-settings-title">
        <div className="dialog-header">
          <div><h2 id="sub2api-settings-title">Sub2API 配置</h2><span>{isAdmin ? "选择管理员后台默认或仅保存在本机的个人配置" : "仅保存在本机的个人配置"}</span></div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </div>
        {isAdmin && <div className="provider-tabs" role="tablist" aria-label="Sub2API 配置来源">
          <button type="button" role="tab" aria-selected={source === "default"} className={source === "default" ? "active" : ""} onClick={() => onSourceChange?.("default")}>
            管理员后台默认 {defaultConfigured ? "· 已配置" : "· 未配置"}
          </button>
          <button type="button" role="tab" aria-selected={source === "personal"} className={source === "personal" ? "active" : ""} onClick={() => onSourceChange?.("personal")}>
            本机个人 {personalConfigured ? "· 已保存" : ""}
          </button>
        </div>}
        {source === "personal" && <div className="provider-config-grid sub2api-config-grid">
          <label className="settings-field wide-settings-field">
            <span>Sub2API 后端地址</span>
            <input type="url" value={settings.baseUrl} onChange={(event) => onChange({ baseUrl: event.target.value })} placeholder="例如 https://sub2api.example.com" autoComplete="url" />
          </label>
          <label className="settings-field wide-settings-field">
            <span>Sub2API 管理 API Key</span>
            <input type="password" value={settings.adminApiKey} onChange={(event) => onChange({ adminApiKey: event.target.value })} placeholder="输入你自己的 Sub2API 管理 API Key" autoComplete="off" />
          </label>
          <fieldset className="settings-field wide-settings-field sub2api-group-field">
            <legend>目标号池（可多选）</legend>
            <section className="sub2api-group-picker" aria-label="目标号池">
              {groupOptions.size ? Array.from(groupOptions, ([id, name]) => (
                <label key={id} className="sub2api-group-option">
                  <input type="checkbox" checked={selectedIds.has(id)} onChange={(event) => onToggleGroup(id, event.target.checked)} />
                  <span>{name}</span><small>ID: {id}</small>
                </label>
              )) : <div className="sub2api-group-empty">暂无可选号池</div>}
            </section>
            <section className="sub2api-group-selection" aria-label="号池选择操作">
              <span>已选 {settings.groupIds.length} 个</span>
              <button type="button" onClick={onSelectAll} disabled={!groups.length || allSelected}>全选</button>
              <button type="button" onClick={onClearGroups} disabled={!settings.groupIds.length}>清空</button>
            </section>
          </fieldset>
          <label className="settings-field wide-settings-field">
            <span>代理 IP</span>
            <select value={settings.proxyId} onChange={(event) => onChange({ proxyId: event.target.value })}>
              <option value="">使用账号原配置</option>
              {missingProxy && <option value={settings.proxyId}>代理 ID: {settings.proxyId}（未加载或不在候选中）</option>}
              {proxies.map((proxy) => <option key={proxy.id} value={String(proxy.id)}>{formatSub2ApiProxy(proxy)}</option>)}
            </select>
          </label>
          <label className="settings-field">
            <span>Codex 指纹收敛</span>
            <select value={settings.codexFingerprintMode} onChange={(event) => onChange({ codexFingerprintMode: event.target.value })}>
              <option value="off">关闭</option><option value="device">设备级</option><option value="session">会话级</option><option value="full">完整</option>
            </select>
          </label>
          <label className="settings-field">
            <span>并发数</span>
            <input value={settings.concurrency} onChange={(event) => onChange({ concurrency: event.target.value })} inputMode="numeric" />
          </label>
          <label className="settings-field">
            <span>模型白名单</span>
            <input value={settings.modelWhitelist} onChange={(event) => onChange({ modelWhitelist: event.target.value })} placeholder="可选，逗号分隔" />
          </label>
        </div>}
        {source === "personal" && <div className="dialog-hint">仅使用你填写的 Sub2API 目标与密钥，配置保存在当前浏览器，并随执行请求发送；个人配置只用于查询和上传，不启用后台巡检。</div>}
        {source === "default" && isAdmin && <div className="dialog-hint">后台巡检在管理员设置中启用；请先用后台默认配置上传管理员任务，建立远端账号与空间的关联。</div>}
        {showMonitorStatus && (
          <div className={`sub2api-monitor-status ${monitorStateUnavailable || monitorServerError ? "error" : ""}`} role="status">
            {monitorStateUnavailable || monitorServerError ? <CircleAlert size={15} /> : <ShieldCheck size={15} />}
            <span>{monitorStateUnavailable
              ? `状态获取失败：${monitorRequestError}（上次状态，仅供参考）`
              : monitorServerError
                ? `巡检异常：${monitorServerError}`
                : monitorStatus.lastCheckAt ? formatMonitorResult(monitorStatus.lastResult) : "尚未执行号池巡检"}</span>
          </div>
        )}
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-actions sub2api-dialog-actions">
          {source === "personal" && <button type="button" className="secondary-button" onClick={onLoadOptions} disabled={loading}>{loading ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}刷新号池</button>}
          {source === "default" && isAdmin && features.sub2apiMonitor && monitorStatus.enabled && !monitorStateUnavailable && <button type="button" className="secondary-button" onClick={onCheck} disabled={checking || monitorStatus.running}>{checking || monitorStatus.running ? <LoaderCircle className="spin" size={16} /> : <ShieldCheck size={16} />}立即巡检</button>}
          <span className="dialog-actions-spacer" />
          {source === "personal" && personalConfigured && <button type="button" className="selection-text-button" onClick={onClearPersonal} disabled={saving}>清除本机配置</button>}
          <button type="button" className="cancel-button" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="primary-button" disabled={saving}>{saving ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}{source === "personal" ? "保存到本机" : "使用后台默认"}</button>
        </div>
      </form>
    </div>
  );
}
