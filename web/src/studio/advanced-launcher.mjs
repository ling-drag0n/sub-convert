// 首屏只加载入口按钮；React、配置面板和日志 UI 在用户打开时再加载。
export function mountAdvancedLauncher({ workspace, documentRef = document }) {
  const launcher = documentRef.createElement("button");
  launcher.type = "button";
  launcher.className = "studio-advanced-launcher";
  launcher.innerHTML = '<span aria-hidden="true">+</span>高级授权与集成';
  launcher.setAttribute("aria-haspopup", "dialog");
  const removeAction = workspace.addViewAction("relogin", launcher);
  let panel;
  let loading;
  let disposed = false;

  async function open() {
    if (disposed || loading) return;
    launcher.disabled = true;
    launcher.setAttribute("aria-busy", "true");
    loading = import("../advanced-console.jsx");
    try {
      const { mountAdvancedConsole } = await loading;
      if (disposed) return;
      panel ||= mountAdvancedConsole({ workspace, documentRef });
      panel.open(launcher);
    } catch (error) {
      workspace.notify(error instanceof Error ? error.message : "高级授权面板加载失败，请重试", "danger");
    } finally {
      loading = undefined;
      launcher.disabled = false;
      launcher.removeAttribute("aria-busy");
    }
  }
  launcher.addEventListener("click", open);

  return () => {
    disposed = true;
    launcher.removeEventListener("click", open);
    panel?.dispose();
    removeAction();
  };
}
