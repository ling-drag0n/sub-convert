import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  Copy,
  Fingerprint,
  Gauge,
  Key,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Mail,
  Network,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { MODULE_IDS } from "../../shared/access-contract.mjs";
import {
  bootstrapConsole,
  consoleJson,
  loginAdmin,
  logoutAdmin,
  subscribeAccess,
} from "./api/console-client.mjs";
import {
  buildSettingsPayload,
  defaultKeyExpiry,
  localToIso,
  makeSettingsDraft,
  SETTINGS_SECTIONS,
  settingsDraftSignature,
  settingsSectionById,
} from "./admin/admin-model.mjs";
import {
  CreateKeyPanel,
  KeyEditor,
  KeyListPanel,
} from "./admin/admin-keys.jsx";
import { OperationsPanel } from "./admin/admin-operations.jsx";
import {
  AccessPolicyPanel,
  SettingsContext,
  SettingsSaveBar,
  SettingsSection,
} from "./admin/admin-settings.jsx";
import {
  InlineLoading,
  PageHeading,
  ThemeToggle,
} from "./admin/admin-ui.jsx";
import { Feedback, useNotifications } from "./ui/Feedback.jsx";
import { useTheme } from "./ui/use-theme.mjs";
import "./admin.css";

const SETTINGS_SECTION_IDS = new Set(SETTINGS_SECTIONS.map((section) => section.id));
const ADMIN_VIEW_IDS = new Set(["overview", "access", "keys", "settings", "operations"]);

const ADMIN_NAV = Object.freeze([
  {
    group: "工作区",
    items: [
      {
        id: "overview",
        label: "概览",
        description: "状态与变更摘要",
        icon: LayoutDashboard,
        route: { view: "overview" },
      },
      {
        id: "access",
        label: "访问控制",
        description: "访客与 Key 开放策略",
        icon: ShieldCheck,
        route: { view: "access" },
      },
      {
        id: "keys",
        label: "Key 管理",
        description: "创建、轮换与撤销",
        icon: Key,
        route: { view: "keys" },
      },
    ],
  },
  {
    group: "系统配置",
    items: [
      {
        id: "settings-resources",
        label: "资源与队列",
        description: "并发与排队边界",
        icon: SlidersHorizontal,
        route: { view: "settings", section: "resources" },
      },
      {
        id: "settings-channels",
        label: "收码平台",
        description: "邮件与短信来源",
        icon: Mail,
        route: { view: "settings", section: "channels" },
      },
      {
        id: "settings-integrations",
        label: "Sub2API",
        description: "上传目标与号池巡检",
        icon: Network,
        route: { view: "settings", section: "integrations" },
      },
      {
        id: "settings-proxy",
        label: "授权代理",
        description: "后台默认代理池与任务兜底",
        icon: Network,
        route: { view: "settings", section: "proxy" },
      },
      {
        id: "settings-fingerprint",
        label: "浏览器指纹",
        description: "临时授权环境",
        icon: Fingerprint,
        route: { view: "settings", section: "fingerprint" },
      },
    ],
  },
  {
    group: "运行中心",
    items: [
      {
        id: "operations-jobs",
        label: "全局任务",
        description: "查看与处理任务",
        icon: Activity,
        route: { view: "operations", panel: "jobs" },
      },
      {
        id: "operations-audit",
        label: "管理记录",
        description: "配置与 Key 审计",
        icon: ScrollText,
        route: { view: "operations", panel: "audit" },
      },
    ],
  },
]);

function normalizeRoute(value = {}) {
  const view = ADMIN_VIEW_IDS.has(value.view) ? value.view : "overview";
  return {
    view,
    section: view === "settings" && SETTINGS_SECTION_IDS.has(value.section)
      ? value.section
      : "resources",
    panel: view === "operations" && value.panel === "audit" ? "audit" : "jobs",
  };
}

function readRoute() {
  const params = new URLSearchParams(globalThis.location?.search || "");
  return normalizeRoute({
    view: params.get("view"),
    section: params.get("section"),
    panel: params.get("panel"),
  });
}

