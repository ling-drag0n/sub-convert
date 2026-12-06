import React from "react";
import { Check, CircleAlert, LoaderCircle, X } from "lucide-react";

export function MailRequestDialog({ settings, error, saving, onChange, onClose, onSave }) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !saving) onClose();
    }}>
      <form className="batch-dialog mail-request-settings-dialog" onSubmit={onSave} role="dialog" aria-modal="true" aria-labelledby="mail-request-settings-title">
        <div className="dialog-header">
          <div><h2 id="mail-request-settings-title">邮件 API 请求配置</h2><span>由管理员统一保存，请求头不会写入任务日志；留空表示保持已配置内容</span></div>
          <button type="button" className="icon-button" onClick={onClose} disabled={saving} title="关闭"><X size={18} /></button>
        </div>
        <div className="provider-tabs mail-method-tabs" role="tablist" aria-label="邮件 API 请求方式">
          {["GET", "POST"].map((method) => (
            <button key={method} type="button" role="tab" aria-selected={settings.method === method} className={settings.method === method ? "active" : ""} onClick={() => onChange({ method })}>{method}</button>
          ))}
        </div>
        <div className="provider-config-grid mail-request-config-grid">
          {settings.method === "POST" && (
            <label className="settings-field wide-settings-field">
              <span className="mail-request-url-label">统一 POST 请求 URL <small>必填</small></span>
              <input className="mail-request-url-input" type="url" value={settings.url} onChange={(event) => onChange({ url: event.target.value })} placeholder="https://mail.example/api/messages" autoComplete="off" spellCheck="false" />
              <small>每个账号自己的请求体请在批量添加账号时一并导入</small>
            </label>
          )}
          <label className="settings-field wide-settings-field">
            <span>请求头 JSON</span>
            <textarea className="settings-textarea" value={settings.headersText} onChange={(event) => onChange({ headersText: event.target.value })} placeholder={'{"Authorization":"Bearer ...","Referer":"https://mail.example/"}'} rows="7" autoComplete="off" spellCheck="false" />
          </label>
        </div>
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-footer">
          <button type="button" className="cancel-button" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="primary-button" disabled={saving}>{saving ? <LoaderCircle className="spin" size={17} /> : <Check size={17} />}保存配置</button>
        </div>
      </form>
    </div>
  );
}
