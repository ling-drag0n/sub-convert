import React from "react";
import { Check, ChevronDown, CircleAlert, Globe2, MailCheck, PhoneIncoming, RefreshCw, Send, Settings2, ShieldCheck } from "lucide-react";
import { formatRelativeMonitorTime } from "../model/formatting.mjs";

export function ConfigurationPanel({
  activeSmsProvider,
  mailSettings,
  mailSummary,
  sub2apiSettings,
  monitorStatus,
  features,
  isAdmin = false,
  smsProviderAvailable,
  ready,
  accountProxyUrl,
  onOpenSms,
  onOpenMail,
  onOpenSub2Api,
  onCheckMonitor,
  onProxyChange,
}) {
  return (
    <details className="console-configuration">
      <summary><Settings2 size={16} />配置与集成<span>接码平台 · 邮件 API · Sub2API · 代理</span><ChevronDown size={15} /></summary>
      <div className="provider-toolbar sms-provider-toolbar" aria-label="接码平台配置">
        <div className="provider-heading"><PhoneIncoming size={17} /><strong>接码平台</strong></div>
        <span className="provider-name">{isAdmin ? (activeSmsProvider.name || "未选择") : "管理员配置的平台"}</span>
        <span className={`provider-ready ${activeSmsProvider.ready ? "" : "incomplete"}`}>
          {isAdmin && activeSmsProvider.ready ? <Check size={14} /> : <CircleAlert size={14} />}
          {isAdmin ? (activeSmsProvider.ready ? (activeSmsProvider.summary ? `已配置 · ${activeSmsProvider.summary}` : "已配置") : "未完成配置") : "按授权使用"}
        </span>
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenSms} disabled={!ready || !smsProviderAvailable || !isAdmin}><Settings2 size={16} />配置</button>
      </div>
      <div className="provider-toolbar mail-request-toolbar" aria-label="邮件接码请求配置">
        <div className="provider-heading"><MailCheck size={17} /><strong>邮件 API</strong></div>
        <span className="provider-name">{mailSettings.method}</span>
        <span className="provider-ready"><Check size={14} />{isAdmin ? mailSummary : "由管理员统一管理"}</span>
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenMail} disabled={!ready || !isAdmin}><Settings2 size={16} />配置</button>
      </div>
      <div className="provider-toolbar sub2api-toolbar" aria-label="Sub2API 配置与号池监控">
        <div className="provider-heading"><Send size={17} /><strong>Sub2API</strong></div>
        <span className="provider-name">{isAdmin ? (sub2apiSettings.baseUrl || "未配置后端") : "管理员配置的目标"}</span>
        <span className={`provider-ready ${features.sub2apiConfigured ? "" : "incomplete"}`}>
          {features.sub2apiConfigured ? <Check size={14} /> : <CircleAlert size={14} />}
          {features.sub2apiConfigured ? "已配置" : "管理员尚未配置"}
        </span>
        {features.sub2apiMonitor && (
          <span className={`provider-ready monitor-ready ${monitorStatus.enabled ? "" : "incomplete"}`}>
            {monitorStatus.running ? <RefreshCw className="spin" size={14} /> : monitorStatus.enabled ? <ShieldCheck size={14} /> : <CircleAlert size={14} />}
            {monitorStatus.running ? "正在巡检" : monitorStatus.enabled ? `号池监控已启用${monitorStatus.lastCheckAt ? ` · ${formatRelativeMonitorTime(monitorStatus.lastCheckAt)}` : ""}` : "号池监控未启用"}
          </span>
        )}
        {features.sub2apiMonitor && monitorStatus.enabled && <button type="button" className="icon-button monitor-check-button" onClick={onCheckMonitor} disabled={!ready || monitorStatus.running} title="立即检查 Sub2API 异常账号"><RefreshCw size={15} /></button>}
        <button type="button" className="secondary-button provider-settings-button" onClick={onOpenSub2Api} disabled={!ready || !isAdmin}><Settings2 size={16} />配置</button>
      </div>
      <div className="provider-toolbar account-proxy-toolbar" aria-label="代理 IP 配置">
        <div className="provider-heading"><Globe2 size={17} /><strong>代理 IP</strong></div>
        <div className="account-proxy-input">
          <label className="provider-field account-proxy-field" title="支持 http://、https://、socks5:// 和 socks5h://">
            <Globe2 size={15} aria-hidden="true" />
            <input value={isAdmin ? accountProxyUrl : ""} onChange={(event) => onProxyChange(event.target.value)} placeholder={isAdmin ? "socks5h://用户名:密码@主机:端口" : "管理员统一配置服务器代理"} spellCheck="false" aria-label="代理 IP 地址" disabled={!isAdmin} />
          </label>
        </div>
        <span className={`provider-ready ${isAdmin && accountProxyUrl.trim() ? "" : "incomplete"}`}>
          {isAdmin && accountProxyUrl.trim() ? <Check size={14} /> : <CircleAlert size={14} />}{isAdmin ? (accountProxyUrl.trim() ? "本次任务使用指定代理" : features.proxyConfigured ? "使用管理员默认代理" : "未配置，使用本地 IP") : "管理员统一配置"}
        </span>
      </div>
    </details>
  );
}