function routeHref(route) {
  const normalized = normalizeRoute(route);
  const params = new URLSearchParams({ view: normalized.view });
  if (normalized.view === "settings") params.set("section", normalized.section);
  if (normalized.view === "operations") params.set("panel", normalized.panel);
  return `/admin?${params.toString()}`;
}

function routeMatches(current, target) {
  if (current.view !== target.view) return false;
  if (target.view === "settings") return current.section === target.section;
  if (target.view === "operations") return current.panel === target.panel;
  return true;
}

function useAdminRoute() {
  const [route, setRoute] = useState(readRoute);

  useEffect(() => {
    const onPopState = () => setRoute(readRoute());
    globalThis.addEventListener?.("popstate", onPopState);
    return () => globalThis.removeEventListener?.("popstate", onPopState);
  }, []);

  const navigate = useCallback((next, { replace = false } = {}) => {
    const normalized = normalizeRoute(next);
    const href = routeHref(normalized);
    globalThis.history?.[replace ? "replaceState" : "pushState"]({}, "", href);
    setRoute(normalized);
  }, []);

  return [route, navigate];
}

function policySignature(value) {
  return JSON.stringify(MODULE_IDS.map((moduleId) => [moduleId, value?.[moduleId] || "key"]));
}

function Login({ onLoggedIn, theme, onThemeChange }) {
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
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-login" data-theme={theme}>
      <section className="admin-login-card">
        <div className="admin-login-topline">
          <div className="admin-mark"><ShieldCheck size={23} aria-hidden="true" /></div>
          <ThemeToggle theme={theme} onChange={onThemeChange} />
        </div>
        <p className="admin-kicker">SUB CONVERT / CONTROL PLANE</p>
        <h1>管理员登录</h1>
        <p className="admin-muted">
          管理模块开放范围、访问 Key 和运行资源。密码只提交到同源服务。
        </p>
        <Feedback message={error} onClose={() => setError("")} />
        <form onSubmit={submit} className="admin-form">
          <label>
            <span>账号</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              required
            />
          </label>
          <label>
            <span>密码</span>
            <input
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              type="password"
              autoComplete="current-password"
              required
            />
          </label>
          <button className="admin-button admin-button-primary" disabled={busy} type="submit">
            {busy
              ? <InlineLoading label="正在登录" />
              : <><ShieldCheck size={16} aria-hidden="true" /><span>登录管理端</span></>}
          </button>
        </form>
      </section>
    </main>
  );
}

