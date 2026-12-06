import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Check,
  Copy,
  FileText,
  KeyRound,
  LoaderCircle,
  LogOut,
  Pencil,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { MODULES, MODULE_IDS } from "../../shared/access-contract.mjs";
import { bootstrapConsole, consoleJson, loginAdmin, logoutAdmin, subscribeAccess } from "./api/console-client.mjs";
import "./admin.css";

const LIMIT_FIELDS = [
  ["protocol", "协议并发"],
  ["network", "网络并发"],
  ["queue", "全局队列上限"],
  ["keyQueue", "单 Key 队列"],
  ["guestQueue", "访客队列"],
  ["guestConcurrency", "访客并发"],
];

function ErrorBanner({ message, onClose }) {
  if (!message) return null;
  return (
    <div className="admin-alert admin-alert-danger" role="alert">
      <span>{message}</span>
      <button type="button" onClick={onClose} aria-label="关闭错误">×</button>
    </div>
  );
}

function Login({ onLoggedIn }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await loginAdmin(username, password);
      onLoggedIn();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="admin-login">
      <section className="admin-login-card">
        <div className="admin-mark"><ShieldCheck size={23} /></div>
        <p className="admin-kicker">SUB CONVERT / CONTROL PLANE</p>
        <h1>管理员登录</h1>
        <p className="admin-muted">管理模块开放范围、访问 Key 和运行资源。密码只提交到同源服务。</p>
        <ErrorBanner message={error} onClose={() => setError("")} />
        <form onSubmit={submit} className="admin-form">
          <label>账号<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" required /></label>
          <label>密码<input value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoComplete="current-password" required /></label>
          <button className="admin-button admin-button-primary" disabled={busy} type="submit">
            {busy ? <LoaderCircle className="admin-spin" size={16} /> : <ShieldCheck size={16} />}登录管理端
          </button>
        </form>
      </section>
    </main>
  );
}

function isoToLocal(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function localToIso(value) {
  return value ? new Date(value).toISOString() : null;
}

const defaultKeyExpiry = () => isoToLocal(new Date(Date.now() + 30 * 86_400_000));

function isConfigured(value) {
  if (value && typeof value === "object") {
    if (value.configured === true) return true;
    return Object.values(value).some((item) => isConfigured(item));
  }
  return false;
}

function makeSettingsDraft(value, fingerprintProfiles = {}) {
  const settings = value || {};
  const integrations = settings.integrations || {};
  const mail = integrations.mail || {};
  const sms = integrations.sms || {};
  const sub2api = integrations.sub2api || {};
  const fingerprint = settings.fingerprint || {};
  const profileData = fingerprintProfiles || {};
  return {
    limits: { ...(settings.limits || {}) },
    mailMethod: mail.method || "GET",
    mailUrl: mail.url || "",
    mailHeaders: "",
    smsProviderId: sms.providerId || "",
    smsConfig: "",
    sub2apiBaseUrl: sub2api.baseUrl || "",
    sub2apiAdminKey: "",
    sub2apiGroupIds: Array.isArray(sub2api.groupIds) ? sub2api.groupIds.join(", ") : "",
    sub2apiProxyId: String(sub2api.proxyId ?? ""),
    sub2apiConcurrency: sub2api.concurrency ?? "",
    sub2apiLoadFactor: sub2api.loadFactor ?? "",
    sub2apiPriority: sub2api.priority ?? "",
    sub2apiModelWhitelist: Array.isArray(sub2api.modelWhitelist)
      ? sub2api.modelWhitelist.join(", ") : String(sub2api.modelWhitelist || ""),
    sub2apiFingerprintMode: sub2api.codexFingerprintMode || "session",
    sub2apiMonitorEnabled: sub2api.monitorEnabled === true,
    fingerprintMode: fingerprint.mode || profileData.mode || "fixed",
    fingerprintFixedProfile: fingerprint.fixedProfile || profileData.fixedProfile || "",
    fingerprintDisabledProfiles: Array.isArray(fingerprint.disabledProfiles)
      ? [...fingerprint.disabledProfiles]
      : [],
    proxyUrl: typeof integrations.proxyUrl === "string" ? integrations.proxyUrl : "",
    mailConfigured: isConfigured(mail.headers),
    smsConfigured: isConfigured(sms.config),
    sub2apiKeyConfigured: isConfigured(sub2api.adminApiKey),
    proxyUrlConfigured: isConfigured(integrations.proxyUrl),
    clearMailHeaders: false,
    clearSmsConfig: false,
    clearSub2apiKey: false,
    clearProxyUrl: false,
  };
}

function parseOptionalJson(value, label) {
  if (!String(value || "").trim()) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label}必须是有效的 JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  return parsed;
}

