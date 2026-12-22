import {
  bootstrapConsole,
  loginWithKey,
  logoutKey,
  subscribeAccess,
} from "./api/console-client.mjs";
import { MODULES, SESSION_TTL_HOURS } from "../../shared/access-contract.mjs";
import { renderFeedback } from "./ui/feedback-dom.mjs";
import "./ui/feedback.css";
import "./access.css";

function formatIdleDuration(hours) {
  return hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

export function mountAccessLauncher({ workspace, documentRef = document } = {}) {
  const header = documentRef.querySelector(".app-header .header-actions");
  if (!header) return () => {};
  const button = documentRef.createElement("button");
  button.type = "button";
  button.className = "access-launcher";
  button.setAttribute("aria-haspopup", "dialog");
  const admin = documentRef.createElement("a");
  admin.href = "/admin";
  admin.className = "access-admin-link";
  admin.textContent = "管理端";
  header.prepend(admin, button);

  const dialog = documentRef.createElement("dialog");
  dialog.className = "access-dialog";
  dialog.id = "access-dialog";
  dialog.setAttribute("aria-labelledby", "access-dialog-title");
  button.setAttribute("aria-controls", dialog.id);
  button.setAttribute("aria-expanded", "false");
  dialog.innerHTML = `
    <form method="dialog" class="access-dialog-card">
      <div class="access-dialog-heading">
        <div><p>BACKEND ACCESS</p><h2 id="access-dialog-title">访问 Key</h2></div>
        <button type="button" class="access-dialog-close" aria-label="关闭">×</button>
      </div>
      <section class="access-dialog-view access-dialog-login" data-access-view="login">
        <p class="access-dialog-copy">纯前端工具始终可用。输入管理员分发的 Key 后，当前设备加入对应的共享工作区。</p>
        <label class="access-dialog-field">Key<input name="key" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴访问 Key" /></label>
        <div class="access-dialog-error"></div>
        <div class="access-dialog-actions">
          <button type="button" class="access-dialog-cancel">取消</button>
          <button type="submit" class="access-dialog-submit">连接工作区</button>
        </div>
      </section>
      <section class="access-dialog-view access-dialog-workspace" data-access-view="workspace" hidden>
        <div class="access-identity-card">
          <span class="access-identity-mark" aria-hidden="true">K</span>
          <div>
            <span class="access-identity-label">CURRENT WORKSPACE</span>
            <strong class="access-identity-name"></strong>
            <span class="access-identity-meta"></span>
          </div>
          <strong class="access-permission-count"></strong>
        </div>
        <div class="access-module-summary">
          <p class="access-section-heading">最终可用模块</p>
          <div class="access-module-list" role="list" aria-label="模块权限"></div>
        </div>
        <div class="access-dialog-error access-workspace-error"></div>
        <div class="access-dialog-actions">
          <a class="access-dialog-admin-open" href="/admin">打开管理端</a>
          <button type="button" class="access-dialog-cancel access-workspace-close">关闭</button>
          <button type="button" class="access-dialog-logout">退出 Key</button>
        </div>
      </section>
    </form>`;
  documentRef.body.append(dialog);
  let access = { identity: { kind: "visitor" } };
  let disposed = false;
  let loginController;
  let logoutController;
  let activeView = "login";
  const title = dialog.querySelector("#access-dialog-title");
  const loginView = dialog.querySelector('[data-access-view="login"]');
  const workspaceView = dialog.querySelector('[data-access-view="workspace"]');
  const error = loginView.querySelector(".access-dialog-error");
  const workspaceError = dialog.querySelector(".access-workspace-error");
  const form = dialog.querySelector("form");
  const input = dialog.querySelector("input");
  const closeButton = dialog.querySelector(".access-dialog-close");
  const cancelButton = dialog.querySelector(".access-dialog-cancel");
  const workspaceCloseButton = dialog.querySelector(".access-workspace-close");
  const logoutButton = dialog.querySelector(".access-dialog-logout");
  const identityName = dialog.querySelector(".access-identity-name");
  const identityMeta = dialog.querySelector(".access-identity-meta");
  const permissionCount = dialog.querySelector(".access-permission-count");
  const moduleList = dialog.querySelector(".access-module-list");
  const identityMark = dialog.querySelector(".access-identity-mark");
  const adminOpen = dialog.querySelector(".access-dialog-admin-open");

  const isWorkspaceIdentity = () => {
    const kind = access.identity?.kind;
    return kind === "key" || kind === "admin";
  };

  const formatExpiry = (value) => {
    if (!value) return "Key 长期有效";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Key 有效期未知" : `Key 有效至 ${date.toLocaleString("zh-CN")}`;
  };

  const renderPermissions = () => {
    const kind = access.identity?.kind;
    const enabled = MODULES.filter((module) => access.modules?.[module.id] === true);
    identityName.textContent = kind === "admin"
      ? "管理员工作区"
      : access.identity?.name || access.identity?.id || "已连接 Key";
    identityMark.textContent = kind === "admin" ? "A" : "K";
    identityMeta.textContent = kind === "admin"
      ? `管理员会话 · 操作时自动续期，连续 ${formatIdleDuration(SESSION_TTL_HOURS.admin)}无操作后过期`
      : [
        "Key 工作区",
        Number.isFinite(Number(access.identity?.maxConcurrency))
          ? `最大并发 ${Number(access.identity.maxConcurrency)}`
          : "",
        formatExpiry(access.identity?.keyExpiresAt),
        `登录随操作续期，连续 ${formatIdleDuration(SESSION_TTL_HOURS.key)}无操作后过期`,
      ].filter(Boolean).join(" · ");
    permissionCount.textContent = `${enabled.length} / ${MODULES.length} 可用`;
    moduleList.replaceChildren();
    for (const module of MODULES) {
      const allowed = access.modules?.[module.id] === true;
      const item = documentRef.createElement("div");
      item.className = `access-module-item ${allowed ? "is-enabled" : "is-disabled"}`;
      item.dataset.moduleId = module.id;
      item.setAttribute("role", "listitem");

      const copy = documentRef.createElement("div");
      copy.className = "access-module-copy";
      const label = documentRef.createElement("strong");
      label.textContent = module.label;
      const description = documentRef.createElement("small");
      description.textContent = module.description;
      copy.append(label, description);

      const state = documentRef.createElement("span");
      state.className = "access-module-state";
      state.textContent = allowed ? "可用" : "未开放";
      item.append(copy, state);
      moduleList.append(item);
    }
  };

  const setView = (view) => {
    activeView = view;
    const workspaceMode = view === "workspace";
    loginView.hidden = workspaceMode;
    workspaceView.hidden = !workspaceMode;
    title.textContent = workspaceMode ? "工作区权限" : "访问 Key";
    if (workspaceMode) {
      renderPermissions();
      dialog.querySelector(".access-workspace-close")?.focus();
    } else {
      input.focus();
    }
  };

  const render = (next) => {
    access = next || access;
    const kind = access.identity?.kind;
    const enabledCount = MODULES.filter((module) => access.modules?.[module.id] === true).length;
    button.textContent = kind === "key"
      ? `Key：${access.identity.name || access.identity.id || "已连接"} · ${enabledCount}/${MODULES.length}`
      : kind === "admin" ? "管理员" : kind === "invalid" ? "Key 已失效" : "访客";
    button.classList.toggle("is-connected", kind === "key" || kind === "admin");
    logoutButton.hidden = kind !== "key";
    adminOpen.hidden = kind !== "admin";
    if (dialog.open && activeView === "workspace") {
      if (isWorkspaceIdentity()) renderPermissions();
      else {
        setView("login");
        renderFeedback(error, "会话已失效，请重新连接工作区");
      }
    }
  };
  const unsubscribe = subscribeAccess(render);
  const open = () => {
    renderFeedback(error, "");
    renderFeedback(workspaceError, "");
    if (isWorkspaceIdentity()) {
      renderPermissions();
      setView("workspace");
    } else {
      input.value = "";
      setView("login");
    }
    if (!dialog.open) dialog.showModal();
    button.setAttribute("aria-expanded", "true");
  };
  const submit = async (event) => {
    event.preventDefault();
    const submitButton = dialog.querySelector(".access-dialog-submit");
    submitButton.disabled = true;
    renderFeedback(error, "");
    const controller = new AbortController();
    loginController = controller;
    try {
      await loginWithKey(input.value, { signal: controller.signal });
      if (controller.signal.aborted) return;
      dialog.close();
      input.value = "";
      workspace?.notify("已连接 Key 工作区");
    } catch (requestError) {
      if (!controller.signal.aborted) renderFeedback(error, requestError.message);
    } finally {
      submitButton.disabled = false;
    }
  };
  const logout = async () => {
    if (logoutController) return;
    renderFeedback(workspaceError, "");
    logoutButton.disabled = true;
    closeButton.disabled = true;
    workspaceCloseButton.disabled = true;
    const controller = new AbortController();
    logoutController = controller;
    try {
      await logoutKey({ signal: controller.signal });
      if (!controller.signal.aborted) {
        dialog.close();
        workspace?.notify("已退出 Key 工作区");
      }
    } catch (requestError) {
      if (!controller.signal.aborted) renderFeedback(workspaceError, requestError.message);
    } finally {
      if (logoutController === controller) logoutController = undefined;
      logoutButton.disabled = false;
      closeButton.disabled = false;
      workspaceCloseButton.disabled = false;
    }
  };
  const closeDialog = () => {
    if (!logoutController && dialog.open) dialog.close();
  };
  const onClosed = () => {
    loginController?.abort();
    input.value = "";
    renderFeedback(error, "");
    renderFeedback(workspaceError, "");
    button.setAttribute("aria-expanded", "false");
    setView("login");
    button.focus();
  };
  const refresh = () => {
    if (documentRef.visibilityState !== "hidden") void bootstrapConsole({ force: true }).catch(() => {});
  };
  button.addEventListener("click", open);
  form.addEventListener("submit", submit);
  closeButton.addEventListener("click", closeDialog);
  cancelButton.addEventListener("click", closeDialog);
  workspaceCloseButton.addEventListener("click", closeDialog);
  logoutButton.addEventListener("click", logout);
  dialog.addEventListener("close", onClosed);
  documentRef.addEventListener("visibilitychange", refresh);
  documentRef.defaultView?.addEventListener("focus", refresh);
  void bootstrapConsole().then(render).catch(() => {});
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    button.removeEventListener("click", open);
    form.removeEventListener("submit", submit);
    loginController?.abort();
    logoutController?.abort();
    dialog.removeEventListener("close", onClosed);
    documentRef.removeEventListener("visibilitychange", refresh);
    documentRef.defaultView?.removeEventListener("focus", refresh);
    dialog.remove();
    admin.remove();
    button.remove();
  };
}