function AdminNavigation({ route, onNavigate, theme, onThemeChange }) {
  return (
    <aside className="admin-sidebar">
      <div className="admin-sidebar-head">
        <a
          href={routeHref({ view: "overview" })}
          className="admin-brand"
          onClick={(event) => {
            event.preventDefault();
            onNavigate({ view: "overview" });
          }}
        >
          <span className="admin-brand-mark"><KeyRound size={18} aria-hidden="true" /></span>
          <span>
            <strong>Sub Convert</strong>
            <small>ADMIN WORKSPACE</small>
          </span>
        </a>
      </div>

      <nav className="admin-nav" aria-label="管理端目录">
        {ADMIN_NAV.map((group) => (
          <section className="admin-nav-group" key={group.group}>
            <h2>{group.group}</h2>
            <div className="admin-nav-items">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = routeMatches(route, item.route);
                return (
                  <a
                    key={item.id}
                    href={routeHref(item.route)}
                    className={`admin-nav-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={(event) => {
                      event.preventDefault();
                      onNavigate(item.route);
                    }}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>
                      <strong>{item.label}</strong>
                      <small>{item.description}</small>
                    </span>
                  </a>
                );
              })}
            </div>
          </section>
        ))}
      </nav>

      <footer className="admin-sidebar-footer">
        <ThemeToggle theme={theme} onChange={onThemeChange} />
        <div className="admin-session-state">
          <span className="admin-status-dot" aria-hidden="true" />
          <span>
            <strong>管理员会话</strong>
            <small>设置只影响后续任务</small>
          </span>
        </div>
      </footer>
    </aside>
  );
}

function SummaryContext({ kicker, title, items, note }) {
  return (
    <aside className="admin-context-card" aria-label={`${title}上下文`}>
      <div className="admin-context-heading">
        <div>
          <p className="admin-kicker">{kicker}</p>
          <h2>{title}</h2>
        </div>
        <span className="admin-status-dot" aria-hidden="true" />
      </div>
      <dl className="admin-context-list">
        {items.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {note && <p className="admin-context-note">{note}</p>}
    </aside>
  );
}

function OverviewPanel({
  keys,
  policies,
  jobs,
  fingerprintProfiles,
  settingsDraft,
  settingsDirty,
  onNavigate,
}) {
  const activeKeys = keys.filter((item) => !item.revoked && item.enabled !== false).length;
  const publicModules = MODULE_IDS.filter((moduleId) => policies[moduleId] === "public").length;
  const runningJobs = jobs?.stats?.active || 0;
  const fingerprintMode = fingerprintProfiles?.mode === "random" ? "随机" : "固定";
  const proxyState = settingsDraft?.proxyEnabled
    ? settingsDraft.proxyUrlConfigured ? "已启用" : "待配置"
    : "未启用";

  const metrics = [
    ["可用 Key", activeKeys, "进入 Key 管理", { view: "keys" }],
    ["公开模块", publicModules, "调整访问范围", { view: "access" }],
    [jobs?.filter?.active ? "筛选内运行任务" : "运行任务", runningJobs, "查看全局任务", { view: "operations", panel: "jobs" }],
    ["指纹模式", fingerprintMode, "检查环境策略", { view: "settings", section: "fingerprint" }],
    ["授权代理", proxyState, "检查代理兜底", { view: "settings", section: "proxy" }],
  ];

  return (
    <>
      <div className="admin-overview-metrics">
        {metrics.map(([label, value, action, target]) => (
          <button
            type="button"
            className="admin-metric-card"
            key={label}
            onClick={() => onNavigate(target)}
          >
            <span>{label}</span>
            <strong>{value}</strong>
            <small>{action}</small>
          </button>
        ))}
      </div>

      <section className="admin-card admin-overview-card">
        <div className="admin-card-heading">
          <div>
            <p className="admin-kicker">WORKSPACE MAP</p>
            <h2>按工作流进入配置</h2>
          </div>
          <Gauge size={18} aria-hidden="true" />
        </div>
        <div className="admin-overview-links">
          {SETTINGS_SECTIONS.map((section) => (
            <button
              type="button"
              key={section.id}
              onClick={() => onNavigate({ view: "settings", section: section.id })}
            >
              <span>
                <strong>{section.label}</strong>
                <small>{section.description}</small>
              </span>
              <span className="admin-overview-impact">{section.impact}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="admin-overview-support" aria-label="后台能力索引">
        <h2 className="admin-visually-hidden">后台能力索引</h2>
        <button type="button" onClick={() => onNavigate({ view: "access" })}>
          模块开放范围
        </button>
        <button type="button" onClick={() => onNavigate({ view: "keys" })}>
          创建访问 Key
        </button>
        <button
          type="button"
          onClick={() => onNavigate({ view: "operations", panel: "jobs" })}
        >
          全局任务
        </button>
        <button
          type="button"
          onClick={() => onNavigate({ view: "operations", panel: "audit" })}
        >
          管理记录
        </button>
      </section>

      {settingsDirty && (
        <Feedback
          tone="warning"
          message="当前有未保存的访问策略或系统配置。"
          actions={(
            <button
              type="button" className="admin-button"
              onClick={() => onNavigate({ view: "settings", section: "resources" })}
            >继续编辑</button>
          )}
        />
      )}
    </>
  );
}

function AdminDashboard({ onLogout, theme, onThemeChange }) {
  const [route, navigate] = useAdminRoute();
  const [keys, setKeys] = useState([]);
  const [settings, setSettings] = useState(null);
  const [settingsDraft, setSettingsDraft] = useState(null);
  const [policies, setPolicies] = useState({});
  const [fingerprintProfiles, setFingerprintProfiles] = useState(null);
  const [keyName, setKeyName] = useState("");
  const [keyExpiresAt, setKeyExpiresAt] = useState(defaultKeyExpiry);
  const [keyMaxConcurrency, setKeyMaxConcurrency] = useState("2");
  const [keyModules, setKeyModules] = useState(() => new Set(MODULE_IDS));
  const [editingKey, setEditingKey] = useState(null);
  const [error, setError] = useState("");
  const [secretMessage, setSecretMessage] = useState("");
  const notifications = useNotifications();
  const [issuedSecret, setIssuedSecret] = useState("");
  const [keyCreating, setKeyCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [jobs, setJobs] = useState(null);
  const [audit, setAudit] = useState(null);
  const settingsRequest = useRef(null);
  const settingsGeneration = useRef(0);
  const loadRequest = useRef(null);
  const operationsRequest = useRef(null);
  const auditRequest = useRef(null);
  const jobsQuery = useRef({ page: 1, filters: {} });
  const auditQuery = useRef({ page: 1, filters: {} });

  const serverDraft = useMemo(
    () => (settings ? makeSettingsDraft(settings, fingerprintProfiles) : null),
    [fingerprintProfiles, settings],
  );
  const settingsDirty = Boolean(
    settingsDraft
      && serverDraft
      && (
        settingsDraftSignature(settingsDraft) !== settingsDraftSignature(serverDraft)
        || policySignature(policies) !== policySignature(settings?.policies)
      ),
  );

  useEffect(() => {
    const section = route.view === "settings" ? settingsSectionById(route.section).label : "";
    const operation = route.view === "operations"
      ? route.panel === "audit" ? "管理记录" : "全局任务"
      : "";
    const label = section || operation || {
      overview: "概览",
      access: "访问控制",
      keys: "Key 管理",
    }[route.view] || "管理端";
    globalThis.document.title = `${label} · Sub Convert`;
  }, [route]);

  useEffect(() => () => {
    settingsRequest.current?.abort();
    loadRequest.current?.abort();
    operationsRequest.current?.abort();
    auditRequest.current?.abort();
  }, []);

  const loadJobs = useCallback(async (page, { signal: externalSignal, ...filters } = {}) => {
    operationsRequest.current?.abort();
    const controller = new AbortController();
    operationsRequest.current = controller;
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;
    const query = {
      page: page ?? jobsQuery.current.page,
      filters: page === undefined ? { ...jobsQuery.current.filters, ...filters } : filters,
    };
    jobsQuery.current = query;
    const params = new URLSearchParams({ page: String(query.page) });
    for (const [key, value] of Object.entries(query.filters)) {
      if (value !== "" && value !== undefined && value !== null) params.set(key, String(value));
    }
    const jobData = await consoleJson(`/api/admin/jobs?${params}`, { ensureSession: false, signal });
    if (signal.aborted) return null;
    setJobs(jobData);
    jobsQuery.current.page = jobData.pagination.page;
    return jobData;
  }, []);

  const loadAudit = useCallback(async (page, {
    signal: externalSignal, background = false, ...filters
  } = {}) => {
    // 后台摘要预加载不抢占审计面板正在执行的分页或筛选查询。
    if (background && auditRequest.current && !auditRequest.current.signal.aborted) return null;
    auditRequest.current?.abort();
    const controller = new AbortController();
    auditRequest.current = controller;
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    const query = {
      page: page ?? auditQuery.current.page,
      filters: page === undefined ? { ...auditQuery.current.filters, ...filters } : filters,
    };
    auditQuery.current = query;
    const params = new URLSearchParams({ page: String(query.page) });
    for (const [key, value] of Object.entries(query.filters)) {
      if (value !== "" && value !== undefined && value !== null) params.set(key, String(value));
    }
    try {
      const data = await consoleJson(`/api/admin/audit?${params}`, { ensureSession: false, signal });
      if (signal.aborted) return null;
      setAudit(data);
      auditQuery.current.page = data.pagination.page;
      return data;
    } finally {
      if (auditRequest.current === controller) auditRequest.current = null;
    }
  }, []);

  const loadOperations = useCallback((signal = null) => Promise.all([
    loadJobs(undefined, { signal }), loadAudit(undefined, { signal, background: true }),
  ]), [loadJobs, loadAudit]);

  const load = useCallback(async () => {
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    setLoading(true);
    setError("");
    try {
      const [keyData, settingData, fingerprintData] = await Promise.all([
        consoleJson("/api/admin/keys", {
          ensureSession: false,
          signal: controller.signal,
        }),
        consoleJson("/api/admin/settings", {
          ensureSession: false,
          signal: controller.signal,
        }),
        consoleJson("/api/admin/fingerprint-profiles", {
          ensureSession: false,
          signal: controller.signal,
        }),
      ]);
      if (controller.signal.aborted) return;
      setKeys(keyData.keys || []);
      setSettings(settingData);
      setPolicies(settingData.policies || {});
      setFingerprintProfiles(fingerprintData);
      setSettingsDraft(makeSettingsDraft(settingData, fingerprintData));
      await loadOperations(controller.signal);
    } catch (requestError) {
      if (requestError?.name !== "AbortError") {
        setError(requestError instanceof Error ? requestError.message : String(requestError));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [loadOperations]);

  useEffect(() => {
    void load();
  }, [load]);

  async function refreshKeys() {
    const data = await consoleJson("/api/admin/keys", { ensureSession: false });
    setKeys(data.keys || []);
    await loadOperations();
  }

  async function createKey(event) {
    event.preventDefault();
    notifications.clear();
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
      setSecretMessage("新 Key：请复制保存，关闭后不再展示");
      await refreshKeys();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setKeyCreating(false);
    }
  }

  async function changeKey(item, patch) {
    await consoleJson(`/api/admin/keys/${encodeURIComponent(item.id)}`, {
      method: "PATCH",
      ensureSession: false,
      body: JSON.stringify(patch),
    });
    await refreshKeys();
  }

  async function saveKey(item, patch) {
    await changeKey(item, patch);
    setEditingKey(null);
  }

  async function rotateKey(item) {
    if (!globalThis.confirm(
      `确定轮换「${item.name || item.prefix || "此 Key"}」吗？旧 Key 将立即失效。`,
    )) return;
    notifications.clear();
    const data = await consoleJson(
      `/api/admin/keys/${encodeURIComponent(item.id)}/rotate`,
      { method: "POST", ensureSession: false, body: "{}" },
    );
    setIssuedSecret(data.secret);
    setSecretMessage("轮换后的 Key：请复制保存，旧 Key 已失效");
    await refreshKeys();
  }

  async function revokeKey(item) {
    if (!globalThis.confirm(
      `确定撤销「${item.name || item.prefix || "此 Key"}」吗？撤销后不能恢复。`,
    )) return;
    await consoleJson(
      `/api/admin/keys/${encodeURIComponent(item.id)}/revoke`,
      { method: "POST", ensureSession: false, body: "{}" },
    );
    await refreshKeys();
  }

  async function deleteKey(item) {
    await consoleJson(`/api/admin/keys/${encodeURIComponent(item.id)}`, {
      method: "DELETE",
      ensureSession: false,
    });
    if (editingKey?.id === item.id) setEditingKey(null);
    await refreshKeys();
    notifications.notify(`已删除 Key「${item.name}」`);
  }

  async function saveSettings() {
    if (!settingsDraft || !settingsDirty) return;
    let payload;
    try {
      payload = buildSettingsPayload(settingsDraft);
    } catch (validationError) {
      setError(validationError instanceof Error ? validationError.message : String(validationError));
      return;
    }

    settingsRequest.current?.abort();
    const controller = new AbortController();
    settingsRequest.current = controller;
    const generation = ++settingsGeneration.current;
    setSettingsBusy(true);
    setError("");
    notifications.clear();
    setSecretMessage("");
    setIssuedSecret("");

    try {
      const data = await consoleJson("/api/admin/settings", {
        method: "PATCH",
        ensureSession: false,
        signal: controller.signal,
        body: JSON.stringify({ ...payload, policies }),
      });
      if (generation !== settingsGeneration.current || controller.signal.aborted) return;

      setSettings(data);
      setPolicies(data.policies || {});

      const refreshResults = await Promise.allSettled([
        bootstrapConsole({ force: true, signal: controller.signal }),
        loadOperations(controller.signal),
        consoleJson("/api/admin/fingerprint-profiles", {
          ensureSession: false,
          signal: controller.signal,
        }),
      ]);
      if (generation !== settingsGeneration.current || controller.signal.aborted) return;

      const fingerprintResult = refreshResults[2];
      const nextFingerprintProfiles = fingerprintResult.status === "fulfilled"
        ? fingerprintResult.value
        : fingerprintProfiles;
      if (fingerprintResult.status === "fulfilled") {
        setFingerprintProfiles(fingerprintResult.value);
      }
      setSettingsDraft(makeSettingsDraft(data, nextFingerprintProfiles));

      const failedRefreshes = refreshResults.filter((result) => result.status === "rejected");
      if (failedRefreshes.length) {
        const reason = failedRefreshes[0].reason;
        notifications.notify(
          `系统设置已保存，但状态刷新失败：${
            reason instanceof Error ? reason.message : String(reason)
          }`,
          "warning",
        );
      } else {
        notifications.notify("系统设置已保存");
      }
    } catch (requestError) {
      if (requestError?.name !== "AbortError" && generation === settingsGeneration.current) {
        setError(requestError instanceof Error ? requestError.message : String(requestError));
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
    setPolicies(settings?.policies || {});
    setSettingsDraft(settings ? makeSettingsDraft(settings, fingerprintProfiles) : null);
    setError("");
    setIssuedSecret("");
    notifications.notify(
      wasSaving
        ? "已取消等待；刷新可确认服务端保存结果"
        : "已取消未保存的修改",
      "info",
    );
  }

  async function copy(value) {
    try {
      if (!navigator.clipboard) throw new Error("当前浏览器未开放剪贴板，请手动复制 Key");
      await navigator.clipboard.writeText(value);
      notifications.notify("Key 已复制到剪贴板");
    } catch (copyError) {
      setError(copyError instanceof Error ? copyError.message : String(copyError));
    }
  }

  function refreshAll() {
    if (
      settingsDirty
      && !globalThis.confirm("刷新会丢弃尚未保存的设置，确定继续吗？")
    ) return;
    void load();
  }

  const activeKeys = keys.filter((item) => !item.revoked && item.enabled !== false).length;
  const revokedKeys = keys.filter((item) => item.revoked).length;
  const publicModules = MODULE_IDS.filter((moduleId) => policies[moduleId] === "public").length;
  const keyPolicyModules = MODULE_IDS.filter((moduleId) => policies[moduleId] === "key").length;
  const disabledModules = MODULE_IDS.filter((moduleId) => policies[moduleId] === "off").length;
  const runningJobs = jobs?.stats?.active || 0;
  const currentSection = settingsSectionById(route.section);
  const showSettingsSave = route.view === "access" || route.view === "settings";

  let heading = {
    kicker: "CONTROL PLANE",
    title: "控制台概览",
    description: "集中查看访问范围、临时 Key、运行任务和系统配置状态。",
  };
  let pageContent = null;
  let contextContent = null;

  if (route.view === "overview") {
    pageContent = (
      <OverviewPanel
        keys={keys}
        policies={policies}
        jobs={jobs}
        fingerprintProfiles={fingerprintProfiles}
        settingsDraft={settingsDraft}
        settingsDirty={settingsDirty}
        onNavigate={navigate}
      />
    );
    contextContent = (
      <SummaryContext
        kicker="SYSTEM STATUS"
        title="当前工作区"
        items={[
          ["连接状态", settings ? "服务正常" : "等待配置"],
          ["协议 / 网络", `${settingsDraft?.limits?.protocol ?? "—"} / ${settingsDraft?.limits?.network ?? "—"}`],
          ["可用 Key", `${activeKeys} 个`],
          ["运行任务", `${runningJobs} 个`],
        ]}
        note="管理端设置只作用于后续创建或重新调度的任务。"
      />
    );
  } else if (route.view === "access") {
    heading = {
      kicker: "ACCESS CONTROL",
      title: "访问控制",
      description: "只约束需要后端能力的模块；纯前端工具继续直接使用。",
    };
    pageContent = (
      <AccessPolicyPanel
        policies={policies}
        busy={settingsBusy}
        onChange={(moduleId, value) => {
          setPolicies((current) => ({ ...current, [moduleId]: value }));
        }}
      />
    );
    contextContent = (
      <SummaryContext
        kicker="POLICY SUMMARY"
        title="模块开放范围"
        items={[
          ["公开", `${publicModules} 个模块`],
          ["仅 Key", `${keyPolicyModules} 个模块`],
          ["关闭", `${disabledModules} 个模块`],
          ["保存状态", settingsDirty ? "有未保存修改" : "已与服务端同步"],
        ]}
        note="访问策略和系统配置使用同一次原子保存。"
      />
    );
  } else if (route.view === "keys") {
    heading = {
      kicker: "KEY WORKSPACES",
      title: "Key 管理",
      description: "创建临时访问凭据，并控制有效期、并发和模块权限。",
    };
    pageContent = (
      <div className="admin-key-workspace-grid">
        <CreateKeyPanel
          name={keyName}
          expiresAt={keyExpiresAt}
          maxConcurrency={keyMaxConcurrency}
          modules={keyModules}
          busy={keyCreating}
          onNameChange={setKeyName}
          onExpiresAtChange={setKeyExpiresAt}
          onMaxConcurrencyChange={setKeyMaxConcurrency}
          onModulesChange={setKeyModules}
          onSubmit={createKey}
        />
        <KeyListPanel
          keys={keys}
          loading={loading}
          onChange={changeKey}
          onEdit={setEditingKey}
          onRotate={rotateKey}
          onRevoke={revokeKey}
          onDelete={deleteKey}
          onError={setError}
        />
      </div>
    );
    contextContent = (
      <SummaryContext
        kicker="KEY SUMMARY"
        title="分发状态"
        items={[
          ["总计", `${keys.length} 个 Key`],
          ["可用", `${activeKeys} 个`],
          ["已撤销", `${revokedKeys} 个`],
          ["默认有效期", "30 天"],
        ]}
        note="新建或轮换后的 Secret 只展示一次，不会写入本地存储。"
      />
    );
  } else if (route.view === "settings") {
    heading = {
      kicker: "SYSTEM SETTINGS",
      title: currentSection.label,
      description: currentSection.description,
    };
    pageContent = settingsDraft ? (
      <section className="admin-card admin-settings-card">
        <SettingsSection
          sectionId={route.section}
          draft={settingsDraft}
          setDraft={setSettingsDraft}
          fingerprintProfiles={fingerprintProfiles}
          busy={settingsBusy}
        />
      </section>
    ) : (
      <div className="admin-card admin-inline-loading" role="status">
        <InlineLoading label="正在读取系统设置" />
      </div>
    );
    contextContent = settingsDraft ? (
      <SettingsContext
        sectionId={route.section}
        draft={settingsDraft}
        dirty={settingsDirty}
        busy={settingsBusy}
      />
    ) : null;
  } else {
    const auditView = route.panel === "audit";
    heading = {
      kicker: "OPERATIONS",
      title: auditView ? "管理记录" : "全局任务",
      description: auditView
        ? "查看设置、Key 和管理操作的审计记录。"
        : "管理全部工作区的授权任务、配置、结果与服务端日志。",
    };
    pageContent = (
      <OperationsPanel
        panel={route.panel}
        jobs={jobs}
        audit={audit}
        keys={keys}
        onRefresh={loadJobs}
        onRefreshAudit={loadAudit}
        onNotice={notifications.notify}
        proxyAvailable={settings?.integrations?.proxyEnabled === true && settings?.integrations?.proxyUrl?.configured === true}
      />
    );
    contextContent = auditView ? (
      <SummaryContext
        kicker="OPERATIONS STATUS"
        title="审计摘要"
        items={[
          ["当前页任务", `${jobs?.jobs?.length || 0} 条`],
          ["运行中", `${runningJobs} 条`],
          ["审计记录", `${audit?.pagination?.total || 0} 条`],
          ["当前页", `${audit?.pagination?.page || 1} / ${audit?.pagination?.totalPages || 1}`],
        ]}
        note="记录来自真实管理员操作，不在前端生成。"
      />
    ) : null;
  }

  const compactJobsView = route.view === "operations" && route.panel !== "audit";
  const mainView = (
    <div className={`admin-workspace-grid${compactJobsView ? " admin-workspace-grid--jobs" : ""}`}>
      <section className="admin-page-scroll">
        {compactJobsView ? <h1 className="admin-sr-only">全局任务管理</h1> : <PageHeading
          kicker={heading.kicker}
          title={heading.title}
          description={heading.description}
        />}
        {pageContent}
      </section>
      {!compactJobsView && <aside className="admin-context-rail">
        {contextContent}
      </aside>}
    </div>
  );

  return (
    <main className="admin-shell" data-theme={theme}>
      <AdminNavigation
        route={route}
        onNavigate={navigate}
        theme={theme}
        onThemeChange={onThemeChange}
      />

      <section className="admin-workspace">
        <header className="admin-topbar">
          <div className="admin-breadcrumbs" aria-label="当前位置">
            <span>
              {route.view === "settings"
                ? "系统配置"
                : route.view === "operations"
                  ? "运行中心"
                  : "工作区"}
            </span>
            <strong>
              {route.view === "settings"
                ? currentSection.label
                : route.view === "operations"
                  ? route.panel === "audit" ? "管理记录" : "全局任务"
                  : heading.title}
            </strong>
          </div>
          <div className="admin-topbar-actions">
            <button
              type="button"
              className="admin-icon-button"
              onClick={refreshAll}
            >
              <RefreshCw size={14} aria-hidden="true" />刷新数据
            </button>
            <a className="admin-link" href="/">返回工作台</a>
            <button
              type="button"
              className="admin-icon-button"
              onClick={() => {
                void onLogout().catch((logoutError) => {
                  setError(logoutError instanceof Error ? logoutError.message : String(logoutError));
                });
              }}
            >
              <LogOut size={14} aria-hidden="true" />退出
            </button>
          </div>
        </header>

        {(error || issuedSecret) && (
          <div className="admin-feedback">
            <Feedback message={error} onClose={() => setError("")} />
            <Feedback
              tone="ok"
              message={secretMessage}
              actions={issuedSecret && (
                <button
                  type="button" className="admin-icon-button"
                  onClick={() => void copy(issuedSecret)} aria-label="复制新 Key"
                ><Copy size={16} aria-hidden="true" /></button>
              )}
              onClose={() => {
                setSecretMessage("");
                setIssuedSecret("");
              }}
            >
              {issuedSecret && <code className="admin-issued-secret">{issuedSecret}</code>}
            </Feedback>
          </div>
        )}

        {showSettingsSave ? (
          <form
            className="admin-settings-form admin-view-frame"
            onSubmit={(event) => {
              event.preventDefault();
              void saveSettings();
            }}
          >
            {mainView}
            <SettingsSaveBar
              dirty={settingsDirty}
              busy={settingsBusy}
              onSave={() => void saveSettings()}
              onCancel={cancelSettings}
            />
          </form>
        ) : (
          <div className="admin-view-frame">{mainView}</div>
        )}
      </section>

      {editingKey && (
        <KeyEditor
          item={editingKey}
          onClose={() => setEditingKey(null)}
          onSave={(patch) => saveKey(editingKey, patch)}
        />
      )}
      {notifications.viewport}
    </main>
  );
}

export function AdminConsole() {
  const [theme, setTheme] = useTheme();
  const [loggedIn, setLoggedIn] = useState(false);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    const unsubscribe = subscribeAccess((data) => {
      setLoggedIn(data.identity.kind === "admin");
    });
    let active = true;
    bootstrapConsole({ force: true })
      .catch(() => {})
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  if (checking) {
    return (
      <main className="admin-login" data-theme={theme}>
        <div className="admin-inline-loading" role="status">
          <InlineLoading label="正在检查管理员会话" />
        </div>
      </main>
    );
  }
  if (!loggedIn) {
    return (
      <Login
        theme={theme}
        onThemeChange={setTheme}
        onLoggedIn={() => setLoggedIn(true)}
      />
    );
  }
  return (
    <AdminDashboard
      theme={theme}
      onThemeChange={setTheme}
      onLogout={async () => {
        await logoutAdmin();
        setLoggedIn(false);
      }}
    />
  );
}

export function mountAdminConsole(documentRef = document) {
  const rootElement = documentRef.querySelector("#app");
  const root = createRoot(rootElement);
  root.render(<AdminConsole />);
  return () => root.unmount();
}

export default AdminConsole;
