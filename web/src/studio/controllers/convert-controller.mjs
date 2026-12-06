import { encodeUtf8, zipSync } from "../../vendor/archive.mjs";
import { errorMessage } from "../lib/input-text.mjs";
import { escapeHtml } from "../lib/html.mjs";
import {
  FORMAT_LABELS,
  canConvertCredential,
  canConvertSelection,
  convertSessionAccounts,
  credentialFilename,
  deduplicateCredentials,
  formatLocalDate,
  isCredentialFile,
  maskCredentialPreview,
  parseSessionCredentials,
  requiresSingleAccountFile,
  sessionCredentialStatus
} from "../domain/credentials.mjs";
import { applyRefreshedCredential, canRefreshCredential as canRefreshDomain } from "../domain/refresh.mjs";
import { refreshCredential } from "../api/refresh.mjs";
import { mapConcurrentSettled } from "../lib/map-concurrent.mjs";

export function createConvertController({
  root,
  elements,
  lifecycle,
  accounts,
  operations,
  downloads,
  notify,
  renderIcons = () => {},
  navigate = () => {}
} = {}) {
  if (!root || !elements || !lifecycle || !accounts || !operations || !downloads) {
    throw new TypeError("格式转换 controller 参数不完整");
  }
  lifecycle = lifecycle.createScope ? lifecycle.createScope() : lifecycle;
  const documentRef = root.ownerDocument;
  const windowRef = documentRef.defaultView;

  const pageState = {
    query: "",
    statusFilter: "all",
    resultTab: "accounts",
    revealSecrets: false,
    refreshJobs: new Map(),
    refreshControllers: new Map(),
    refreshGeneration: 0,
    refreshDisclosureAccepted: false,
    refreshOperationActive: false
  };
  let credentialInputTimer;
  let disposed = false;
  let importGeneration = 0;
  let resolveRefreshConfirmation;

  function state() {
    return accounts.get();
  }

  function selectedCredentials() {
    return accounts.selectedRecords();
  }

  function formatLabel(format) {
    return FORMAT_LABELS[format] || "无可导出格式";
  }

  function isRefreshActive() {
    return pageState.refreshOperationActive
      || [...pageState.refreshJobs.values()].some(job => job?.status === "queued" || job?.status === "refreshing");
  }

  function mutationBlocked(action) {
    return disposed || !operations.assertMutationAllowed(action);
  }

  function canRefresh(record) {
    if (!canRefreshDomain(record)) return false;
    const capability = state().capabilities?.refresh;
    if (record.provider === "anthropic" && capability?.anthropicConfigured === false) return false;
    return !(record.provider === "openai" && capability?.openaiConfigured === false);
  }

  function refreshJob(record) {
    return pageState.refreshJobs.get(record.uid);
  }

  function visibleStatus(record) {
    const job = refreshJob(record);
    if (job?.status === "queued") return { value: "refreshable", label: "等待刷新", tone: "muted" };
    if (job?.status === "refreshing") return { value: "refreshable", label: "刷新中", tone: "warn" };
    if (job?.status === "success") return { value: "refreshable", label: "已刷新", tone: "ok" };
    if (job?.status === "error") return { value: "refreshable", label: "刷新失败", tone: "danger" };
    return sessionCredentialStatus(record);
  }

  function filteredCredentials() {
    const query = pageState.query.trim().toLowerCase();
    return state().records.filter(record => {
      const matchesQuery = !query || [
        record.email,
        record.name,
        record.accountId,
        record.organizationId,
        record.provider,
        record.accountType,
        record.sourceName,
        record.sourceFormat
      ].some(value => String(value || "").toLowerCase().includes(query));
      const status = sessionCredentialStatus(record);
      return matchesQuery && (pageState.statusFilter === "all" || status.value === pageState.statusFilter);
    });
  }

  function selectedJson(records = selectedCredentials()) {
    if (!records.length) return "";
    const format = state().format;
    if (!format) throw new Error("当前选择不可转换：没有共同兼容的输出格式");
    const converted = convertSessionAccounts(records, format);
    return converted ? JSON.stringify(converted, null, 2) : "";
  }

  function renderSummary() {
    const current = state();
    const selected = selectedCredentials();
    const format = current.format;
    const canExport = Boolean(format && canConvertSelection(selected, format));
    const singleAccount = selected.length > 1 && requiresSingleAccountFile(format);
    const busy = operations.isBusy();
    const providerCounts = current.records.reduce((counts, record) => {
      counts[record.provider] = (counts[record.provider] || 0) + 1;
      return counts;
    }, {});
    const providers = [
      providerCounts.openai ? `GPT ${providerCounts.openai}` : "",
      providerCounts.anthropic ? `Claude ${providerCounts.anthropic}` : ""
    ].filter(Boolean).join(" · ");
    elements.resultMeta.textContent = `${current.records.length} 个账号${providers ? ` · ${providers}` : ""} · ${format ? formatLabel(format) : "当前选择不可转换"}`;
    elements.selectionSummary.textContent = `已选 ${selected.length} 个`;
    elements.headingStatus.innerHTML = `<span class="status-dot"></span>${current.records.length ? `已识别 ${current.records.length} 个账号` : "等待输入"}`;
    elements.copyCombined.disabled = busy || selected.length === 0 || !canExport || singleAccount;
    elements.downloadCombined.disabled = busy || selected.length === 0 || !canExport || singleAccount;
    elements.downloadSelectedZip.disabled = busy || selected.length === 0 || !canExport;
    const refreshable = selected.filter(canRefresh).length;
    elements.refreshSelected.disabled = busy || refreshable === 0;
    elements.refreshSelected.classList.toggle("is-spinning", isRefreshActive());
    elements.refreshSelected.querySelector("span").textContent = isRefreshActive() ? "刷新中" : "刷新选中";
    for (const element of [
      elements.clearAll,
      elements.pickFiles,
      elements.pickFolder,
      elements.dropZone,
      elements.fileInput,
      elements.folderInput,
      elements.sourceInput,
      elements.openSessionPage,
      elements.readSessionClipboard,
      elements.loadExample
    ]) {
      if (element) element.disabled = busy;
    }
  }

  function renderFormatControls() {
    const selected = selectedCredentials();
    const format = state().format;
    const busy = operations.isBusy();
    for (const button of root.querySelectorAll("[data-format]")) {
      const compatible = canConvertSelection(selected, button.dataset.format);
      button.disabled = busy || !compatible;
      button.title = busy ? "凭据任务进行中，暂停切换输出格式" : compatible ? "" : "与当前所选账号不兼容";
      button.setAttribute("aria-pressed", String(button.dataset.format === format));
    }
    elements.previewFormat.textContent = format ? formatLabel(format) : "无可导出格式";
  }

  function renderRows() {
    const rows = filteredCredentials();
    const current = state();
    const format = current.format;
    const busy = operations.isBusy();
    const disabledReason = busy ? "凭据任务进行中，暂停账号操作" : "";
    elements.accountRows.innerHTML = rows.length ? rows.map(record => {
      const status = visibleStatus(record);
      const job = refreshJob(record);
      const refreshable = canRefresh(record);
      const title = record.email || record.name || record.accountId || "未命名账号";
      const detail = record.email && record.name !== record.email ? record.name : record.accountId || record.sourceName;
      const platform = record.provider === "anthropic" ? "CLAUDE" : "GPT";
      const kind = record.provider === "openai" && record.planType ? record.planType : record.accountType || "oauth";
      const compatible = Boolean(format && canConvertCredential(record, format));
      return `
        <tr>
          <td class="check-column">
            <input type="checkbox" data-select-uid="${escapeHtml(record.uid)}" aria-label="选择 ${escapeHtml(title)}"
              ${current.selected.has(record.uid) ? "checked" : ""} ${busy ? "disabled" : ""} />
          </td>
          <td><div class="account-cell">
            <span class="account-avatar">${escapeHtml(title.slice(0, 1).toUpperCase())}</span>
            <span class="account-copy"><strong title="${escapeHtml(title)}">${escapeHtml(title)}</strong>
            <small title="${escapeHtml(detail)}">${escapeHtml(detail)}</small></span>
          </div></td>
          <td><span class="source-badge">${escapeHtml(record.sourceFormat)}</span></td>
          <td><span class="plan-value">${escapeHtml(`${platform} · ${kind}`.toUpperCase())}</span></td>
          <td><div class="credential-status">
            <span class="status-badge status-${status.tone}" title="${escapeHtml(job?.message || status.label)}"><span></span>${escapeHtml(status.label)}</span>
            ${job?.status === "error" ? `<p class="refresh-error-message" tabindex="0" role="note">${escapeHtml(job.message || "刷新请求失败")}</p>` : ""}
          </div></td>
          <td><span class="date-value">${escapeHtml(formatLocalDate(record.expiresAt))}</span></td>
          <td class="action-column"><div class="row-actions">
            <button class="icon-button small${job?.status === "refreshing" ? " is-spinning" : ""}" type="button"
              data-row-action="refresh" data-uid="${escapeHtml(record.uid)}" title="${escapeHtml(refreshable ? disabledReason || "刷新此账号" : "该凭据不支持刷新")}"
              aria-label="刷新此账号" ${refreshable && !busy ? "" : "disabled"}><i data-lucide="refresh-cw"></i></button>
            <button class="icon-button small" type="button" data-row-action="copy" data-uid="${escapeHtml(record.uid)}"
              title="${escapeHtml(disabledReason || (compatible ? "复制此账号" : "当前输出格式与此账号不兼容"))}" aria-label="复制此账号"
              ${compatible && !busy ? "" : "disabled"}><i data-lucide="copy"></i></button>
            <button class="icon-button small" type="button" data-row-action="download" data-uid="${escapeHtml(record.uid)}"
              title="${escapeHtml(disabledReason || (compatible ? "下载此账号" : "当前输出格式与此账号不兼容"))}" aria-label="下载此账号"
              ${compatible && !busy ? "" : "disabled"}><i data-lucide="download"></i></button>
          </div></td>
        </tr>`;
    }).join("") : `<tr class="empty-row"><td colspan="7">${current.records.length ? "当前筛选没有匹配账号" : "粘贴或导入 JSON 后显示账号"}</td></tr>`;
    elements.selectVisible.checked = rows.length > 0 && rows.every(record => current.selected.has(record.uid));
    elements.selectVisible.indeterminate = rows.some(record => current.selected.has(record.uid)) && !elements.selectVisible.checked;
    elements.selectVisible.disabled = busy;
    renderIcons();
  }

  function renderJson() {
    if (documentRef.hidden || state().view !== "convert" || pageState.resultTab !== "json") {
      elements.jsonPreview.textContent = "";
      return;
    }
    const selected = selectedCredentials();
    const format = state().format;
    if (!selected.length) {
      elements.jsonPreview.textContent = "等待可转换账号";
      return;
    }
    if (!format) {
      elements.jsonPreview.textContent = "当前选择不可转换：没有共同兼容的输出格式";
      return;
    }
    try {
      const converted = convertSessionAccounts(selected, format);
      if (!converted) {
        elements.jsonPreview.textContent = "等待可转换账号";
        return;
      }
      const preview = pageState.revealSecrets ? converted : maskCredentialPreview(converted);
      elements.jsonPreview.textContent = JSON.stringify(preview, null, 2);
    } catch (error) {
      elements.jsonPreview.textContent = errorMessage(error, "当前选择不可转换");
      return;
    }
    elements.toggleSecrets.innerHTML = pageState.revealSecrets
      ? '<i data-lucide="eye-off"></i><span>隐藏敏感值</span>'
      : '<i data-lucide="eye"></i><span>显示完整值</span>';
    renderIcons();
  }

  function renderResultTab() {
    const isJson = pageState.resultTab === "json";
    elements.accountsPanel.hidden = isJson;
    elements.jsonPanel.hidden = !isJson;
    elements.accountsPanel.classList.toggle("is-active", !isJson);
    elements.jsonPanel.classList.toggle("is-active", isJson);
    for (const button of root.querySelectorAll("[data-result-tab]")) {
      button.setAttribute("aria-selected", String(button.dataset.resultTab === pageState.resultTab));
    }
  }

  function selectResultTab(tab) {
    if (!["accounts", "json"].includes(tab)) return;
    pageState.resultTab = tab;
    if (tab !== "json") pageState.revealSecrets = false;
    renderResultTab();
    renderJson();
  }

  function render() {
    if (disposed) return;
    renderSummary();
    renderFormatControls();
    renderRows();
    renderResultTab();
    renderJson();
  }

  function replaceCredentials(records, issues = []) {
    if (mutationBlocked("导入或清空账号数据")) return false;
    clearTimeout(credentialInputTimer);
    credentialInputTimer = undefined;
    importGeneration += 1;
    pageState.refreshGeneration += 1;
    for (const controller of pageState.refreshControllers.values()) controller.abort();
    pageState.refreshControllers.clear();
    pageState.refreshJobs.clear();
    pageState.refreshOperationActive = false;
    operations.setRefreshActive(false);
    accounts.replace(records, issues);
    pageState.query = "";
    pageState.statusFilter = "all";
    elements.accountSearch.value = "";
    elements.statusFilter.value = "all";
    elements.inputStatus.textContent = records.length
      ? `已识别 ${records.length} 个账号${issues.length ? `，${issues.length} 个问题` : ""}`
      : issues[0]?.reason || "等待输入";
    render();
    return true;
  }

  function parseCredentialInput() {
    clearTimeout(credentialInputTimer);
    credentialInputTimer = undefined;
    if (mutationBlocked("修改账号数据")) return;
    const input = elements.sourceInput.value;
    if (!input.trim()) {
      replaceCredentials([], []);
      return;
    }
    try {
      const parsed = parseSessionCredentials(input, "pasted-json");
      if (replaceCredentials(parsed.records, parsed.issues) && parsed.records.length) elements.sourceInput.value = "";
    } catch (error) {
      replaceCredentials([], [{ sourceName: "pasted-json", path: "$", reason: errorMessage(error, "账号解析失败") }]);
    }
  }

  async function importFiles(files) {
    if (mutationBlocked("导入账号数据")) return;
    clearTimeout(credentialInputTimer);
    credentialInputTimer = undefined;
    const generation = ++importGeneration;
    const validFiles = [...files].filter(isCredentialFile);
    if (!validFiles.length) {
      notify("没有找到 JSON、JSONL、NDJSON 或 TXT 文件", "danger");
      return;
    }
    const records = [];
    const issues = [];
    for (const file of validFiles) {
      try {
        const text = await file.text();
        if (disposed || generation !== importGeneration) return;
        const parsed = parseSessionCredentials(text, file.name);
        records.push(...parsed.records);
        issues.push(...parsed.issues);
      } catch (error) {
        if (disposed || generation !== importGeneration) return;
        issues.push({ sourceName: file.name, path: "$", reason: errorMessage(error, "文件读取失败") });
      }
    }
    if (disposed || generation !== importGeneration) return;
    if (!replaceCredentials(deduplicateCredentials(records), issues)) return;
    notify(`已读取 ${validFiles.length} 个文件，识别 ${records.length} 个账号`, records.length ? "ok" : "danger");
  }

  function selectFormat(format) {
    if (operations.isBusy()) return;
    if (!accounts.setFormat(format)) {
      notify("当前所选账号与该输出格式不兼容", "danger");
    }
  }

  function resolveRefreshDialog(accepted) {
    const resolve = resolveRefreshConfirmation;
    resolveRefreshConfirmation = undefined;
    if (accepted) pageState.refreshDisclosureAccepted = true;
    if (elements.refreshDialog.open) elements.refreshDialog.close();
    resolve?.(accepted);
  }

  function confirmRefresh(count) {
    if (pageState.refreshDisclosureAccepted) return Promise.resolve(true);
    elements.refreshDialogCount.textContent = `${count} 个账号`;
    elements.refreshDialog.showModal();
    return new Promise(resolve => {
      resolveRefreshConfirmation = resolve;
    });
  }

  function groupRefreshCredentials(records) {
    const groups = new Map();
    for (const record of records) {
      const key = [record.provider, record.refreshToken, record.clientId || "", record.scopes?.join(" ") || ""].join("\0");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    return [...groups.values()];
  }

  async function refreshSelected(request = { type: "selected" }) {
    if (credentialInputTimer) parseCredentialInput();
    if (mutationBlocked("执行新的刷新")) return;
    const selected = request.type === "row"
      ? state().records.filter(record => record.uid === request.uid)
      : selectedCredentials();
    const refreshable = selected.filter(canRefresh);
    if (!refreshable.length) {
      notify("所选账号没有可尝试刷新的 OAuth 凭据", "danger");
      return;
    }
    if (!(await confirmRefresh(refreshable.length)) || disposed) return;
    const generation = ++pageState.refreshGeneration;
    pageState.refreshOperationActive = true;
    operations.setRefreshActive(true);
    render();
    const groups = groupRefreshCredentials(refreshable);
    for (const record of refreshable) pageState.refreshJobs.set(record.uid, { status: "queued", message: "等待刷新" });
    render();
    try {
      const results = await mapConcurrentSettled(groups, async group => {
        if (generation !== pageState.refreshGeneration) return { aborted: group.length };
        const controller = new AbortController();
        const release = operations.registerAbortController(controller);
        for (const record of group) {
          pageState.refreshControllers.set(record.uid, controller);
          pageState.refreshJobs.set(record.uid, { status: "refreshing", message: "正在连接 OAuth 刷新服务" });
        }
        render();
        try {
          const source = accounts.records().find(record => record.uid === group[0].uid) || group[0];
          const payload = await refreshCredential(source, { signal: controller.signal });
          if (generation !== pageState.refreshGeneration) return { aborted: group.length };
          const now = new Date();
          for (const record of group) {
            const index = accounts.records().findIndex(item => item.uid === record.uid);
            if (index < 0) continue;
            const next = applyRefreshedCredential(accounts.records()[index], payload, now);
            accounts.updateRecord(record.uid, next);
            pageState.refreshJobs.set(record.uid, {
              status: "success",
              message: `刷新成功 · ${formatLocalDate(now)}`,
              at: now.toISOString()
            });
          }
          return { success: group.length };
        } catch (error) {
          if (generation !== pageState.refreshGeneration || error?.name === "AbortError") return { aborted: group.length };
          const message = errorMessage(error, "刷新请求失败", group.flatMap(record => [
            record.accessToken,
            record.refreshToken,
            record.idToken,
            record.apiKey,
            record.sessionKey,
            record.sessionToken
          ]));
          for (const record of group) pageState.refreshJobs.set(record.uid, { status: "error", message });
          return { failed: group.length };
        } finally {
          release();
          for (const record of group) pageState.refreshControllers.delete(record.uid);
          if (generation === pageState.refreshGeneration) render();
        }
      }, 2);
      if (generation !== pageState.refreshGeneration) return;
      const summary = results.reduce((total, result) => {
        const value = result.status === "fulfilled" ? result.value : { failed: 1 };
        total.success += value.success || 0;
        total.failed += value.failed || 0;
        return total;
      }, { success: 0, failed: 0 });
      notify(`刷新完成：成功 ${summary.success}，失败 ${summary.failed}`, summary.failed ? "danger" : "ok");
    } finally {
      if (generation === pageState.refreshGeneration) {
        pageState.refreshOperationActive = false;
        operations.setRefreshActive(false);
        render();
      }
    }
  }

  async function readClipboard() {
    if (mutationBlocked("读取剪贴板")) return;
    const generation = ++importGeneration;
    try {
      const value = await windowRef.navigator.clipboard.readText();
      if (disposed || generation !== importGeneration) return;
      if (!value.trim()) throw new Error("剪贴板为空");
      elements.sourceInput.value = value;
      parseCredentialInput();
      notify("已读取剪贴板中的 Session JSON");
    } catch (error) {
      if (disposed || generation !== importGeneration) return;
      notify(errorMessage(error, "读取剪贴板失败"), "danger");
    }
  }

  function openSessionPage() {
    if (!windowRef.open("https://chatgpt.com/api/auth/session", "_blank", "noopener,noreferrer")) {
      notify("浏览器拦截了新标签页，请允许弹窗后重试", "danger");
      return;
    }
    notify("已打开 Session 页面，复制完整 JSON 后读取剪贴板");
  }

  function loadExample() {
    const now = Math.trunc(Date.now() / 1e3) + 10080 * 60;
    const encode = value => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const session = {
      user: { id: "user-example-001", email: "demo@example.com" },
      account: { id: "account-example-001", planType: "plus" },
      expires: new Date(now * 1e3).toISOString(),
      accessToken: `${encode({ alg: "none", typ: "JWT" })}.${encode({
        exp: now,
        "https://api.openai.com/auth": { chatgpt_account_id: "account-example-001", chatgpt_user_id: "user-example-001", chatgpt_plan_type: "plus" },
        "https://api.openai.com/profile": { email: "demo@example.com" }
      })}.example`,
      sessionToken: "example-session-token"
    };
    elements.sourceInput.value = JSON.stringify(session, null, 2);
    parseCredentialInput();
  }

  function downloadCombined() {
    try {
      const records = selectedCredentials();
      const value = selectedJson(records);
      if (value) downloads.downloadText(value, credentialFilename(records.length === 1 ? records[0] : null, state().format));
    } catch (error) {
      notify(errorMessage(error, "合并下载失败"), "danger");
    }
  }

  function downloadSelectedZip() {
    const records = selectedCredentials();
    if (!records.length) return;
    const format = state().format;
    try {
      if (!format || !canConvertSelection(records, format)) {
        throw new Error("当前选中账号无法全部转换，已取消 ZIP 下载");
      }
      const files = Object.fromEntries(records.map((record, index) => [
        credentialFilename(record, format, index),
        encodeUtf8(JSON.stringify(convertSessionAccounts([record], format), null, 2))
      ]));
      if (Object.keys(files).length !== records.length) {
        throw new Error("ZIP 文件数量与选中账号数量不一致");
      }
      downloads.downloadZip(zipSync(files), `session-selected-${new Date().toISOString().slice(0, 10)}.zip`);
    } catch (error) {
      notify(errorMessage(error, "ZIP 下载失败"), "danger");
    }
  }

  function clear() {
    if (!replaceCredentials([], [])) return;
    elements.sourceInput.value = "";
    elements.inputStatus.textContent = "等待输入";
    render();
  }

  function onRowAction(action, uid) {
    const record = accounts.records().find(item => item.uid === uid);
    if (!record || operations.isBusy()) return;
    if (action === "refresh") refreshSelected({ type: "row", uid });
    if (action === "copy") {
      try {
        const value = selectedJson([record]);
        value && downloads.copyText(value).then(() => notify("已复制账号 JSON")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
      } catch (error) {
        notify(errorMessage(error, "复制失败"), "danger");
      }
    }
    if (action === "download") {
      try {
        const value = selectedJson([record]);
        value && downloads.downloadText(value, credentialFilename(record, state().format));
      } catch (error) {
        notify(errorMessage(error, "下载失败"), "danger");
      }
    }
  }

  function bind() {
    lifecycle.listen(elements.sourceInput, "input", () => {
      clearTimeout(credentialInputTimer);
      credentialInputTimer = setTimeout(parseCredentialInput, 180);
    });
    lifecycle.listen(elements.pickFiles, "click", () => elements.fileInput.click());
    lifecycle.listen(elements.pickFolder, "click", () => elements.folderInput.click());
    lifecycle.listen(elements.dropZone, "click", () => elements.fileInput.click());
    lifecycle.listen(elements.fileInput, "change", event => importFiles(event.target.files));
    lifecycle.listen(elements.folderInput, "change", event => importFiles(event.target.files));
    lifecycle.listen(elements.dropZone, "dragover", event => event.preventDefault());
    lifecycle.listen(elements.dropZone, "drop", event => {
      event.preventDefault();
      importFiles(event.dataTransfer.files);
    });
    lifecycle.listen(elements.loadExample, "click", loadExample);
    lifecycle.listen(elements.openSessionPage, "click", openSessionPage);
    lifecycle.listen(elements.readSessionClipboard, "click", readClipboard);
    lifecycle.listen(elements.accountSearch, "input", event => {
      pageState.query = event.target.value;
      renderRows();
    });
    lifecycle.listen(elements.statusFilter, "change", event => {
      pageState.statusFilter = event.target.value;
      renderRows();
    });
    lifecycle.listen(elements.refreshSelected, "click", () => refreshSelected());
    lifecycle.listen(elements.selectVisible, "change", event => {
      accounts.selectVisible(filteredCredentials(), event.target.checked);
    });
    lifecycle.listen(elements.accountRows, "change", event => {
      const input = event.target.closest("[data-select-uid]");
      if (!input) return;
      accounts.setSelected(input.dataset.selectUid, input.checked);
    });
    lifecycle.listen(elements.accountRows, "click", event => {
      const action = event.target.closest("[data-row-action]");
      if (action) onRowAction(action.dataset.rowAction, action.dataset.uid);
    });
    lifecycle.listen(elements.toggleSecrets, "click", () => {
      pageState.revealSecrets = !pageState.revealSecrets;
      renderJson();
    });
    lifecycle.listen(elements.copyCombined, "click", () => {
      try {
        const value = selectedJson();
        value && downloads.copyText(value).then(() => notify("已复制合并 JSON")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
      } catch (error) {
        notify(errorMessage(error, "复制失败"), "danger");
      }
    });
    lifecycle.listen(elements.downloadCombined, "click", downloadCombined);
    lifecycle.listen(elements.downloadSelectedZip, "click", downloadSelectedZip);
    lifecycle.listen(root, "click", event => {
      const format = event.target.closest("[data-format]");
      if (format) selectFormat(format.dataset.format);
      const resultTab = event.target.closest("[data-result-tab]");
      if (resultTab) selectResultTab(resultTab.dataset.resultTab);
    });
    lifecycle.listen(elements.cancelRefresh, "click", () => resolveRefreshDialog(false));
    lifecycle.listen(elements.confirmRefresh, "click", () => resolveRefreshDialog(true));
    lifecycle.listen(elements.refreshDialog, "cancel", event => {
      event.preventDefault();
      resolveRefreshDialog(false);
    });
  }

  function importCredentials(payload, sourceName = "本机授权结果") {
    const parsed = parseSessionCredentials(typeof payload === "string" ? payload : JSON.stringify(payload), sourceName);
    if (!parsed.records.length) throw new Error(parsed.issues[0]?.reason || "授权结果未包含可导入的账号");
    if (!replaceCredentials(parsed.records, parsed.issues)) {
      throw new Error("凭据任务进行中，请完成后再导入");
    }
    navigate("convert");
    return parsed.records.length;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    importGeneration += 1;
    clearTimeout(credentialInputTimer);
    pageState.refreshGeneration += 1;
    for (const controller of pageState.refreshControllers.values()) controller.abort();
    pageState.refreshControllers.clear();
    operations.setRefreshActive(false);
    resolveRefreshDialog(false);
    lifecycle.dispose();
  }

  const accountsUnsubscribe = accounts.subscribe(render);
  lifecycle.addCleanup(accountsUnsubscribe);
  bind();
  render();

  return Object.freeze({
    render,
    importCredentials,
    refreshSelected,
    clear,
    dispose
  });
}
