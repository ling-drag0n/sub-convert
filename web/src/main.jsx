import "./reference/session-studio.css";
import "./reference-extension.css";
import { mountWorkspace } from "./studio/workspace-controller.mjs";
import { mountAdvancedLauncher } from "./studio/advanced-launcher.mjs";
import { mountAccessLauncher } from "./access-launcher.mjs";

if (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")) {
  import("./admin-console.jsx")
    .then(({ mountAdminConsole }) => mountAdminConsole())
    .catch((error) => {
      document.querySelector("#app").textContent = error instanceof Error
        ? error.message
        : "管理端加载失败";
    });
} else {
  const workspace = mountWorkspace(document.querySelector("#app"));
  const disposeLauncher = mountAdvancedLauncher({ workspace });
  const disposeAccess = mountAccessLauncher({ workspace });

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      disposeLauncher();
      disposeAccess();
      workspace.dispose();
    });
  }
}
