import { createIcons } from "../vendor/icons.mjs";
import { consoleJson } from "../api/console-client.mjs";
import { clearLegacyMfaStorage, resetBrowserCache } from "./api/browser-privacy.mjs";
import { redactMessage } from "./lib/input-text.mjs";
import { workspaceTemplate } from "./workspace-template.mjs";
import { WORKSPACE_ICONS } from "./workspace-icons.mjs";
import { collectWorkspaceElements } from "./workspace-elements.mjs";
import { mountWorkspaceTheme } from "./workspace-theme.mjs";
import { createWorkspaceLifecycle } from "./core/workspace-lifecycle.mjs";
import { createNotifier } from "../ui/notifications.mjs";
import { createWorkspaceDownloads } from "./core/workspace-downloads.mjs";
import { createWorkspaceOperations } from "./core/operations.mjs";
import { createAccountsStore } from "./core/accounts.mjs";
import { createConvertController } from "./controllers/convert-controller.mjs";
import { createSplitController } from "./controllers/split-controller.mjs";
import { createEmailTokenController } from "./controllers/email-token-controller.mjs";
import { createMfaController } from "./controllers/mfa-controller.mjs";
import { createReloginController } from "./controllers/relogin-controller.mjs";
const VIEWS = new Set(["convert", "split", "email-token", "relogin", "twofa"]);
const VIEW_CONTROLLER_KEYS = Object.freeze({ convert: "convert", split: "split", "email-token": "emailToken", relogin: "relogin", twofa: "mfa" });
export function mountWorkspace(workspaceRoot, { mountProxyInput } = {}) {
  if (!workspaceRoot?.ownerDocument) throw new Error("缺少工作区挂载节点");

  const documentRef = workspaceRoot.ownerDocument;
  const windowRef = documentRef.defaultView || globalThis;
  const lifecycle = createWorkspaceLifecycle();
  const accounts = createAccountsStore();

  workspaceRoot.innerHTML = workspaceTemplate();
  const elements = collectWorkspaceElements(workspaceRoot);
  mountWorkspaceTheme({
    documentRef,
    windowRef,
    button: elements.toggleTheme,
    lifecycle,
  });
  const renderIcons = () => {
    createIcons({
      icons: WORKSPACE_ICONS,
      root: workspaceRoot,
      attrs: {
        width: 18,
        height: 18,
        "stroke-width": 1.8,
        "aria-hidden": "true"
      }
    });
  };
  const notifier = createNotifier({
    region: elements.toastRegion,
    redact: message => redactMessage(message),
    signal: lifecycle.signal
  });
  const notify = notifier.notify;
  const operations = createWorkspaceOperations({ notify });
  const downloads = createWorkspaceDownloads({
    documentRef,
    navigatorRef: windowRef.navigator,
    lifecycle
  });
  let controllers = {};
  let mfaSummary = { twoFaCount: 0, issueCount: 0 };
  let reloginSummary = { issueCount: 0 };
  let disposed = false;
  const proxyInput = mountProxyInput?.(elements.reloginProxy);
  function syncSummary() {
    const state = accounts.get();
    const selected = accounts.selectedRecords().length;
    elements.sideAccountCount.textContent = String(state.records.length);
    elements.sideSelectedCount.textContent = String(selected);
    elements.sideTwoFaCount.textContent = String(mfaSummary.twoFaCount);
    elements.sideIssueCount.textContent = String(
      (state.issues?.length || 0) +
      mfaSummary.issueCount +
      reloginSummary.issueCount
    );
    elements.tabAccountCount.textContent = String(state.records.length);
  }
  function renderViews() {
    controllers.convert?.render();
    controllers.split?.render();
    controllers.emailToken?.render();
    controllers.mfa?.render();
    controllers.relogin?.render();
    syncSummary();
  }

  function navigate(view) {
    if (!VIEWS.has(view)) throw new Error(`工作区不存在：${view}`);
    for (const button of workspaceRoot.querySelectorAll("[data-view]")) {
      button.classList.toggle("is-active", button.dataset.view === view);
    }
    for (const panel of workspaceRoot.querySelectorAll("[data-view-panel]")) {
      const active = panel.dataset.viewPanel === view;
      panel.classList.toggle("is-active", active);
      panel.hidden = !active;
    }
    accounts.store.patch({ view });
    proxyInput?.setActive(view === "relogin");
    controllers[VIEW_CONTROLLER_KEYS[view]]?.render();
    syncSummary();
    return view;
  }

  function clearAll() {
    if (!operations.assertMutationAllowed("清空本地数据")) return;
    controllers.relogin?.cancelAll();
    controllers.convert?.clear();
    controllers.split?.clear?.();
    controllers.emailToken?.clear();
    controllers.mfa?.clear();
    controllers.relogin?.clear();
    elements.accountSearch.value = "";
    elements.statusFilter.value = "all";
    elements.splitPrefix.value = "session";
    elements.emailTokenMaskPreview.checked = true;
    clearLegacyMfaStorage();
    resetBrowserCache();
    notifier.clear();
    syncSummary();
  }

  const unsubscribeAccounts = accounts.subscribe(syncSummary);
  lifecycle.addCleanup(unsubscribeAccounts);

  controllers.convert = createConvertController({
    root: workspaceRoot,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify,
    renderIcons,
    navigate
  });
  controllers.split = createSplitController({
    root: workspaceRoot,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify,
    renderIcons
  });
  controllers.emailToken = createEmailTokenController({
    root: workspaceRoot,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify
  });
  controllers.mfa = createMfaController({
    root: workspaceRoot,
    elements,
    lifecycle,
    operations,
    downloads,
    notify,
    renderIcons,
    onSummaryChange(summary) {
      mfaSummary = summary;
      syncSummary();
    }
  });
  controllers.relogin = createReloginController({
    root: workspaceRoot,
    elements,
    lifecycle,
    accounts,
    operations,
    downloads,
    notify,
    renderIcons,
    navigate,
    proxyInput,
    onSummaryChange(summary) {
      reloginSummary = summary;
      syncSummary();
    }
  });

  for (const button of workspaceRoot.querySelectorAll("[data-view]")) {
    lifecycle.listen(button, "click", () => navigate(button.dataset.view));
  }
  lifecycle.listen(elements.clearAll, "click", clearAll);

  clearLegacyMfaStorage();
  resetBrowserCache();
  renderIcons();
  syncSummary();

  void consoleJson("/api/v1/studio/capabilities", { signal: lifecycle.signal })
    .then(capabilities => {
      if (lifecycle.disposed) return;
      accounts.store.patch({ capabilities });
      elements.mfaOnlineInput.title = capabilities.mfa?.upstreamConfigured
        ? "查询本机已保存的密钥，其他邮箱使用已配置的 MFA 上游"
        : "当前仅查询本机已保存的 MFA 密钥；其他邮箱需配置 MFA 上游";
    })
    .catch(() => {
      // 能力读取失败不阻断纯本地转换；具体网络操作由对应 controller 报错。
    });

  lifecycle.listen(documentRef, "visibilitychange", () => {
    renderViews();
  });
  if (windowRef?.addEventListener) {
    lifecycle.listen(windowRef, "pagehide", () => {
      downloads.revokeAll();
      resetBrowserCache();
    });
    lifecycle.listen(windowRef, "pageshow", event => {
      if (!event.persisted) return;
      renderIcons();
      renderViews();
    });
  }

  return Object.freeze({
    importCredentials(payload, { sourceName = "本机授权结果" } = {}) {
      if (disposed) throw new Error("工作区已销毁");
      return controllers.convert.importCredentials(payload, sourceName);
    },
    navigate,
    notify,
    addViewAction(view, element) {
      if (!VIEWS.has(view)) throw new Error(`工作区不存在：${view}`);
      if (!element?.nodeType) throw new TypeError("视图操作节点无效");
      const panel = [...workspaceRoot.querySelectorAll("[data-view-panel]")]
        .find(candidate => candidate.dataset.viewPanel === view);
      const heading = panel?.querySelector(".workspace-heading");
      if (!heading) throw new Error(`工作区不存在：${view}`);
      heading.append(element);
      return () => element.remove();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of Object.values(controllers)) controller.dispose?.();
      operations.dispose();
      accounts.dispose();
      lifecycle.dispose();
      workspaceRoot.replaceChildren();
    }
  });
}
