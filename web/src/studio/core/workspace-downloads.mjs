import { writeClipboardText } from "../../lib/clipboard.mjs";

// 所有下载与复制动作的基础设施。业务 controller 只提供数据与文件名。
export function createWorkspaceDownloads({
  documentRef = globalThis.document,
  navigatorRef = globalThis.navigator,
  lifecycle,
  downloadUrlRevokeDelayMs = 1000
} = {}) {
  if (!documentRef?.createElement) throw new TypeError("缺少 document");
  const trackedUrls = new Set();

  function track(url) {
    trackedUrls.add(url);
    const revokeLater = () => revoke(url);
    try {
      if (lifecycle?.timeout) {
        lifecycle.timeout(revokeLater, downloadUrlRevokeDelayMs);
      } else {
        setTimeout(revokeLater, downloadUrlRevokeDelayMs);
      }
    } catch {
      revokeLater();
    }
    return url;
  }

  function revoke(url) {
    if (!trackedUrls.delete(url)) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // 释放失败不影响页面销毁。
    }
  }

  function downloadBlob(blob, filename) {
    if (!(blob instanceof Blob)) throw new TypeError("下载内容必须是 Blob");
    const url = track(URL.createObjectURL(blob));
    const anchor = documentRef.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.click();
    return filename;
  }

  function downloadJson(value, filename) {
    const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return downloadBlob(new Blob([body], { type: "application/json;charset=utf-8" }), filename);
  }

  function downloadText(value, filename, mime = "text/plain;charset=utf-8") {
    return downloadBlob(new Blob([String(value ?? "")], { type: mime }), filename);
  }

  function downloadZip(bytes, filename) {
    return downloadBlob(new Blob([bytes], { type: "application/zip" }), filename);
  }

  async function copyText(value) {
    return writeClipboardText(value, { documentRef, navigatorRef });
  }

  function revokeAll() {
    for (const url of [...trackedUrls]) revoke(url);
    trackedUrls.clear();
  }

  lifecycle?.addCleanup(revokeAll);
  return Object.freeze({
    downloadBlob,
    downloadJson,
    downloadText,
    downloadZip,
    copyText,
    revokeAll
  });
}
