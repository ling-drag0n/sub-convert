import "./studio/workspace.css";
import "./reference-extension.css";
import "./theme.css";
import "./ui/feedback.css";
import { readTheme, syncTheme } from "./theme.mjs";
import { watchSessionActivity } from "./api/console-client.mjs";
import { mountWorkspace } from "./studio/workspace-controller.mjs";
import { mountAdvancedLauncher } from "./studio/advanced-launcher.mjs";
import { mountAccessLauncher } from "./access-launcher.mjs";
import { mountReloginProxy } from "./studio/views/relogin-proxy.jsx";

syncTheme(readTheme(window), document);
const stopSessionActivity = watchSessionActivity(document);
if (import.meta.hot) import.meta.hot.dispose(stopSessionActivity);

if (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")) {
  import("./admin-console.jsx")
    .then(({ mountAdminConsole }) => mountAdminConsole())
    .catch((error) => {
      document.querySelector("#app").textContent = error instanceof Error
        ? error.message
        : "管理端加载失败";
    });
} else {
  const workspace = mountWorkspace(document.querySelector("#app"), { mountProxyInput: mountReloginProxy });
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
