import React from "react";
import { Check, CircleAlert, ExternalLink, KeyRound, LoaderCircle, RefreshCw, Settings2, X } from "lucide-react";
import { SMS_PROVIDER_EXTERNAL_LINKS } from "../model/settings.mjs";
import { formatSmsCountryName, formatSmsPriceOption } from "../model/sms.mjs";

export function SmsProviderDialog({
  definitions,
  provider,
  options,
  loading,
  error,
  onChangeProvider,
  onChangeField,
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
          <div><h2 id="sms-settings-title">接码平台配置</h2><span>由管理员统一保存；已配置的密钥不会回显，留空表示保持</span></div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭"><X size={18} /></button>
        </div>
        <div className="provider-tabs" role="tablist" aria-label="选择接码平台">
          {definitions.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={provider.id === item.id} className={provider.id === item.id ? "active" : ""} onClick={() => onChangeProvider(item.id)}>
              {item.name}
            </button>
          ))}
        </div>
        {definition && (
          <div className="provider-config-section">
            <div className="provider-description-row">
              <div className="provider-description">{definition.description}</div>
              {SMS_PROVIDER_EXTERNAL_LINKS[provider.id] && (
                <a className="provider-external-link" href={SMS_PROVIDER_EXTERNAL_LINKS[provider.id].href} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={13} aria-hidden="true" />{SMS_PROVIDER_EXTERNAL_LINKS[provider.id].label}
                </a>
              )}
            </div>
            <div className="provider-config-grid">
              {(definition.fields || []).filter((field) => field.type !== "hidden").map((field) => (
                <label key={field.key} className={`settings-field ${["price-select", "textarea"].includes(field.type) ? "wide-settings-field" : ""}`}>
                  <span>{field.label}</span>
                  {field.type === "price-select" ? (
                    <div className="price-select-row">
                      <div className="price-select-box">
                        <Settings2 size={15} />
                        <select value={provider.config.country || ""} onChange={(event) => {
                          const selected = options.find((option) => String(option.country) === event.target.value);
                          if (selected) onChangeField({ country: selected.country, maxPrice: String(selected.price), countryLabel: formatSmsCountryName(selected) });
                        }} disabled={!options.length || loading} aria-label="SMSBower 国家与价格">
                          {!options.length && <option value={provider.config.country || ""}>{loading ? "正在查询实时价格..." : "请先查询实时价格"}</option>}
                          {options.map((option) => <option key={option.country} value={option.country}>{formatSmsPriceOption(option)}</option>)}
                        </select>
                      </div>
                      <button type="button" className="price-refresh-button" onClick={onLoadOptions} disabled={loading || (!provider.config.apiKey && !provider.configuredFields.apiKey)}>
                        {loading ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}{loading ? "查询中" : "查询价格"}
                      </button>
                    </div>
                  ) : field.type === "textarea" ? (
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
          <button type="button" className="cancel-button" onClick={onClose}>取消</button>
          <button type="submit" className="primary-button" disabled={!definition || loading}><Check size={17} />保存配置</button>
        </div>
      </form>
    </div>
  );
}