function buildSettingsPayload(draft) {
  const mailHeaders = parseOptionalJson(draft.mailHeaders, "邮件请求头");
  const smsConfig = parseOptionalJson(draft.smsConfig, "短信配置");
  const mail = {
    method: draft.mailMethod,
    url: draft.mailMethod === "POST" ? draft.mailUrl.trim() : "",
  };
  if (draft.clearMailHeaders) mail.headers = null;
  else if (mailHeaders !== undefined) mail.headers = mailHeaders;
  const sms = { providerId: draft.smsProviderId.trim() };
  if (draft.clearSmsConfig) sms.config = null;
  else if (smsConfig !== undefined) sms.config = smsConfig;
  const sub2api = {
    baseUrl: draft.sub2apiBaseUrl.trim(),
    groupIds: String(draft.sub2apiGroupIds || "").split(",").map((item) => item.trim()).filter(Boolean),
    proxyId: draft.sub2apiProxyId.trim(),
    concurrency: draft.sub2apiConcurrency === "" ? "" : Number(draft.sub2apiConcurrency),
    loadFactor: draft.sub2apiLoadFactor === "" ? "" : Number(draft.sub2apiLoadFactor),
    priority: draft.sub2apiPriority === "" ? "" : Number(draft.sub2apiPriority),
    modelWhitelist: draft.sub2apiModelWhitelist.trim(),
    codexFingerprintMode: draft.sub2apiFingerprintMode,
    monitorEnabled: Boolean(draft.sub2apiMonitorEnabled),
  };
  if (draft.clearSub2apiKey) sub2api.adminApiKey = null;
  else if (draft.sub2apiAdminKey.trim()) sub2api.adminApiKey = draft.sub2apiAdminKey.trim();
  return {
    limits: draft.limits,
    fingerprint: {
      mode: draft.fingerprintMode,
      fixedProfile: draft.fingerprintFixedProfile,
      disabledProfiles: [...new Set(draft.fingerprintDisabledProfiles || [])],
    },
    integrations: {
      mail,
      sms,
      sub2api,
      ...(draft.clearProxyUrl ? { proxyUrl: null }
        : draft.proxyUrl.trim() ? { proxyUrl: draft.proxyUrl.trim() } : {}),
    },
  };
}

