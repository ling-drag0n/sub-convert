import React from "react";
import { Check, CircleAlert, LoaderCircle, X } from "lucide-react";

export function MailRequestDialog({
  settings,
  source = "default",
  isAdmin = false,
  defaultConfigured = false,
  personalConfigured = false,
  error,
  saving,
  onChange,
  onSourceChange,
  onClearPersonal,
  onClose,
  onSave,
}) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !saving) onClose();
    }}>
      <form className="batch-dialog mail-request-settings-dialog" onSubmit={onSave} role="dialog" aria-modal="true" aria-labelledby="mail-request-settings-title">
        <div className="dialog-header">
          <div><h2 id="mail-request-settings-title">邮件 API 请求配置</h2><span>{isAdmin ? "选择管理员后台默认或仅保存在本机的个人配置" : "仅保存在本机的个人配置"}</span></div>
          <button type="button" className="icon-button" onClick={onClose} disabled={saving} title="关闭"><X size={18} /></button>
        </div>
        {isAdmin && <div className="provider-tabs" role="tablist" aria-label="邮件 API 配置来源">
          <button type="button" role="tab" aria-selected={source === "default"} className={source === "default" ? "active" : ""} onClick={() => onSourceChange?.("default")}>
            管理员后台默认 {defaultConfigured ? "· 已配置" : "· 未配置"}
          </button>
          <button type="button" role="tab" aria-selected={source === "personal"} className={source === "personal" ? "active" : ""} onClick={() => onSourceChange?.("personal")}>
            本机个人 {personalConfigured ? "· 已保存" : ""}
          </button>
        </div>}
        {source === "personal" && (
          <div className="provider-tabs mail-method-tabs" role="tablist" aria-label="邮件 API 请求方式">
          {["GET", "POST"].map((method) => (
            <button key={method} type="button" role="tab" aria-selected={settings.method === method} className={settings.method === method ? "active" : ""} onClick={() => onChange({ method })}>{method}</button>
          ))}
          </div>
        )}
        {source === "personal" && <div className="provider-config-grid mail-request-config-grid">
          <label className="settings-field wide-settings-field">
            <span className="mail-request-url-label">统一请求 URL <small>{settings.method === "POST" ? "必填" : "可选"}</small></span>
            <input className="mail-request-url-input" type="url" required={settings.method === "POST"} value={settings.url} onChange={(event) => onChange({ url: event.target.value })} placeholder="https://mail.example/api/messages" autoComplete="off" spellCheck="false" />
            <small>{settings.method === "POST"
              ? "每个账号自己的请求体请在批量添加账号时一并导入"
              : "留空时使用账号收码地址，并附带下方个人请求头；填写后仅对该固定地址附带请求头"}</small>
          </label>
          <label className="settings-field wide-settings-field">
            <span>请求头 JSON</span>
            <textarea className="settings-textarea" value={settings.headersText} onChange={(event) => onChange({ headersText: event.target.value })} placeholder={'{"Authorization":"Bearer ...","Referer":"https://mail.example/"}'} rows="7" autoComplete="off" spellCheck="false" />
          </label>
          <details className="settings-field wide-settings-field mail-retrieval-options">
            <summary>列表与正文设置 <small>可选，留空自动识别</small></summary>
            <div className="mail-retrieval-options-grid">
              <label className="settings-field">
                <span>邮件正文地址模板</span>
                <input className="mail-request-url-input" type="text" value={settings.detailUrl} onChange={(event) => onChange({ detailUrl: event.target.value })} placeholder="/v1/inbox/messages/{cursor}" autoComplete="off" spellCheck="false" />
                <small>例如 /api/messages/{"{id}"}；支持 {"{id}"}、{"{cursor}"}、{"{message_id}"}。</small>
              </label>
              <label className="settings-field">
                <span>邮件列表字段路径</span>
                <input className="mail-request-url-input" type="text" value={settings.messagesPath} onChange={(event) => onChange({ messagesPath: event.target.value })} placeholder="messages 或 data.messages" autoComplete="off" spellCheck="false" />
                <small>例如 &#123;&quot;messages&quot;:[...]&#125; 填 messages；留空自动识别。</small>
              </label>
            </div>
          </details>
        </div>}
        {source === "personal" && !personalConfigured && <div className="dialog-hint">未配置个人邮件 API 时，仍可在任务中使用单账号收件箱地址或手动输入验证码。</div>}
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-footer">
          {source === "personal" && personalConfigured && <button type="button" className="selection-text-button" onClick={onClearPersonal} disabled={saving}>清除本机配置</button>}
          <button type="button" className="cancel-button" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="primary-button" disabled={saving}>{saving ? <LoaderCircle className="spin" size={17} /> : <Check size={17} />}{source === "personal" ? "保存到本机" : "使用后台默认"}</button>
        </div>
      </form>
    </div>
  );
}
