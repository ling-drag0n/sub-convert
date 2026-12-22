import React from "react";
import { Check, ChevronDown, CircleAlert, MailCheck, PhoneIncoming, RefreshCw, Send, Settings2, ShieldCheck } from "lucide-react";
import { formatRelativeMonitorTime } from "../model/formatting.mjs";
import { AuthorizationProxyInput } from "../../ui/AuthorizationProxyInput.jsx";

export function ConfigurationPanel({
  activeSmsProvider,
  mailSettings,
  mailSummary,
  mailSource = "default",
  sub2apiSettings,
  sub2apiSource = "default",
  sub2apiSummary,
  monitorStatus,
  monitorError = "",
  features,
  mailAvailable = false,
  smsSource = "default",
  smsProviderAvailable,
  ready,
  accountProxyUrl,
  onOpenSms,
  onOpenMail,
  onOpenSub2Api,
  onCheckMonitor,
  onProxyChange,
  authorizationMode = "oauth",
  onAuthorizationModeChange,
  authorizationModeDisabled = false,
}) {
  const sub2apiAvailable = features.sub2apiUpload === true;
  const monitorServerError = String(monitorStatus?.lastError || "").trim();
  const monitorRequestError = String(monitorError || "").trim();
  const monitorStateUnavailable = Boolean(monitorRequestError);
  return (
    <>
      <details className="console-configuration">
      <summary><Settings2 size={16} />配置与集成<span>接码平台 · 邮件 API · Sub2API</span><ChevronDown size={15} /></summary>
      <div className="provider-toolbar sms-provider-toolbar" aria-label="接码平台配置">
        <div className="provider-heading"><PhoneIncoming size={17} /><strong>接码平台</strong></div>
        <span className="provider-name">{activeSmsProvider.name || "未选择"}</span>
        <span className={`provider-ready ${activeSmsProvider.ready ? "" : "incomplete"}`}>
          {activeSmsProvider.ready ? <Check size={14} /> : <CircleAlert size={14} />}
          {activeSmsProvider.ready ? `${smsSource === "personal" ? "本机个人" : "管理员后台默认"}${activeSmsProvider.summary ? ` · ${activeSmsProvider.summary}` : ""}` : "未完成配置"}
        </span>
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenSms} disabled={!ready || !smsProviderAvailable}><Settings2 size={16} />配置</button>
      </div>
      <div className="provider-toolbar mail-request-toolbar" aria-label="邮件接码请求配置">
        <div className="provider-heading"><MailCheck size={17} /><strong>邮件 API</strong></div>
        <span className="provider-name">{mailSettings.method}</span>
        <span className={`provider-ready ${mailSource === "personal" && !mailSettings.url && mailSettings.method === "POST" ? "incomplete" : ""}`}><Check size={14} />{mailSummary}</span>
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenMail} disabled={!ready || !mailAvailable} title={!mailAvailable ? "当前 Key 未开放授权或账号设置模块" : undefined}><Settings2 size={16} />配置</button>
      </div>
      <div className="provider-toolbar sub2api-toolbar" aria-label="Sub2API 配置与号池监控">
        <div className="provider-heading"><Send size={17} /><strong>Sub2API</strong></div>
        <span className="provider-name">{sub2apiSource === "personal" ? (sub2apiSettings.baseUrl || "本机未配置") : "管理员后台默认"}</span>
        <span className={`provider-ready ${(sub2apiSource === "personal" ? Boolean(sub2apiSettings.baseUrl) : features.sub2apiConfigured) ? "" : "incomplete"}`}>
          {(sub2apiSource === "personal" ? Boolean(sub2apiSettings.baseUrl) : features.sub2apiConfigured) ? <Check size={14} /> : <CircleAlert size={14} />}
          {sub2apiSummary || (features.sub2apiConfigured ? "管理员后台默认 · 已配置" : "管理员后台未配置")}
        </span>
        {sub2apiSource === "default" && features.sub2apiMonitor && (
          <span className={`provider-ready monitor-ready ${monitorStateUnavailable || monitorServerError || !monitorStatus.enabled ? "incomplete" : ""}`} role="status">
            {monitorStateUnavailable || monitorServerError
              ? <CircleAlert size={14} />
              : monitorStatus.running ? <RefreshCw className="spin" size={14} /> : monitorStatus.enabled ? <ShieldCheck size={14} /> : <CircleAlert size={14} />}
            {monitorStateUnavailable
              ? `状态获取失败：${monitorRequestError}（上次状态，仅供参考）`
              : monitorServerError
                ? `巡检异常：${monitorServerError}`
                : monitorStatus.running ? "正在巡检" : monitorStatus.enabled ? `号池监控已启用${monitorStatus.lastCheckAt ? ` · ${formatRelativeMonitorTime(monitorStatus.lastCheckAt)}` : ""}` : "号池监控未启用"}
          </span>
        )}
        {sub2apiSource === "default" && features.sub2apiMonitor && monitorStatus.enabled && !monitorStateUnavailable && <button type="button" className="icon-button monitor-check-button" onClick={onCheckMonitor} disabled={!ready || monitorStatus.running} title="立即检查 Sub2API 异常账号"><RefreshCw size={15} /></button>}
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenSub2Api} disabled={!ready || !sub2apiAvailable} title={!sub2apiAvailable ? "当前 Key 未开放 Sub2API 上传模块" : undefined}><Settings2 size={16} />配置</button>
      </div>
      </details>
      <AuthorizationProxyInput
        value={accountProxyUrl}
        onChange={onProxyChange}
        features={features}
        disabled={!ready}
      />
      <fieldset className="authorization-mode-picker" aria-label="授权方式">
        <legend>授权方式</legend>
        <div className="authorization-mode-options" role="radiogroup" aria-label="高级控制台授权方式">
          <button
            type="button"
            className={`authorization-mode-option ${authorizationMode === "oauth" ? "is-active" : ""}`}
            role="radio"
            aria-checked={authorizationMode === "oauth"}
            onClick={() => onAuthorizationModeChange?.("oauth")}
            disabled={authorizationModeDisabled}
          >
            <strong>完整 OAuth</strong>
            <span>AT / RT / ID Token</span>
          </button>
          <button
            type="button"
            className={`authorization-mode-option ${authorizationMode === "web" ? "is-active" : ""}`}
            role="radio"
            aria-checked={authorizationMode === "web"}
            onClick={() => onAuthorizationModeChange?.("web")}
            disabled={authorizationModeDisabled}
          >
            <strong>Web Session</strong>
            <span>保存 Session / Cookie，不获取 RT</span>
          </button>
        </div>
      </fieldset>
    </>
  );
}
