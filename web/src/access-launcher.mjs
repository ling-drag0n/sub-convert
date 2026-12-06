import {
  bootstrapConsole,
  loginWithKey,
  logoutKey,
  subscribeAccess,
} from "./api/console-client.mjs";
import "./access.css";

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
  dialog.innerHTML = `
    <form method="dialog" class="access-dialog-card">
      <div class="access-dialog-heading"><div><p>BACKEND ACCESS</p><h2>访问 Key</h2></div><button type="button" class="access-dialog-close" aria-label="关闭">×</button></div>
      <p class="access-dialog-copy">纯前端工具始终可用。输入管理员分发的 Key 后，当前设备加入对应的共享工作区。</p>
      <label class="access-dialog-field">Key<input name="key" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴访问 Key" /></label>
      <p class="access-dialog-error" role="alert"></p>
      <div class="access-dialog-actions"><button type="button" class="access-dialog-cancel">取消</button><button type="submit" class="access-dialog-submit">连接工作区</button></div>
    </form>`;
  documentRef.body.append(dialog);
  let access = { identity: { kind: "visitor" } };
  let disposed = false;
  let loginController;
  const error = dialog.querySelector(".access-dialog-error");
  const form = dialog.querySelector("form");
  const input = dialog.querySelector("input");
  const render = (next) => {
    access = next || access;
    const kind = access.identity?.kind;
    button.textContent = kind === "key"
      ? `Key：${access.identity.name || access.identity.id || "已连接"}`
      : kind === "admin" ? "管理员" : kind === "invalid" ? "Key 已失效" : "访客";
    button.classList.toggle("is-connected", kind === "key" || kind === "admin");
  };
  const unsubscribe = subscribeAccess(render);
  const open = () => {
    if (access.identity?.kind === "key") {
      void logoutKey().then(() => workspace?.notify("已退出 Key 工作区"))
        .catch((requestError) => workspace?.notify(requestError.message));
      return;
    }
    error.textContent = "";
    input.value = "";
    dialog.showModal();
    input.focus();
  };
  const submit = async (event) => {
    event.preventDefault();
    const submitButton = dialog.querySelector(".access-dialog-submit");
    submitButton.disabled = true;
    error.textContent = "";
    const controller = new AbortController();
    loginController = controller;
    try {
      await loginWithKey(input.value, { signal: controller.signal });
      if (controller.signal.aborted) return;
      dialog.close();
      input.value = "";
      workspace?.notify("已连接 Key 工作区");
    } catch (requestError) {
      if (!controller.signal.aborted) error.textContent = requestError.message;
    } finally {
      submitButton.disabled = false;
    }
  };
  const closeDialog = () => dialog.close();
  const onClosed = () => { loginController?.abort(); input.value = ""; };
  const refresh = () => {
    if (documentRef.visibilityState !== "hidden") void bootstrapConsole({ force: true }).catch(() => {});
  };
  button.addEventListener("click", open);
  form.addEventListener("submit", submit);
  dialog.querySelector(".access-dialog-close").addEventListener("click", closeDialog);
  dialog.querySelector(".access-dialog-cancel").addEventListener("click", closeDialog);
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
    dialog.removeEventListener("close", onClosed);
    documentRef.removeEventListener("visibilitychange", refresh);
    documentRef.defaultView?.removeEventListener("focus", refresh);
    dialog.remove();
    admin.remove();
    button.remove();
  };
}