function SettingsEditor({ settings, fingerprintProfiles, onSave, onCancel, busy }) {
  const [draft, setDraft] = useState(() => makeSettingsDraft(settings, fingerprintProfiles));
  const [error, setError] = useState("");
  useEffect(() => setDraft(makeSettingsDraft(settings, fingerprintProfiles)), [fingerprintProfiles, settings]);
  const set = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const setLimit = (key, value) => setDraft((current) => ({
    ...current,
    limits: { ...current.limits, [key]: value === "" ? "" : Number(value) },
  }));
  const save = async (event) => {
    event.preventDefault();
    setError("");
    try {
      await onSave(buildSettingsPayload(draft));
    } catch (requestError) {
      if (requestError.name !== "AbortError") setError(requestError.message);
    }
  };
  return (
    <form onSubmit={save} className="admin-settings-form">
      <ErrorBanner message={error} onClose={() => setError("")} />
      <fieldset className="admin-settings-fields" disabled={busy}>
      <div className="admin-card-heading"><div><p className="admin-kicker">RUNTIME LIMITS</p><h2>资源与队列</h2></div><SlidersHorizontal size={18} /></div>
      <div className="admin-field-grid admin-field-grid-3">
        {LIMIT_FIELDS.map(([key, label]) => (
          <label key={key} className="admin-form">
            <span>{label}</span>
            <input type="number" min="1" max="10000" value={draft.limits[key] ?? ""} onChange={(event) => setLimit(key, event.target.value)} />
          </label>
        ))}
      </div>
      <div className="admin-settings-divider" />
      <div className="admin-card-heading"><div><p className="admin-kicker">MAIL / SMS</p><h2>收码平台</h2></div></div>
      <div className="admin-field-grid admin-field-grid-2">
        <label className="admin-form"><span>邮件请求方式</span><select value={draft.mailMethod} onChange={(event) => set("mailMethod", event.target.value)}><option>GET</option><option>POST</option></select></label>
        <label className="admin-form"><span>邮件请求 URL（POST）</span><input value={draft.mailUrl} onChange={(event) => set("mailUrl", event.target.value)} placeholder="https://mail.example/api" /></label>
        <label className="admin-form admin-field-wide"><span>邮件请求头 JSON {draft.mailConfigured && "（已配置，留空保持）"}</span><textarea disabled={draft.clearMailHeaders} value={draft.mailHeaders} onChange={(event) => set("mailHeaders", event.target.value)} placeholder={'{"Authorization":"Bearer ..."}'} spellCheck="false" /></label>
        {draft.mailConfigured && <label className="admin-toggle admin-field-wide"><input type="checkbox" checked={draft.clearMailHeaders} onChange={(event) => set("clearMailHeaders", event.target.checked)} />清除已保存的邮件请求头</label>}
        <label className="admin-form"><span>短信供应商 ID</span><input value={draft.smsProviderId} onChange={(event) => set("smsProviderId", event.target.value)} placeholder="luban / smsbower / custom" /></label>
        <label className="admin-form"><span>短信配置 JSON {draft.smsConfigured && "（已配置，留空保持）"}</span><textarea disabled={draft.clearSmsConfig} value={draft.smsConfig} onChange={(event) => set("smsConfig", event.target.value)} placeholder={'{"apiKey":"..."}'} spellCheck="false" /></label>
        {draft.smsConfigured && <label className="admin-toggle admin-field-wide"><input type="checkbox" checked={draft.clearSmsConfig} onChange={(event) => set("clearSmsConfig", event.target.checked)} />清除已保存的短信配置</label>}
      </div>
      <div className="admin-settings-divider" />
      <div className="admin-card-heading"><div><p className="admin-kicker">SUB2API / NETWORK</p><h2>上传与代理</h2></div></div>
      <div className="admin-field-grid admin-field-grid-3">
        <label className="admin-form admin-field-wide"><span>Sub2API Base URL</span><input value={draft.sub2apiBaseUrl} onChange={(event) => set("sub2apiBaseUrl", event.target.value)} placeholder="https://sub2api.example" /></label>
        <label className="admin-form"><span>号池 ID（逗号分隔）</span><input value={draft.sub2apiGroupIds} onChange={(event) => set("sub2apiGroupIds", event.target.value)} /></label>
        <label className="admin-form"><span>代理 ID</span><input value={draft.sub2apiProxyId} onChange={(event) => set("sub2apiProxyId", event.target.value)} /></label>
        <label className="admin-form"><span>上传并发</span><input type="number" min="1" value={draft.sub2apiConcurrency} onChange={(event) => set("sub2apiConcurrency", event.target.value)} /></label>
        <label className="admin-form"><span>负载因子</span><input type="number" min="0" value={draft.sub2apiLoadFactor} onChange={(event) => set("sub2apiLoadFactor", event.target.value)} /></label>
        <label className="admin-form"><span>优先级</span><input type="number" min="0" value={draft.sub2apiPriority} onChange={(event) => set("sub2apiPriority", event.target.value)} /></label>
        <label className="admin-form"><span>指纹模式</span><select value={draft.sub2apiFingerprintMode} onChange={(event) => set("sub2apiFingerprintMode", event.target.value)}><option value="off">关闭</option><option value="device">设备</option><option value="session">会话</option><option value="full">完整</option></select></label>
        <label className="admin-form"><span>模型白名单</span><input value={draft.sub2apiModelWhitelist} onChange={(event) => set("sub2apiModelWhitelist", event.target.value)} placeholder="gpt-4o, gpt-5" /></label>
        <label className="admin-form admin-field-wide"><span>Sub2API 管理密钥 {draft.sub2apiKeyConfigured && "（已配置，留空保持）"}</span><input disabled={draft.clearSub2apiKey} type="password" value={draft.sub2apiAdminKey} onChange={(event) => set("sub2apiAdminKey", event.target.value)} placeholder={draft.sub2apiKeyConfigured ? "已配置，不回显" : "输入管理密钥"} autoComplete="new-password" /></label>
        {draft.sub2apiKeyConfigured && <label className="admin-toggle admin-field-wide"><input type="checkbox" checked={draft.clearSub2apiKey} onChange={(event) => set("clearSub2apiKey", event.target.checked)} />清除已保存的 Sub2API 密钥</label>}
        <label className="admin-form admin-field-wide"><span>服务器代理 {draft.proxyUrlConfigured && "（已配置，留空保持）"}</span><input disabled={draft.clearProxyUrl} type="password" value={draft.proxyUrl} onChange={(event) => set("proxyUrl", event.target.value)} placeholder={draft.proxyUrlConfigured ? "已配置，不回显" : "http://user:pass@host:port"} autoComplete="new-password" /></label>
        {draft.proxyUrlConfigured && <label className="admin-toggle admin-field-wide"><input type="checkbox" checked={draft.clearProxyUrl} onChange={(event) => set("clearProxyUrl", event.target.checked)} />清除已保存的服务器代理</label>}
      </div>
      <label className="admin-toggle"><input type="checkbox" checked={draft.sub2apiMonitorEnabled} onChange={(event) => set("sub2apiMonitorEnabled", event.target.checked)} />启用 Sub2API 巡检（仅管理员，模块关闭时暂停）</label>
      <div className="admin-settings-divider" />
      <div className="admin-card-heading"><div><p className="admin-kicker">BROWSER FINGERPRINT</p><h2>浏览器指纹</h2></div></div>
      <div className="admin-field-grid admin-field-grid-2">
        <label className="admin-form"><span>浏览器指纹模式</span><select aria-label="浏览器指纹模式" value={draft.fingerprintMode} onChange={(event) => set("fingerprintMode", event.target.value)}><option value="fixed">固定</option><option value="random">随机</option></select></label>
        <label className="admin-form"><span>固定浏览器指纹</span><select aria-label="固定浏览器指纹" value={draft.fingerprintFixedProfile} onChange={(event) => set("fingerprintFixedProfile", event.target.value)}>{(fingerprintProfiles?.profiles || []).map((profile) => {
          const enabled = profile.supported && !draft.fingerprintDisabledProfiles.includes(profile.profile);
          return <option key={profile.profile} value={profile.profile} disabled={!profile.supported || !enabled}>{profile.profile}{profile.latest ? "（最新）" : ""}{!profile.supported ? "（不支持）" : !enabled ? "（已停用）" : ""}</option>;
        })}</select></label>
      </div>
      <div className="admin-fingerprint-table admin-policy-list" role="table" aria-label="浏览器指纹 Profile" style={{ overflowX: "auto" }}>
        <div className="admin-fingerprint-row admin-fingerprint-header" role="row" style={{ minWidth: 500, display: "grid", gridTemplateColumns: "1.4fr 1fr" }}>
          <span role="columnheader">Profile</span><span role="columnheader">支持 / 启用</span>
        </div>
        {(fingerprintProfiles?.profiles || []).map((profile) => {
          const enabled = profile.supported
            && !draft.fingerprintDisabledProfiles.includes(profile.profile);
          const fixed = profile.profile === draft.fingerprintFixedProfile;
          return (
            <div className="admin-fingerprint-row admin-policy-row" role="row" key={profile.profile} style={{ minWidth: 500, display: "grid", gridTemplateColumns: "1.4fr 1fr" }}>
              <span role="cell"><strong>{profile.profile}</strong>{profile.latest && <small>最新</small>}</span>
              <span role="cell">{profile.supported ? "支持" : "不支持"} / <label><input type="checkbox" aria-label={`启用 ${profile.profile}`} checked={enabled} disabled={busy || !profile.supported || fixed} onChange={(event) => setDraft((current) => {
                const disabled = new Set(current.fingerprintDisabledProfiles);
                if (event.target.checked) disabled.delete(profile.profile);
                else disabled.add(profile.profile);
                return { ...current, fingerprintDisabledProfiles: [...disabled] };
              })} />{enabled ? fixed ? "固定" : "启用" : "停用"}</label></span>
            </div>
          );
        })}
      </div>
      </fieldset>
      <div className="admin-modal-actions">
        <button className="admin-icon-button" type="button" onClick={() => {
          setDraft(makeSettingsDraft(settings, fingerprintProfiles)); setError(""); onCancel();
        }}>{busy ? "取消等待" : "取消修改"}</button>
        <button className="admin-button admin-button-primary" type="submit" disabled={busy}>{busy ? <LoaderCircle className="admin-spin" size={15} /> : <Save size={15} />}保存系统设置</button>
      </div>
    </form>
  );
}

