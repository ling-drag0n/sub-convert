import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  Fingerprint,
  LoaderCircle,
  Mail,
  Network,
  Save,
  SlidersHorizontal,
} from "lucide-react";
import { MODULES } from "../../../shared/access-contract.mjs";
import { parseProxyPool } from "../../../shared/proxy-pool.mjs";
import { consoleJson } from "../api/console-client.mjs";
import { formatSmsCountryName } from "../authorization-console/model/sms.mjs";
import { normalizeSmsBowerRoutes } from "../authorization-console/model/settings.mjs";
import { SmsPricePicker } from "../authorization-console/components/SmsPricePicker.jsx";
import {
  buildSmsPriceSelection,
  canReuseSub2ApiKey,
  changeSub2ApiTarget,
  countConfiguredSecrets,
  LIMIT_FIELDS,
  SETTINGS_SECTIONS,
  settingsSectionById,
} from "./admin-model.mjs";
import { ProxyPoolInput } from "../ui/ProxyPoolInput.jsx";

function Field({ label, children, wide = false, hint = "", as: Element = "label" }) {
  return (
    <Element className={`admin-form-field${wide ? " admin-field-wide" : ""}`}>
      <span className="admin-field-label">{label}</span>
      {children}
      {hint ? <small className="admin-field-hint">{hint}</small> : null}
    </Element>
  );
}

function sectionHeading(sectionId) {
  if (sectionId === "resources") {
    return { kicker: "RUNTIME LIMITS", icon: SlidersHorizontal };
  }
  if (sectionId === "channels") {
    return { kicker: "MAIL / SMS", icon: Mail };
  }
  if (sectionId === "integrations") {
    return { kicker: "SUB2API", icon: Network };
  }
  if (sectionId === "proxy") {
    return { kicker: "AUTHORIZATION PROXY", icon: Network };
  }
  return { kicker: "BROWSER FINGERPRINT", icon: Fingerprint };
}

function SectionHeading({ sectionId }) {
  const section = settingsSectionById(sectionId);
  const heading = sectionHeading(sectionId);
  const Icon = heading.icon;
  return (
    <div className="admin-section-heading">
      <div>
        <p className="admin-kicker">{heading.kicker}</p>
        <h2 id={`admin-settings-${section.id}`}>{section.label}</h2>
        <p className="admin-section-description">{section.description}</p>
      </div>
      <Icon size={19} aria-hidden="true" />
    </div>
  );
}

function setField(setDraft, key, value) {
  setDraft((current) => ({ ...current, [key]: value }));
}

function setLimit(setDraft, key, value) {
  setDraft((current) => ({
    ...current,
    limits: {
      ...(current.limits || {}),
      [key]: value === "" ? "" : Number(value),
    },
  }));
}

function parseSmsRoutes(value) {
  try {
    return normalizeSmsBowerRoutes(JSON.parse(String(value || "{}")));
  } catch {
    return [];
  }
}

