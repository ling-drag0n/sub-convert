import React from "react";
import { Check, CircleAlert, ExternalLink, KeyRound, Settings2, X } from "lucide-react";
import { normalizeSmsBowerRoutes, SMS_PROVIDER_EXTERNAL_LINKS } from "../model/settings.mjs";
import { SmsPricePicker } from "./SmsPricePicker.jsx";

export function SmsProviderDialog({
  definitions,
  provider,
  source = "default",
  isAdmin = false,
  defaultConfigured = false,
  personalConfigured = false,
  options,
  loading,
  optionsQueried = false,
  optionsError = "",
  error,
  onChangeProvider,
  onChangeField,
  onSelectPriceOptions,
  onSourceChange,
  onClearPersonal,
  onLoadOptions,
  onClose,
  onSave,
}) {
  const definition = provider.definition;
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <form className="batch-dialog sms-settings-dialog" onSubmit={onSave} role="dialog" aria-modal="true" aria-labelledby="sms-settings-title">
        <div className="dialog-header">
          <div><h2 id="sms-settings-title">接码平台配置</h2><span>{isAdmin ? "选择管理员后台默认或仅保存在本机的个人配置" : "仅保存在本机的个人配置"}</span></div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </div>
        {isAdmin && <div className="provider-tabs" role="tablist" aria-label="接码平台配置来源">
          <button type="button" role="tab" aria-selected={source === "default"} className={source === "default" ? "active" : ""} onClick={() => onSourceChange?.("default")}>
            管理员后台默认 {defaultConfigured ? "· 已配置" : "· 未配置"}
          </button>
          <button type="button" role="tab" aria-selected={source === "personal"} className={source === "personal" ? "active" : ""} onClick={() => onSourceChange?.("personal")}>
            本机个人 {personalConfigured ? "· 已保存" : ""}
          </button>
        </div>}
        {source === "personal" && <div className="provider-tabs" role="tablist" aria-label="选择接码平台">
          {definitions.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={provider.id === item.id} className={provider.id === item.id ? "active" : ""} onClick={() => onChangeProvider(item.id)}>
              {item.name}
            </button>
          ))}
        </div>}
        {source === "personal" && definition && (
          <div className="provider-config-section">
            {provider.id !== "smsbower" && <div className="provider-description-row">
              <div className="provider-description">{definition.description}</div>
              {SMS_PROVIDER_EXTERNAL_LINKS[provider.id] && (
                <a className="provider-external-link" href={SMS_PROVIDER_EXTERNAL_LINKS[provider.id].href} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={13} aria-hidden="true" />{SMS_PROVIDER_EXTERNAL_LINKS[provider.id].label}
                </a>
              )}
            </div>}
            <div className="provider-config-grid">
              {(definition.fields || []).filter((field) => field.type !== "hidden").map((field) => (
                field.type === "price-select" ? (
                  <div key={field.key} className="sms-price-field wide-settings-field">
                    <SmsPricePicker
                      options={options}
                      routes={normalizeSmsBowerRoutes(provider.config)}
                      loading={loading}
                      hasQueried={optionsQueried}
                      canLoad={Boolean(provider.config.apiKey?.trim())}
                      error={optionsError}
                      onLoad={onLoadOptions}
                      onChange={onSelectPriceOptions}
                    />
                  </div>
                ) : <label key={field.key} className={`settings-field ${field.type === "textarea" ? "wide-settings-field" : ""}`}>
                  <span className="sms-settings-field-label">{field.label}
                    {provider.id === "smsbower" && field.key === "apiKey" && (
                      <a className="provider-external-link" href={SMS_PROVIDER_EXTERNAL_LINKS.smsbower.href} target="_blank" rel="noopener noreferrer">
                        <ExternalLink size={13} aria-hidden="true" />获取 API 密钥
                      </a>
                    )}
                  </span>
                  {field.type === "textarea" ? (
                    <textarea className="settings-textarea" value={provider.config[field.key] || ""} onChange={(event) => onChangeField({ [field.key]: event.target.value })} placeholder={field.placeholder} rows="8" autoComplete="off" spellCheck="false" />
                  ) : (
                    <div>
                      {field.type === "password" ? <KeyRound size={15} /> : <Settings2 size={15} />}
                      <input type={field.type || "text"} value={provider.config[field.key] || ""} onChange={(event) => onChangeField({ [field.key]: event.target.value })} placeholder={field.placeholder} autoComplete="off" spellCheck="false" />
                    </div>
                  )}
                </label>
              ))}
            </div>
          </div>
        )}
        {error && <div className="dialog-error" role="alert"><CircleAlert size={15} />{error}</div>}
        <div className="dialog-footer">
          {source === "personal" && personalConfigured && <button type="button" className="selection-text-button" onClick={onClearPersonal} disabled={loading}>清除本机配置</button>}
          <button type="button" className="cancel-button" onClick={onClose}>取消</button>
          <button type="submit" className="primary-button" disabled={loading}>{source === "personal" ? <><Check size={17} />保存到本机</> : <><Check size={17} />使用后台默认</>}</button>
        </div>
      </form>
    </div>
  );
}