function KeyEditor({ item, onClose, onSave }) {
  const dialog = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState(item?.name || "");
  const [expiresAt, setExpiresAt] = useState(isoToLocal(item?.expiresAt));
  const [maxConcurrency, setMaxConcurrency] = useState(String(item?.maxConcurrency || 2));
  const [modules, setModules] = useState(() => new Set(item?.modules || []));
  useEffect(() => { dialog.current.showModal(); }, []);
  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      await onSave({
        name: name.trim(), expiresAt: localToIso(expiresAt),
        maxConcurrency: Number(maxConcurrency), modules: [...modules],
      });
    } catch (requestError) { setError(requestError.message); }
    finally { setBusy(false); }
  }
  return (
    <dialog ref={dialog} className="admin-modal" aria-labelledby="edit-key-title" onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <div className="admin-card-heading"><h2 id="edit-key-title">编辑访问 Key</h2><button type="button" className="admin-close-button" disabled={busy} onClick={onClose} aria-label="关闭"><X size={17} /></button></div>
        <ErrorBanner message={error} onClose={() => setError("")} />
        <div className="admin-form">
          <label>名称<input value={name} onChange={(event) => setName(event.target.value)} required autoFocus /></label>
          <div className="admin-form-row"><label>有效期<input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></label><label>最大并发<input type="number" min="1" max="10000" value={maxConcurrency} onChange={(event) => setMaxConcurrency(event.target.value)} required /></label></div>
          <div className="admin-checks">{MODULES.map((module) => <label key={module.id}><input type="checkbox" checked={modules.has(module.id)} onChange={(event) => setModules((current) => { const next = new Set(current); if (event.target.checked) next.add(module.id); else next.delete(module.id); return next; })} />{module.label}</label>)}</div>
        </div>
        <div className="admin-modal-actions"><button type="button" className="admin-icon-button" disabled={busy} onClick={onClose}>取消</button><button type="submit" className="admin-button admin-button-primary" disabled={busy}>{busy ? <LoaderCircle className="admin-spin" size={15} /> : <Save size={15} />}保存</button></div>
      </form>
    </dialog>
  );
}

