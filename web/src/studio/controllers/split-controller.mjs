import { encodeUtf8, zipSync } from "../../vendor/archive.mjs";
import { escapeHtml } from "../lib/html.mjs";
import {
  canConvertCredential,
  convertSessionAccounts,
  requiresSingleAccountFile,
  sanitizeFilePrefix,
  splitSessionAccounts
} from "../domain/credentials.mjs";

export function createSplitController({
  root,
  elements,
  lifecycle,
  accounts,
  operations,
  downloads,
  notify,
  renderIcons = () => {}
} = {}) {
  if (!root || !elements || !lifecycle || !accounts || !operations || !downloads) {
    throw new TypeError("拆分 controller 参数不完整");
  }
  lifecycle = lifecycle.createScope ? lifecycle.createScope() : lifecycle;

  const pageState = {
    operation: "split",
    splitMode: "size",
    splitAmount: 5,
    splitPrefix: "session"
  };
  let disposed = false;

  function isDisposed() {
    return disposed || lifecycle.disposed;
  }

  function selectedCredentials() {
    return accounts.selectedRecords();
  }

  function exportError(selected, format) {
    const incompatible = selected.find(record => !canConvertCredential(record, format));
    if (!incompatible) return "";
    const platform = incompatible.provider === "anthropic" ? "Claude" : "GPT";
    const account = incompatible.email ? `（${incompatible.email}）` : "";
    return `${platform} ${incompatible.accountType || "credential"}${account} 与 ${format} 不兼容，已停止导出`;
  }

  function buildGroups() {
    const selected = selectedCredentials();
    const format = accounts.get().format || "sub2api";
    if (!selected.length) return [];
    if (selected.length > 1 && requiresSingleAccountFile(format)) return selected.map(record => [record]);
    if (pageState.operation === "merge") return [selected];
    return splitSessionAccounts(selected, pageState.splitAmount, pageState.splitMode);
  }

  function packageName(index, group) {
    const format = accounts.get().format || "sub2api";
    const prefix = sanitizeFilePrefix(pageState.splitPrefix, "session");
    return pageState.operation === "merge"
      ? `${prefix}.${format}.json`
      : `${prefix}_${String(index + 1).padStart(2, "0")}_${group.length}.${format}.json`;
  }

  function render() {
    if (isDisposed()) return;
    const selected = selectedCredentials();
    const groups = buildGroups();
    const format = accounts.get().format || "sub2api";
    const busy = operations.isBusy();
    const singleAccount = selected.length > 1 && requiresSingleAccountFile(format);
    const incompatible = exportError(selected, format);
    if (singleAccount && pageState.operation === "merge") pageState.operation = "split";
    const merging = pageState.operation === "merge";
    const reason = busy
      ? "凭据任务进行中，暂停拆分与组合导出"
      : incompatible
        ? incompatible
      : singleAccount
        ? "该格式按单账号文件导出"
        : "";
    for (const button of root.querySelectorAll("[data-operation]")) {
      const disabled = busy || (singleAccount && button.dataset.operation === "merge");
      button.disabled = disabled;
      button.title = reason;
      button.setAttribute("aria-pressed", String(button.dataset.operation === pageState.operation));
    }
    for (const button of root.querySelectorAll("[data-split-mode]")) {
      button.disabled = busy;
      button.setAttribute("aria-pressed", String(button.dataset.splitMode === pageState.splitMode));
    }
    elements.splitPrefix.disabled = busy;
    elements.splitAmount.disabled = busy;
    const splitAmountLabel = pageState.splitMode === "size" ? "每份账号数" : "输出文件份数";
    elements.splitAmountLabel.textContent = splitAmountLabel;
    elements.splitAmount.setAttribute("aria-label", splitAmountLabel);
    elements.splitAmount.title = pageState.splitMode === "size"
      ? "每个输出文件包含的账号数"
      : "拆分后生成的输出文件数量";
    elements.splitOnlySettings.hidden = merging || singleAccount;
    elements.packageTitle.textContent = merging ? "组合结果" : "拆分结果";
    elements.splitHeadingStatus.textContent = `${selected.length} 个账号参与导出`;
    elements.splitOutputLabel.textContent = merging ? "组合文件" : "输出文件";
    elements.splitSelectedCount.textContent = String(selected.length);
    elements.splitOutputCount.textContent = String(groups.length);
    elements.downloadPackages.disabled = busy || !groups.length;
    elements.downloadPackages.title = reason;
    elements.downloadPackages.innerHTML = merging
      ? '<i data-lucide="file-down"></i><span>下载合并 JSON</span>'
      : '<i data-lucide="archive"></i><span>下载全部 ZIP</span>';
    if (!groups.length) {
      elements.packageRows.innerHTML = "";
      elements.packageEmpty.hidden = false;
      renderIcons();
      return;
    }
    elements.packageEmpty.hidden = true;
    let cursor = 0;
    elements.packageRows.innerHTML = groups.map((group, index) => {
      const start = cursor + 1;
      cursor += group.length;
      const name = packageName(index, group);
      return `
        <tr>
          <td><span class="package-index">${String(index + 1).padStart(2, "0")}</span></td>
          <td><span class="file-name" title="${escapeHtml(name)}"><i data-lucide="file-json"></i>${escapeHtml(name)}</span></td>
          <td><strong>${group.length}</strong></td>
          <td><span class="range-value">${start} - ${cursor}</span></td>
          <td class="action-column">
            <button class="icon-button small" type="button" data-package-index="${index}"
              title="${escapeHtml(reason || "下载文件")}" aria-label="下载 ${escapeHtml(name)}"
              ${busy ? "disabled" : ""}><i data-lucide="download"></i></button>
          </td>
        </tr>`;
    }).join("");
    renderIcons();
  }

  function downloadGroup(index) {
    if (isDisposed() || operations.isBusy()) return;
    const groups = buildGroups();
    const group = groups[index];
    if (!group) return;
    const format = accounts.get().format || "sub2api";
    const incompatible = exportError(selectedCredentials(), format);
    if (incompatible) {
      notify(incompatible, "danger");
      return;
    }
    const value = convertSessionAccounts(group, format);
    if (pageState.operation === "merge") {
      downloads.downloadText(JSON.stringify(value, null, 2), packageName(index, group));
      return;
    }
    const files = {
      [packageName(index, group)]: encodeUtf8(JSON.stringify(value, null, 2))
    };
    downloads.downloadZip(zipSync(files), `${sanitizeFilePrefix(pageState.splitPrefix, "session")}_${String(index + 1).padStart(2, "0")}.zip`);
  }

  function downloadAll() {
    if (isDisposed() || operations.isBusy()) return;
    const groups = buildGroups();
    if (!groups.length) {
      notify("没有可导出的账号", "danger");
      return;
    }
    const format = accounts.get().format || "sub2api";
    const incompatible = exportError(selectedCredentials(), format);
    if (incompatible) {
      notify(incompatible, "danger");
      return;
    }
    if (pageState.operation === "merge") {
      downloads.downloadText(
        JSON.stringify(convertSessionAccounts(groups[0], format), null, 2),
        packageName(0, groups[0])
      );
      return;
    }
    const files = Object.fromEntries(
      groups.map((group, index) => [
        packageName(index, group),
        encodeUtf8(JSON.stringify(convertSessionAccounts(group, format), null, 2))
      ])
    );
    downloads.downloadZip(zipSync(files), `${sanitizeFilePrefix(pageState.splitPrefix, "session")}.zip`);
  }

  function clear() {
    if (isDisposed()) return;
    pageState.operation = "split";
    pageState.splitMode = "size";
    pageState.splitAmount = 5;
    pageState.splitPrefix = "session";
    elements.splitPrefix.value = pageState.splitPrefix;
    elements.splitAmount.value = String(pageState.splitAmount);
    render();
  }

  function bind() {
    lifecycle.listen(elements.splitPrefix, "input", event => {
      pageState.splitPrefix = event.target.value;
      render();
    });
    lifecycle.listen(elements.splitAmount, "input", event => {
      pageState.splitAmount = Math.max(1, Math.min(1000, Math.trunc(Number(event.target.value) || 1)));
      render();
    });
    lifecycle.listen(root, "click", event => {
      const operation = event.target.closest("[data-operation]");
      if (operation) {
        pageState.operation = operation.dataset.operation;
        render();
        return;
      }
      const mode = event.target.closest("[data-split-mode]");
      if (mode) {
        pageState.splitMode = mode.dataset.splitMode;
        render();
        return;
      }
      const packageButton = event.target.closest("[data-package-index]");
      if (packageButton) downloadGroup(Number(packageButton.dataset.packageIndex));
    });
    lifecycle.listen(elements.downloadPackages, "click", downloadAll);
  }

  const unsubscribe = accounts.subscribe(render);
  lifecycle.addCleanup(unsubscribe);
  bind();
  const api = {
    render,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      lifecycle.dispose();
    }
  };
  render();
  return Object.freeze(api);
}
