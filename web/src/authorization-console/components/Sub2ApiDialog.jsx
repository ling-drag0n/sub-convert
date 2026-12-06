import React from "react";
import { Check, CircleAlert, LoaderCircle, RefreshCw, Send, ShieldCheck, X } from "lucide-react";
import { formatSub2ApiProxy } from "../model/settings.mjs";

export function Sub2ApiDialog({
  settings,
  groups,
  proxies,
  monitorStatus,
  features,
  loading,
  saving,
  checking,
  error,
  onChange,
  onToggleGroup,
  onSelectAll,
  onClearGroups,
  onLoadOptions,
  onCheck,
  onClose,
  onSave,
  formatMonitorResult,
}) {
  const allSelected = groups.length > 0 && groups.every((group) => settings.groupIds.includes(String(group.id)));
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <form className="batch-dialog sub2api-settings-dialog" onSubmit={onSave} role="dialog" aria-modal="true" aria-labelledby="sub2api-settings-title">
        <div className="dialog-header">
          <div><h2 id="sub2api-settings-title">Sub2API 配置</h2><span>管理员 Key 不写入任务文件或日志；启用监控后由本机服务保存</span></div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </div>
        <div className="provider-config-grid sub2api-config-grid">
          <label className="settings-field wide-settings-field">
            <span>Sub2API 后端地址</span>
            <input type="url" value={settings.baseUrl} onChange={(event) => onChange({ baseUrl: event.target.value })} placeholder="例如 http://127.0.0.1:8080" autoComplete="url" />
          </label>
          {features.sub2apiMonitor && (
            <label className="settings-field wide-settings-field sub2api-monitor-toggle">
              <input type="checkbox" checked={Boolean(settings.monitorEnabled)} onChange={(event) => onChange({ monitorEnabled: event.target.checked })} />
              <span><strong>每 5 分钟监控异常账号</strong><small>只自动处理上次完整登录未人工输入密码、邮箱码或登录 2FA 的任务</small></span>
            </label>
          )}
          <label className="settings-field wide-settings-field">
            <span>管理员 API Key</span>
            <input type="password" value={settings.adminApiKey} onChange={(event) => onChange({ adminApiKey: event.target.value })} placeholder={settings.adminApiKeyConfigured ? "已配置，留空保持" : "输入 sub2api 管理员 API Key"} autoComplete="off" />
          </label>
          <fieldset className="settings-field wide-settings-field sub2api-group-field">
            <legend>目标号池（可多选）</legend>
            <section className="sub2api-group-picker" aria-label="目标号池">
              {groups.length ? groups.map((group) => {
                const groupId = String(group.id);
                return (
                  <label key={group.id} className="sub2api-group-option">
                    <input type="checkbox" checked={settings.groupIds.includes(groupId)} onChange={(event) => onToggleGroup(groupId, event.target.checked)} />
                    <span>{group.name}</span><small>ID: {group.id}</small>
                  </label>
                );
              }) : <div className="sub2api-group-empty">暂无可选号池</div>}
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
        </div>
        <div className="dialog-hint">分组为空时，上传使用 Sub2API 默认号池，监控检查全部 OpenAI 账号；选择分组后只监控这些号池。</div>
        {features.sub2apiMonitor && monitorStatus.configured && (
          <div className={`sub2api-monitor-status ${monitorStatus.lastError ? "error" : ""}`}>
            <ShieldCheck size={15} />
            <span>{monitorStatus.lastError ? `上次巡检失败：${monitorStatus.lastError}` : monitorStatus.lastCheckAt ? formatMonitorResult(monitorStatus.lastResult) : "尚未执行号池巡检"}</span>
          </div>
        )}
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-actions sub2api-dialog-actions">
          <button type="button" className="secondary-button" onClick={onLoadOptions} disabled={loading}>{loading ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}刷新号池</button>
          {features.sub2apiMonitor && monitorStatus.enabled && <button type="button" className="secondary-button" onClick={onCheck} disabled={checking || monitorStatus.running}>{checking || monitorStatus.running ? <LoaderCircle className="spin" size={16} /> : <ShieldCheck size={16} />}立即巡检</button>}
          <span className="dialog-actions-spacer" />
          <button type="button" className="cancel-button" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="primary-button" disabled={saving}>{saving ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}保存配置</button>
        </div>
      </form>
    </div>
  );
}