function KeyRow({ item, onChange, onEdit, onRotate, onRevoke, onError }) {
  const [busy, setBusy] = useState(false);
  async function run(action) {
    setBusy(true);
    try { await action(); } catch (error) { onError(error.message); } finally { setBusy(false); }
  }
  return (
    <div className="admin-key-row">
      <div className="admin-key-main"><strong>{item.name || "未命名 Key"}</strong><span>{item.prefix || "KEY"} · {item.revoked ? "已撤销" : item.enabled === false ? "已停用" : item.expiresAt ? `到期 ${new Date(item.expiresAt).toLocaleDateString()}` : "长期有效"}</span></div>
      <div className="admin-key-meta"><span>{Number(item.maxConcurrency || 1)} 并发</span><span>{Array.isArray(item.modules) ? item.modules.length : 0} 个模块</span></div>
      <div className="admin-key-actions">
        <button type="button" className="admin-icon-button" disabled={busy || item.revoked} onClick={() => run(() => onEdit(item))}><Pencil size={13} />编辑</button>
        <button type="button" className="admin-icon-button" title={item.enabled === false ? "启用" : "停用"} disabled={busy || item.revoked} onClick={() => run(() => onChange(item, { enabled: item.enabled === false }))}>{item.enabled === false ? "启用" : "停用"}</button>
        <button type="button" className="admin-icon-button" disabled={busy || item.revoked} onClick={() => run(() => onRotate(item))}><RefreshCw size={14} />轮换</button>
        <button type="button" className="admin-icon-button admin-danger" disabled={busy || item.revoked} onClick={() => run(() => onRevoke(item))}><Trash2 size={14} />撤销</button>
      </div>
    </div>
  );
}

const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
  "reauth_required",
  "resume_available",
]);

function OperationsPanel({ jobs, audit, onRefresh, onCancelJob, onDeleteJob, onError }) {
  const [page, setPage] = useState(1);
  const [busyJobId, setBusyJobId] = useState("");
  const jobPage = jobs?.pagination || {};
  const entries = Array.isArray(audit) ? audit : [];
  useEffect(() => setPage(jobPage.page || 1), [jobPage.page]);
  const refresh = (next) => {
    void onRefresh(next).catch((error) => {
      if (error?.name !== "AbortError") onError(error.message);
    });
  };
  const runJobAction = async (job, action) => {
    setBusyJobId(job.id);
    try {
      await action(job.id, page);
    } catch (error) {
      if (error?.name !== "AbortError") onError(error.message);
    } finally {
      setBusyJobId("");
    }
  };
  return (
    <div className="admin-operations-grid">
      <section className="admin-card">
        <div className="admin-card-heading"><div><p className="admin-kicker">GLOBAL JOBS</p><h2>全局任务</h2></div><button type="button" className="admin-icon-button" onClick={() => refresh(page)}><RefreshCw size={14} />刷新</button></div>
        {jobs?.jobs?.length ? <div className="admin-job-list">{jobs.jobs.map((job) => {
          const active = !TERMINAL_JOB_STATUSES.has(String(job.status || ""));
          const busy = busyJobId === job.id;
          return (
            <div className="admin-job-row" key={job.id}>
              <strong>{job.email}</strong>
              <span>{job.status}</span>
              <small>{job.scope} · {String(job.id).slice(0, 8)}</small>
              <div className="admin-job-actions">
                {active && <button type="button" className="admin-icon-button" disabled={busy} onClick={() => void runJobAction(job, onCancelJob)}>取消</button>}
                <button type="button" className="admin-icon-button admin-danger" disabled={busy} onClick={() => {
                  if (globalThis.confirm(`确定删除任务「${job.email}」吗？`)) void runJobAction(job, onDeleteJob);
                }}>删除</button>
              </div>
            </div>
          );
        })}</div> : <div className="admin-empty">当前没有任务记录。</div>}
        <div className="admin-pagination"><button type="button" className="admin-icon-button" disabled={page <= 1} onClick={() => refresh(page - 1)}>上一页</button><span>第 {page} 页 / 共 {jobPage.totalPages || 1} 页</span><button type="button" className="admin-icon-button" disabled={page >= (jobPage.totalPages || 1)} onClick={() => refresh(page + 1)}>下一页</button></div>
      </section>
      <section className="admin-card">
        <div className="admin-card-heading"><div><p className="admin-kicker">AUDIT LOG</p><h2>管理记录</h2></div><FileText size={18} /></div>
        {entries.length ? <div className="admin-audit-list">{entries.map((entry) => <div className="admin-audit-row" key={entry.id}><strong>{entry.action}</strong><span>{entry.at ? new Date(entry.at).toLocaleString() : ""}</span><code>{typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail || {})}</code></div>)}</div> : <div className="admin-empty">还没有管理操作记录。</div>}
      </section>
    </div>
  );
}

