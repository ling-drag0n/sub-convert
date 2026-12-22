export async function writeClipboardText(value, {
  documentRef = globalThis.document,
  navigatorRef = globalThis.navigator,
} = {}) {
  const text = String(value ?? "");
  if (navigatorRef?.clipboard?.writeText) {
    try {
      await navigatorRef.clipboard.writeText(text);
      return true;
    } catch {
      // HTTP 页面或权限受限时尝试浏览器原生复制命令；错误不回显待复制内容。
    }
  }
  if (!documentRef?.createElement || !documentRef.body) {
    throw new Error("复制失败，当前浏览器未开放剪贴板");
  }
  const focused = documentRef.activeElement;
  const textarea = documentRef.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  try {
    // 原生模态框打开时 body 的其他子节点不可聚焦，复制节点必须放进弹窗。
    const container = focused?.closest?.("dialog[open]")
      || [...(documentRef.querySelectorAll?.("dialog[open]") || [])].at(-1)
      || documentRef.body;
    container.append(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    if (documentRef.execCommand?.("copy") !== true) {
      throw new Error("复制失败，请检查浏览器剪贴板权限后重试");
    }
    return true;
  } catch {
    throw new Error("复制失败，请检查浏览器剪贴板权限后重试");
  } finally {
    textarea.value = "";
    textarea.remove();
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }
}