function SmsBowerAdminEditor({ draft, setDraft }) {
  const [routes, setRoutes] = useState(() => parseSmsRoutes(draft.smsConfig));
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [optionsQueried, setOptionsQueried] = useState(false);
  const [optionsError, setOptionsError] = useState("");
  const optionsRequest = useRef(null);

  useEffect(() => {
    setRoutes(parseSmsRoutes(draft.smsConfig));
  }, [draft.smsConfig]);

  useEffect(() => {
    optionsRequest.current?.abort();
    optionsRequest.current = null;
    setOptions([]);
    setOptionsQueried(false);
    setOptionsError("");
    setLoading(false);
    return () => optionsRequest.current?.abort();
  }, [draft.smsApiKey, draft.smsConfigured]);

  function writeRoutes(nextRoutes) {
    try {
      const config = JSON.parse(draft.smsConfig || "{}");
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
      const normalized = normalizeSmsBowerRoutes({ routes: nextRoutes.map((route, index) => ({
        ...route,
        countryLabel: formatSmsCountryName(route),
        minPrice: Number(route.minPrice) > 0 ? String(route.minPrice) : "",
        maxPrice: String(route.maxPrice ?? route.price),
        priority: index + 1,
        enabled: true,
      })) });
      setRoutes(normalized);
      const first = normalized[0];
      setField(setDraft, "smsConfig", JSON.stringify({
        ...config,
        routes: normalized,
        country: first?.country || "",
        countryLabel: first?.countryLabel || "",
        minPrice: first?.minPrice || "",
        maxPrice: first?.maxPrice || "",
      }));
      setError("");
    } catch {
      setError("短信配置必须是有效的 JSON 对象，请修正后再选择路线");
    }
  }

  async function loadOptions() {
    setLoading(true);
    setError("");
    setOptionsError("");
    optionsRequest.current?.abort();
    const controller = new AbortController();
    optionsRequest.current = controller;
    try {
      const data = await consoleJson("/api/sms-providers/smsbower/options", {
        method: "POST",
        ensureSession: false,
        body: JSON.stringify({ integrations: { sms: buildSmsPriceSelection(draft) } }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setOptions(Array.isArray(data.options) ? data.options : []);
      setOptionsQueried(true);
    } catch (requestError) {
      if (controller.signal.aborted || optionsRequest.current !== controller) return;
      setOptionsQueried(true);
      setOptionsError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      if (optionsRequest.current === controller) {
        optionsRequest.current = null;
        setLoading(false);
      }
    }
  }

  return (
    <div className="admin-field-wide admin-smsbower-editor">
      <div className="admin-field-hint">SMSBower V2 价格档位与备用路线。API Key 留空表示保持已保存的服务端密文。</div>
      <Field label={`SMSBower API Key${draft.smsConfigured ? "（已配置，留空保持）" : ""}`} wide>
        <input
          type="password"
          value={draft.smsApiKey || ""}
          onChange={(event) => setField(setDraft, "smsApiKey", event.target.value)}
          placeholder={draft.smsConfigured ? "已配置，不回显" : "输入 SMSBower API Key"}
          autoComplete="new-password"
        />
      </Field>
      <SmsPricePicker
        options={options}
        routes={routes}
        loading={loading}
        hasQueried={optionsQueried}
        canLoad={Boolean(draft.smsApiKey?.trim() || draft.smsConfigured)}
        error={optionsError}
        onLoad={() => void loadOptions()}
        onChange={writeRoutes}
      />
      {error ? <div className="admin-dialog-error" role="alert">{error}</div> : null}
    </div>
  );
}

export function AccessPolicyPanel({ modules = MODULES, policies = {}, onChange, busy = false }) {
  return (
    <section className="admin-card admin-policy-card" aria-labelledby="admin-policy-title">
      <div className="admin-card-heading">
        <div>
          <p className="admin-kicker">MODULE POLICY</p>
          <h2 id="admin-policy-title">模块开放范围</h2>
        </div>
        <span className="admin-card-note">与系统设置一起保存</span>
      </div>
      <div className="admin-policy-list">
        {modules.map((module) => (
          <label className="admin-policy-row" key={module.id}>
            <span>
              <strong>{module.label}</strong>
              <small>{module.description}</small>
            </span>
            <select
              aria-label={`${module.label}开放范围`}
              value={policies[module.id] || "key"}
              disabled={busy}
              onChange={(event) => onChange?.(module.id, event.target.value)}
            >
              <option value="off">关闭</option>
              <option value="key">仅 Key</option>
              <option value="public">公开</option>
            </select>
          </label>
        ))}
      </div>
      <p className="admin-muted">纯前端工具不受这里限制；后端模块按所选范围进入访客或 Key 工作区。</p>
    </section>
  );
}

function ResourceFields({ draft, setDraft }) {
  return (
    <div className="admin-field-grid admin-field-grid-3">
      {LIMIT_FIELDS.map(([key, label]) => (
        <Field label={label} key={key}>
          <input
            type="number"
            min="1"
            max="10000"
            value={draft?.limits?.[key] ?? ""}
            onChange={(event) => setLimit(setDraft, key, event.target.value)}
          />
        </Field>
      ))}
    </div>
  );
}

function ChannelFields({ draft, setDraft }) {
  return (
    <div className="admin-field-grid admin-field-grid-2">
      <Field label="邮件请求方式">
        <select value={draft.mailMethod || "GET"} onChange={(event) => setField(setDraft, "mailMethod", event.target.value)}>
          <option value="GET">GET</option>
          <option value="POST">POST</option>
        </select>
      </Field>
      <Field label="邮件请求 URL" hint="GET/POST 都可使用；列表模式把这里作为列表或直接取码地址。">
        <input
          value={draft.mailUrl || ""}
          onChange={(event) => setField(setDraft, "mailUrl", event.target.value)}
          placeholder="https://mail.example/api/messages"
        />
      </Field>
      <Field label="邮件正文地址模板" hint="可选，例如 /v1/inbox/messages/{cursor}；支持 {id}、{cursor} 等字段。">
        <input
          value={draft.mailDetailUrl || ""}
          onChange={(event) => setField(setDraft, "mailDetailUrl", event.target.value)}
          placeholder="/v1/inbox/messages/{cursor}"
        />
      </Field>
      <Field label="邮件列表字段路径" hint="可选，例如 messages 或 data.messages；留空自动识别。">
        <input
          value={draft.mailMessagesPath || ""}
          onChange={(event) => setField(setDraft, "mailMessagesPath", event.target.value)}
          placeholder="messages"
        />
      </Field>
      <Field
        label={`邮件请求头 JSON${draft.mailConfigured ? "（已配置，留空保持）" : ""}`}
        wide
        hint="输入 JSON 对象；留空代表保持已保存的密文。"
      >
        <textarea
          value={draft.mailHeaders || ""}
          disabled={draft.clearMailHeaders}
          onChange={(event) => setField(setDraft, "mailHeaders", event.target.value)}
          placeholder={'{"Authorization":"Bearer ..."}'}
          spellCheck="false"
        />
      </Field>
      {draft.mailConfigured ? (
        <label className="admin-toggle admin-field-wide">
          <input
            type="checkbox"
            checked={Boolean(draft.clearMailHeaders)}
            onChange={(event) => setField(setDraft, "clearMailHeaders", event.target.checked)}
          />
          <span>清除已保存的邮件请求头</span>
        </label>
      ) : null}
      <Field label="短信供应商 ID">
        <input
          value={draft.smsProviderId || ""}
          onChange={(event) => setField(setDraft, "smsProviderId", event.target.value)}
          placeholder="luban / smsbower / custom"
        />
      </Field>
      {String(draft.smsProviderId || "").trim().toLowerCase() === "smsbower" && !draft.clearSmsConfig
        ? <SmsBowerAdminEditor draft={draft} setDraft={setDraft} />
        : (
          <Field
            label={`短信配置 JSON${draft.smsConfigured ? "（已配置，留空保持）" : ""}`}
            hint="输入供应商配置对象；不会回显已保存密钥。"
          >
            <textarea
              value={draft.smsConfig || ""}
              disabled={draft.clearSmsConfig}
              onChange={(event) => setField(setDraft, "smsConfig", event.target.value)}
              placeholder={'{"apiKey":"..."}'}
              spellCheck="false"
            />
          </Field>
        )}
      {draft.smsConfigured ? (
        <label className="admin-toggle admin-field-wide">
          <input
            type="checkbox"
            checked={Boolean(draft.clearSmsConfig)}
            onChange={(event) => setField(setDraft, "clearSmsConfig", event.target.checked)}
          />
          <span>清除已保存的短信配置</span>
        </label>
      ) : null}
    </div>
  );
}

function Sub2ApiFields({ draft, setDraft }) {
  const reuseKey = canReuseSub2ApiKey(draft);
  const keyChangedTarget = draft.sub2apiKeyConfigured && !reuseKey && !draft.clearSub2apiKey;
  return (
    <>
      <div className="admin-field-grid admin-field-grid-3">
        <Field label="Sub2API Base URL" wide>
          <input
            value={draft.sub2apiBaseUrl || ""}
            onChange={(event) => {
              const baseUrl = event.target.value;
              setDraft((current) => changeSub2ApiTarget(current, baseUrl));
            }}
            placeholder="https://sub2api.example"
          />
        </Field>
        <Field label="号池 ID（逗号分隔）">
          <input
            value={draft.sub2apiGroupIds || ""}
            onChange={(event) => setField(setDraft, "sub2apiGroupIds", event.target.value)}
          />
        </Field>
        <Field label="Sub2API 账号代理 ID" hint="上传后账号在 Sub2API 中使用的代理，不是本工作台的授权代理。">
          <input
            value={draft.sub2apiProxyId || ""}
            onChange={(event) => setField(setDraft, "sub2apiProxyId", event.target.value)}
          />
        </Field>
        <Field label="Sub2API 账号并发" hint="设置导入账号的调度并发，不是本工作台的上传线程数。">
          <input
            type="number"
            min="0"
            max="10000"
            value={draft.sub2apiConcurrency ?? ""}
            onChange={(event) => setField(setDraft, "sub2apiConcurrency", event.target.value)}
          />
        </Field>
        <Field label="负载因子" hint="留空使用 Sub2API 默认值；填写范围为 1–10000。">
          <input
            type="number"
            min="1"
            max="10000"
            value={draft.sub2apiLoadFactor ?? ""}
            onChange={(event) => setField(setDraft, "sub2apiLoadFactor", event.target.value)}
          />
        </Field>
        <Field label="优先级">
          <input
            type="number"
            min="0"
            value={draft.sub2apiPriority ?? ""}
            onChange={(event) => setField(setDraft, "sub2apiPriority", event.target.value)}
          />
        </Field>
        <Field label="指纹模式">
          <select
            value={draft.sub2apiFingerprintMode || "session"}
            onChange={(event) => setField(setDraft, "sub2apiFingerprintMode", event.target.value)}
          >
            <option value="off">关闭</option>
            <option value="device">设备</option>
            <option value="session">会话</option>
            <option value="full">完整</option>
          </select>
        </Field>
        <Field label="模型白名单">
          <input
            value={draft.sub2apiModelWhitelist || ""}
            onChange={(event) => setField(setDraft, "sub2apiModelWhitelist", event.target.value)}
            placeholder="gpt-4o, gpt-5"
          />
        </Field>
        <Field
          label={`Sub2API 管理密钥${reuseKey ? "（已配置，留空保持）" : ""}`}
          wide
          hint={keyChangedTarget
            ? "地址已更改，请重新填写管理密钥或勾选清除原密钥。请重新确认号池、代理和巡检设置。"
            : "已保存的管理密钥仅用于对应的 Sub2API 地址。"}
        >
          <input
            disabled={draft.clearSub2apiKey}
            type="password"
            value={draft.sub2apiAdminKey || ""}
            onChange={(event) => setField(setDraft, "sub2apiAdminKey", event.target.value)}
            placeholder={reuseKey ? "已配置，不回显" : "输入管理密钥"}
            autoComplete="new-password"
          />
        </Field>
        {draft.sub2apiKeyConfigured ? (
          <label className="admin-toggle admin-field-wide">
            <input
              type="checkbox"
              checked={Boolean(draft.clearSub2apiKey)}
              onChange={(event) => setField(setDraft, "clearSub2apiKey", event.target.checked)}
            />
            <span>清除已保存的 Sub2API 密钥</span>
          </label>
        ) : null}
      </div>
      <label className="admin-toggle">
        <input
          type="checkbox"
          disabled={draft.clearSub2apiKey}
          checked={Boolean(draft.sub2apiMonitorEnabled && !draft.clearSub2apiKey)}
          onChange={(event) => setField(setDraft, "sub2apiMonitorEnabled", event.target.checked)}
        />
        <span>启用 Sub2API 巡检（仅管理员，模块关闭时暂停）</span>
      </label>
      <p className="admin-field-hint">
        默认每 5 分钟检查异常 OAuth 账号；仅处理管理员通过后台默认配置上传并绑定的任务。
        需授予 accounts.read、accounts.credentials、accounts.refresh、accounts.recover、accounts.status。
        多空间分别修复，原有分组、代理、模型及指纹配置不变。
      </p>
    </>
  );
}

function ProxyFields({ draft, setDraft }) {
  let configured = !draft.clearProxyUrl && draft.proxyUrlConfigured;
  let invalid = false;
  if (!draft.clearProxyUrl && draft.proxyUrl?.trim()) {
    try { configured = parseProxyPool(draft.proxyUrl).length > 0; }
    catch { invalid = true; }
  }
  const proxyStatus = draft.proxyEnabled
    ? invalid
      ? "请先修正代理格式，再保存配置"
      : configured
        ? "保存后，用户留空时使用后台默认代理池；自填代理优先"
        : "代理池为空；用户必须自填代理才能授权"
    : "后台默认代理池关闭；用户必须自填代理才能授权";
  return (
    <>
      <p className="admin-field-hint">
        用户本次指定代理优先；只有启用且填写代理池时才提供后台默认兜底。
        缺少可用代理会阻止授权任务，绝不静默直连。
      </p>
      <label className="admin-toggle admin-field-wide">
        <input
          type="checkbox"
          checked={Boolean(draft.proxyEnabled)}
          onChange={(event) => setField(setDraft, "proxyEnabled", event.target.checked)}
        />
        <span>启用后台默认代理池</span>
      </label>
      <p className={`admin-field-hint${draft.proxyEnabled && (!configured || invalid) ? " admin-proxy-warning" : ""}`} aria-live="polite">
        {proxyStatus}
      </p>
      <Field
        as="div"
        label={`后台默认代理池${draft.proxyUrlConfigured ? "（已配置，留空保持）" : ""}`}
        wide
        hint="代理凭据只用于服务端请求，不在页面回显；禁用开关不会清除代理池。"
      >
        <ProxyPoolInput
          disabled={draft.clearProxyUrl}
          value={draft.proxyUrl || ""}
          onChange={(value) => setField(setDraft, "proxyUrl", value)}
          configured={draft.proxyUrlConfigured && !draft.clearProxyUrl}
          placeholder={draft.proxyUrlConfigured ? "已配置，不回显" : "http://user:pass@host:port"}
          allowProbe
        />
      </Field>
      {draft.proxyUrlConfigured ? (
        <label className="admin-toggle admin-field-wide">
          <input
            type="checkbox"
            checked={Boolean(draft.clearProxyUrl)}
            onChange={(event) => setField(setDraft, "clearProxyUrl", event.target.checked)}
          />
          <span>清除已保存的后台默认代理池</span>
        </label>
      ) : null}
    </>
  );
}

function FingerprintFields({ draft, setDraft, fingerprintProfiles }) {
  const profiles = Array.isArray(fingerprintProfiles?.profiles) ? fingerprintProfiles.profiles : [];
  const disabled = new Set(draft.fingerprintDisabledProfiles || []);
  return (
    <>
      <p className="admin-field-hint">
        从当前 curl_cffi 安装自动读取全部具体 Profile，包括桌面和移动浏览器。
        固定模式使用所选 Profile，随机模式在启用项中等概率选择；同一授权尝试内保持不变。
      </p>
      <div className="admin-field-grid admin-field-grid-2">
        <Field label="浏览器指纹模式">
          <select
            aria-label="浏览器指纹模式"
            value={draft.fingerprintMode || "fixed"}
            onChange={(event) => setField(setDraft, "fingerprintMode", event.target.value)}
          >
            <option value="fixed">固定</option>
            <option value="random">随机</option>
          </select>
        </Field>
        <Field label="固定浏览器指纹">
          <select
            aria-label="固定浏览器指纹"
            value={draft.fingerprintFixedProfile || ""}
            onChange={(event) => setField(setDraft, "fingerprintFixedProfile", event.target.value)}
          >
            {profiles.map((profile) => {
              const enabled = profile.supported && !disabled.has(profile.profile);
              return (
                <option
                  key={profile.profile}
                  value={profile.profile}
                  disabled={!profile.supported || !enabled}
                >
                  {profile.profile}
                  {profile.latest ? "（同类最新）" : ""}
                  {!profile.supported ? "（不支持）" : !enabled ? "（已停用）" : ""}
                </option>
              );
            })}
          </select>
        </Field>
      </div>
      <div className="admin-fingerprint-table admin-policy-list" role="table" aria-label="浏览器指纹 Profile">
        <div className="admin-fingerprint-row admin-fingerprint-header" role="row">
          <span role="columnheader">Profile</span>
          <span role="columnheader">支持 / 启用</span>
        </div>
        {profiles.map((profile) => {
          const enabled = profile.supported && !disabled.has(profile.profile);
          const fixed = profile.profile === draft.fingerprintFixedProfile;
          return (
            <div className="admin-fingerprint-row admin-policy-row" role="row" key={profile.profile}>
              <span role="cell">
                <strong>{profile.profile}</strong>
                {profile.latest ? <small>同类最新</small> : null}
              </span>
              <span role="cell">
                {profile.supported ? "支持" : "不支持"} /{" "}
                <label className="admin-inline-control">
                  <input
                    type="checkbox"
                    aria-label={`启用 ${profile.profile}`}
                    checked={enabled}
                    disabled={!profile.supported || fixed}
                    onChange={(event) => {
                      const nextDisabled = new Set(disabled);
                      if (event.target.checked) nextDisabled.delete(profile.profile);
                      else nextDisabled.add(profile.profile);
                      setField(setDraft, "fingerprintDisabledProfiles", [...nextDisabled]);
                    }}
                  />
                  {enabled ? (fixed ? "固定" : "启用") : "停用"}
                </label>
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function SettingsSection({
  sectionId,
  draft,
  setDraft,
  fingerprintProfiles,
  busy = false,
}) {
  const section = settingsSectionById(sectionId);
  return (
    <section className="admin-settings-section" aria-labelledby={`admin-settings-${section.id}`}>
      <SectionHeading sectionId={section.id} />
      <fieldset className="admin-settings-fields" disabled={busy}>
        {section.id === "resources" ? <ResourceFields draft={draft} setDraft={setDraft} /> : null}
        {section.id === "channels" ? <ChannelFields draft={draft} setDraft={setDraft} /> : null}
        {section.id === "integrations" ? (
          <Sub2ApiFields draft={draft} setDraft={setDraft} />
        ) : null}
        {section.id === "proxy" ? (
          <ProxyFields draft={draft} setDraft={setDraft} />
        ) : null}
        {section.id === "fingerprint" ? (
          <FingerprintFields
            draft={draft}
            setDraft={setDraft}
            fingerprintProfiles={fingerprintProfiles}
          />
        ) : null}
      </fieldset>
    </section>
  );
}

export function SettingsSaveBar({ dirty = false, busy = false, onSave, onCancel }) {
  return (
    <div className={`admin-save-bar${dirty ? " is-dirty" : ""}`} role="region" aria-label="系统设置保存">
      <div className="admin-save-state">
        {dirty ? <Save size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
        <div>
          <strong>{dirty ? "有未保存的修改" : "未检测到未保存的修改"}</strong>
          <span>保存只影响后续任务</span>
        </div>
      </div>
      <div className="admin-modal-actions">
        <button type="button" className="admin-icon-button" onClick={onCancel}>
          {busy ? "取消等待" : "取消修改"}
        </button>
        <button
          type="button"
          className="admin-button admin-button-primary"
          disabled={busy || !dirty}
          onClick={onSave}
        >
          {busy ? <LoaderCircle className="admin-spin" size={15} aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
          保存系统设置
        </button>
      </div>
    </div>
  );
}

export function SettingsContext({ sectionId, draft, dirty = false, busy = false }) {
  const section = settingsSectionById(sectionId);
  const secretCount = countConfiguredSecrets(draft);
  const fingerprintMode = draft?.fingerprintMode === "random" ? "随机 Profile" : "固定 Profile";
  return (
    <aside className="admin-context-card" aria-label="当前配置上下文">
      <div className="admin-context-heading">
        <div>
          <p className="admin-kicker">CURRENT CONTEXT</p>
          <h2>{section.label}</h2>
        </div>
        <span className={`admin-status-dot${busy ? " is-busy" : ""}`} aria-hidden="true" />
      </div>
      <dl className="admin-context-list">
        <div>
          <dt>影响范围</dt>
          <dd>{section.impact}</dd>
        </div>
        <div>
          <dt>编辑状态</dt>
          <dd>{dirty ? "有未保存修改" : "已与服务端同步"}</dd>
        </div>
        <div>
          <dt>秘密字段</dt>
          <dd>{secretCount} 项已配置，不回显</dd>
        </div>
        <div>
          <dt>浏览器环境</dt>
          <dd>{fingerprintMode}</dd>
        </div>
      </dl>
      <p className="admin-context-note">
        {busy ? "正在保存当前设置。" : "当前任务继续使用已生效配置。"}
      </p>
    </aside>
  );
}

export function SettingsForm({
  sectionId,
  draft,
  setDraft,
  fingerprintProfiles,
  busy = false,
  dirty = false,
  onSave,
  onCancel,
  children,
}) {
  return (
    <form className="admin-settings-form" onSubmit={(event) => { event.preventDefault(); onSave?.(event); }}>
      {children || (
        <SettingsSection
          sectionId={sectionId}
          draft={draft}
          setDraft={setDraft}
          fingerprintProfiles={fingerprintProfiles}
          busy={busy}
        />
      )}
      <SettingsSaveBar dirty={dirty} busy={busy} onSave={onSave} onCancel={onCancel} />
    </form>
  );
}

export { SETTINGS_SECTIONS };
