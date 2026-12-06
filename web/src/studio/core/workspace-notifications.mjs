// Toast 通知基础设施，负责敏感信息脱敏与节点生命周期。
export function createWorkspaceNotifier({
  region,
  redact = value => String(value ?? ""),
  renderIcons = () => {},
  lifecycle
} = {}) {
  if (!region?.append) throw new TypeError("缺少通知容器");
  const nodes = new Set();

  function notify(message, tone = "ok") {
    if (lifecycle?.disposed) return null;
    const node = region.ownerDocument.createElement("div");
    node.className = `toast toast-${tone}`;
    const icon = region.ownerDocument.createElement("i");
    icon.dataset.lucide = tone === "danger" ? "circle-alert" : "circle-check";
    icon.setAttribute("aria-hidden", "true");
    const text = region.ownerDocument.createElement("span");
    text.textContent = redact(message);
    node.append(icon, text);
    region.append(node);
    nodes.add(node);
    renderIcons();
    const schedule = (callback, delay) => {
      if (lifecycle?.disposed) return undefined;
      try {
        return lifecycle?.timeout(callback, delay);
      } catch (error) {
        if (!lifecycle?.disposed) throw error;
        return undefined;
      }
    };
    const showTimer = schedule(() => node.classList.add("is-visible"), 10);
    const hideTimer = schedule(() => {
      node.classList.remove("is-visible");
      schedule(() => {
        node.remove();
        nodes.delete(node);
      }, 180);
    }, 2600);
    return {
      node,
      dismiss() {
        showTimer?.();
        hideTimer?.();
        node.remove();
        nodes.delete(node);
      }
    };
  }

  function clear() {
    for (const node of nodes) node.remove();
    nodes.clear();
  }

  lifecycle?.addCleanup(clear);
  return Object.freeze({ notify, clear });
}
