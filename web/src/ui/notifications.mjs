import { createFeedbackElement } from "./feedback-dom.mjs";

// 一份 DOM 通知实现：原生页面直接使用，React 只负责挂载容器。
export function createNotifier({
  region,
  redact = (value) => String(value ?? ""),
  signal,
  durationMs = 4_000,
} = {}) {
  const entries = new Set();
  let disposed = signal?.aborted === true;
  const documentRef = region.ownerDocument;

  function notify(message, tone = "ok") {
    if (disposed) return null;
    if (entries.size === 3) entries.values().next().value.dismiss();
    const node = createFeedbackElement({
      documentRef,
      message: redact(message),
      tone,
      onClose: () => entry.dismiss(),
    });
    node.classList.add("app-toast");
    region.append(node);

    const entry = {
      node,
      dismiss() {
        clearTimeout(timer);
        node.remove();
        entries.delete(entry);
      },
    };
    const timer = setTimeout(entry.dismiss, tone === "danger" ? durationMs * 1.5 : durationMs);
    entries.add(entry);
    return entry;
  }

  function clear() {
    for (const entry of entries) entry.dismiss();
  }

  function dispose() {
    disposed = true;
    clear();
    signal?.removeEventListener("abort", dispose);
  }

  signal?.addEventListener("abort", dispose, { once: true });
  return Object.freeze({ notify, clear, dispose });
}