function AdminDashboard({ onLogout }) {
  const [keys, setKeys] = useState([]);
  const [settings, setSettings] = useState(null);
  const [policies, setPolicies] = useState({});
  const [fingerprintProfiles, setFingerprintProfiles] = useState(null);
  const [keyName, setKeyName] = useState("");
  const [keyExpiresAt, setKeyExpiresAt] = useState(defaultKeyExpiry);
  const [keyMaxConcurrency, setKeyMaxConcurrency] = useState("2");
  const [keyModules, setKeyModules] = useState(() => new Set(MODULE_IDS));
  const [editingKey, setEditingKey] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [issuedSecret, setIssuedSecret] = useState("");
  const [keyCreating, setKeyCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [jobs, setJobs] = useState(null);
  const [audit, setAudit] = useState([]);
  const settingsRequest = useRef(null);
  const settingsGeneration = useRef(0);
  const loadRequest = useRef(null);
  const operationsRequest = useRef(null);
  useEffect(() => () => {
    settingsRequest.current?.abort();
    loadRequest.current?.abort();
    operationsRequest.current?.abort();
  }, []);

  const loadOperations = useCallback(async (page = 1) => {
    operationsRequest.current?.abort();
    const controller = new AbortController();
    operationsRequest.current = controller;
    const [jobData, auditData] = await Promise.all([
      consoleJson(`/api/admin/jobs?page=${page}`, { ensureSession: false, signal: controller.signal }),
      consoleJson("/api/admin/audit", { ensureSession: false, signal: controller.signal }),
    ]);
    if (controller.signal.aborted) return;
    setJobs(jobData);
    setAudit(auditData.entries || []);
  }, []);

  const load = useCallback(async () => {
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    setLoading(true);
    try {
      const [keyData, settingData, fingerprintData] = await Promise.all([
        consoleJson("/api/admin/keys", { ensureSession: false, signal: controller.signal }),
        consoleJson("/api/admin/settings", { ensureSession: false, signal: controller.signal }),
        consoleJson("/api/admin/fingerprint-profiles", { ensureSession: false, signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      setKeys(keyData.keys);
      setSettings(settingData);
      setPolicies(settingData.policies);
      setFingerprintProfiles(fingerprintData);
      await loadOperations(1);
    } catch (requestError) {
      if (requestError.name !== "AbortError") setError(requestError.message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [loadOperations]);
  useEffect(() => { void load(); }, [load]);
  async function refreshKeys() {
    const data = await consoleJson("/api/admin/keys", { ensureSession: false });
    setKeys(data.keys);
    await loadOperations();
  }

  async function createKey(event) {
    event.preventDefault();
    setKeyCreating(true);
    setError("");
    try {
      const data = await consoleJson("/api/admin/keys", {
        method: "POST",
        ensureSession: false,
        body: JSON.stringify({
          name: keyName.trim() || "访客 Key",
          modules: [...keyModules],
          expiresAt: localToIso(keyExpiresAt),
          maxConcurrency: Number(keyMaxConcurrency),
        }),
      });
      setKeyName("");
      setKeyExpiresAt(defaultKeyExpiry());
      setIssuedSecret(data.secret);
      setNotice("新 Key：请复制保存，关闭后不再展示");
      await refreshKeys();
    } catch (requestError) {
      setError(requestError.message);
    } finally { setKeyCreating(false); }
  }

  async function changeKey(item, patch) {
    await consoleJson(`/api/admin/keys/${encodeURIComponent(item.id)}`, { method: "PATCH", ensureSession: false, body: JSON.stringify(patch) });
    await refreshKeys();
  }
  async function saveKey(item, patch) {
    await changeKey(item, patch);
    setEditingKey(null);
  }
  async function rotateKey(item) {
    if (!globalThis.confirm(`确定轮换「${item.name || item.prefix || "此 Key"}」吗？旧 Key 将立即失效。`)) return;
    const data = await consoleJson(`/api/admin/keys/${encodeURIComponent(item.id)}/rotate`, { method: "POST", ensureSession: false, body: "{}" });
    setIssuedSecret(data.secret);
    setNotice("轮换后的 Key：请复制保存，旧 Key 已失效");
    await refreshKeys();
  }
  async function revokeKey(item) {
    if (!globalThis.confirm(`确定撤销「${item.name || item.prefix || "此 Key"}」吗？撤销后不能恢复。`)) return;
    await consoleJson(`/api/admin/keys/${encodeURIComponent(item.id)}/revoke`, { method: "POST", ensureSession: false, body: "{}" });
    await refreshKeys();
  }
  async function cancelJob(id, page) {
    await consoleJson(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
      method: "POST", ensureSession: false, body: "{}",
    });
    await loadOperations(page);
  }
  async function deleteJob(id, page) {
    await consoleJson("/api/jobs/delete-batch", {
      method: "POST",
      ensureSession: false,
      body: JSON.stringify({ ids: [id] }),
    });
    await loadOperations(page);
  }
  async function saveSettings(payload) {
    settingsRequest.current?.abort();
    const controller = new AbortController();
    settingsRequest.current = controller;
    const generation = ++settingsGeneration.current;
    setSettingsBusy(true);
    setError("");
    setNotice("");
    try {
      const data = await consoleJson("/api/admin/settings", {
        method: "PATCH",
        ensureSession: false,
        signal: controller.signal,
        body: JSON.stringify({ ...payload, policies }),
      });
      if (generation !== settingsGeneration.current || controller.signal.aborted) return;
      setSettings(data);
      setPolicies(data.policies);
      try {
        const [, , fingerprintData] = await Promise.all([
          bootstrapConsole({ force: true, signal: controller.signal }),
          loadOperations(),
          consoleJson("/api/admin/fingerprint-profiles", { ensureSession: false, signal: controller.signal }),
        ]);
        setFingerprintProfiles(fingerprintData);
        setNotice("系统设置已保存");
      } catch (refreshError) {
        if (refreshError.name === "AbortError") throw refreshError;
        setNotice(`系统设置已保存，但状态刷新失败：${refreshError.message}`);
      }
    } finally {
      if (generation === settingsGeneration.current) setSettingsBusy(false);
    }
  }
  function cancelSettings() {
    const wasSaving = settingsBusy;
    settingsGeneration.current += 1;
    settingsRequest.current?.abort();
    setSettingsBusy(false);
    setPolicies(settings.policies);
    setNotice(wasSaving ? "已取消等待；刷新可确认服务端保存结果" : "已取消未保存的修改");
  }
  async function copy(value) {
    try {
      if (!navigator.clipboard) throw new Error("当前浏览器未开放剪贴板，请手动复制 Key");
      await navigator.clipboard.writeText(value);
      setNotice("Key 已复制到剪贴板");
    } catch (error) { setError(error.message); }
  }
  const policySummary = MODULES.map((module) => ({
    ...module,
    value: policies[module.id] || "key",
  }));

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <div className="admin-brand"><span className="admin-brand-mark"><KeyRound size={18} /></span><div><strong>Sub Convert</strong><small>ADMIN CONSOLE</small></div></div>
        <div className="admin-header-actions"><a href="/" className="admin-link">返回工作台</a><button type="button" className="admin-icon-button" onClick={() => { void onLogout().catch((error) => setError(error.message)); }}><LogOut size={15} />退出</button></div>
      </header>
      <div className="admin-content">
        <ErrorBanner message={error} onClose={() => setError("")} />
        {notice && <div className="admin-alert admin-alert-success" role="status"><Check size={16} /><span>{notice}{issuedSecret && <code className="admin-issued-secret">{issuedSecret}</code>}</span>{issuedSecret && <button type="button" className="admin-icon-button" onClick={() => void copy(issuedSecret)} aria-label="复制新 Key"><Copy size={16} /></button>}<button type="button" onClick={() => { setNotice(""); setIssuedSecret(""); }} aria-label="关闭提示">×</button></div>}
        <section className="admin-hero"><div><p className="admin-kicker">ACCESS CONTROL</p><h1>简单、明确地分发后台能力</h1><p className="admin-muted">纯前端工具继续公开；只有这里配置的后端模块会进入访客或 Key 工作区。</p></div><button type="button" className="admin-icon-button" onClick={() => void load()}><RefreshCw size={15} />刷新</button></section>
        {settings && <section className="admin-card admin-policy-card"><div className="admin-card-heading"><div><p className="admin-kicker">MODULE POLICY</p><h2>模块开放范围</h2></div><SlidersHorizontal size={18} /></div><div className="admin-policy-list">{policySummary.map((module) => <label className="admin-policy-row" key={module.id}><span><strong>{module.label}</strong><small>{module.description}</small></span><select value={module.value} disabled={settingsBusy} onChange={(event) => setPolicies((current) => ({ ...current, [module.id]: event.target.value }))}><option value="off">关闭</option><option value="key">仅 Key</option><option value="public">公开</option></select></label>)}</div><p className="admin-muted">修改后使用下方“保存系统设置”统一提交。</p></section>}
        <div className="admin-grid">
          <section className="admin-card"><div className="admin-card-heading"><div><p className="admin-kicker">ISSUE ACCESS KEY</p><h2>创建访问 Key</h2></div><KeyRound size={18} /></div>
            <form className="admin-form admin-key-form" onSubmit={createKey}><label>名称<input value={keyName} onChange={(event) => setKeyName(event.target.value)} placeholder="例如：运营组" /></label><div className="admin-form-row"><label>有效期<input type="datetime-local" value={keyExpiresAt} onChange={(event) => setKeyExpiresAt(event.target.value)} /></label><label>最大并发<input type="number" min="1" max="10000" value={keyMaxConcurrency} onChange={(event) => setKeyMaxConcurrency(event.target.value)} required /></label></div><p className="admin-muted">默认 30 天；清空有效期可设为长期有效。</p><div className="admin-checks">{MODULES.map((module) => <label key={module.id}><input type="checkbox" checked={keyModules.has(module.id)} onChange={(event) => setKeyModules((current) => { const next = new Set(current); if (event.target.checked) next.add(module.id); else next.delete(module.id); return next; })} />{module.label}</label>)}</div><button className="admin-button admin-button-primary" type="submit" disabled={keyCreating}>{keyCreating && <LoaderCircle className="admin-spin" size={15} />}生成一次性 Key</button></form>
          </section>
          {settings && <section className="admin-card"><SettingsEditor settings={settings} fingerprintProfiles={fingerprintProfiles} onSave={saveSettings} onCancel={cancelSettings} busy={settingsBusy} /></section>}
        </div>
        <section className="admin-card"><div className="admin-card-heading"><div><p className="admin-kicker">KEY WORKSPACES</p><h2>已分发 Key</h2></div><span className="admin-count">{keys.length}</span></div>{loading ? <p className="admin-muted">正在读取…</p> : keys.length ? <div className="admin-key-list">{keys.map((item) => <KeyRow key={item.id} item={item} onChange={changeKey} onEdit={setEditingKey} onRotate={rotateKey} onRevoke={revokeKey} onError={setError} />)}</div> : <div className="admin-empty">还没有访问 Key，创建后在这里管理。</div>}</section>
        <OperationsPanel jobs={jobs} audit={audit} onRefresh={loadOperations} onCancelJob={cancelJob} onDeleteJob={deleteJob} onError={setError} />
      </div>
      {editingKey && <KeyEditor item={editingKey} onClose={() => setEditingKey(null)} onSave={(patch) => saveKey(editingKey, patch)} />}
    </main>
  );
}

export function AdminConsole() {
  const [loggedIn, setLoggedIn] = useState(false);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    const unsubscribe = subscribeAccess((data) => setLoggedIn(data.identity.kind === "admin"));
    let active = true;
    bootstrapConsole({ force: true }).catch(() => {}).finally(() => { if (active) setChecking(false); });
    return () => { active = false; unsubscribe(); };
  }, []);
  if (checking) return <main className="admin-login"><LoaderCircle className="admin-spin" /></main>;
  if (!loggedIn) return <Login onLoggedIn={() => setLoggedIn(true)} />;
  return <AdminDashboard onLogout={logoutAdmin} />;
}

export function mountAdminConsole(documentRef = document) {
  const rootElement = documentRef.querySelector("#app");
  const root = createRoot(rootElement);
  root.render(<AdminConsole />);
  return () => root.unmount();
}

export default AdminConsole;
