import { errorMessage } from "../lib/input-text.mjs";
import {
  exportMfaAccounts,
  mergeMfaFavorites,
  mfaCountdown,
  mfaRetryDelay,
  nextMfaRefreshAt,
  normalizeLocalMfaAccount,
  parseMfaAccounts,
  parseMfaEmails
} from "../domain/mfa.mjs";
import { lookupMfaCodes } from "../api/mfa.mjs";
import { clearLegacyMfaStorage } from "../api/browser-privacy.mjs";
import { createTotpInstance, formatTotpCode, maskTotpSecret, parseMfaText } from "../domain/totp.mjs";

import { escapeHtml } from "../lib/html.mjs";

export function createMfaController({
  root,
  elements,
  lifecycle,
  operations,
  downloads,
  notify,
  renderIcons = () => {},
  onSummaryChange = () => {}
} = {}) {
  if (!root || !elements || !lifecycle || !operations || !downloads) {
    throw new TypeError("MFA controller 参数不完整");
  }
  lifecycle = lifecycle.createScope ? lifecycle.createScope() : lifecycle;

  const pageState = {
    twoFaEntries: [],
    twoFaIssues: [],
    twoFaInstances: new Map(),
    twoFaCodes: new Map(),
    onlineResults: [],
    onlineFavorites: [],
    onlineQuery: [],
    onlineLoading: false,
    onlineController: undefined,
    onlineNextRefreshAt: 0,
    onlineRetryCount: 0,
    localAccounts: [],
    localInstances: new Map(),
    localCodes: new Map(),
    localEditingUid: undefined
  };
  let disposed = false;
  let localImportGeneration = 0;
  let twoFaImportGeneration = 0;
  let clockCleanup;
  const documentRef = root.ownerDocument;

  function isDisposed() {
    return disposed || lifecycle.disposed;
  }

  function twoFaRow(entry, timestamp = Date.now()) {
    const instance = pageState.twoFaInstances.get(entry.uid);
    if (!instance) return undefined;
    const counter = instance.counter({ timestamp });
    const remainingMs = instance.remaining({ timestamp });
    const previous = pageState.twoFaCodes.get(entry.uid);
    const code = previous?.counter === counter ? previous.code : instance.generate({ timestamp });
    const result = {
      code,
      counter,
      remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      progress: Math.max(0, Math.min(1, remainingMs / (entry.period * 1000)))
    };
    pageState.twoFaCodes.set(entry.uid, result);
    return result;
  }

  function localRow(account, timestamp = Date.now()) {
    let instance = pageState.localInstances.get(account.uid);
    if (!instance) {
      try {
        instance = createTotpInstance(account);
        pageState.localInstances.set(account.uid, instance);
      } catch {
        return undefined;
      }
    }
    const counter = instance.counter({ timestamp });
    const remainingMs = instance.remaining({ timestamp });
    const previous = pageState.localCodes.get(account.uid);
    const code = previous?.counter === counter ? previous.code : instance.generate({ timestamp });
    const result = {
      code,
      counter,
      remainingSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      progress: Math.max(0, Math.min(1, remainingMs / (account.period * 1000)))
    };
    pageState.localCodes.set(account.uid, result);
    return result;
  }

  function renderTwoFa() {
    if (isDisposed()) return;
    onSummaryChange(getSummary());
    if (documentRef.hidden) {
      elements.twoFaRows.innerHTML = "";
      elements.twoFaGlobalSeconds.textContent = "--";
      return;
    }
    elements.twoFaEmpty.hidden = pageState.twoFaEntries.length > 0;
    elements.copyAllTwoFa.disabled = pageState.twoFaEntries.length === 0;
    elements.twoFaResultSummary.textContent = `${pageState.twoFaEntries.length} 个验证码${pageState.twoFaIssues.length ? ` · ${pageState.twoFaIssues.length} 个问题` : ""}`;
    elements.twoFaHeadingStatus.textContent = pageState.twoFaEntries.length ? `${pageState.twoFaEntries.length} 个验证码自动刷新` : "等待密钥或邮箱";
    if (!pageState.twoFaEntries.length) {
      elements.twoFaRows.innerHTML = "";
      elements.twoFaGlobalSeconds.textContent = "--";
      return;
    }
    const timestamp = Date.now();
    let shortest = Infinity;
    elements.twoFaRows.innerHTML = pageState.twoFaEntries.map(entry => {
      const code = twoFaRow(entry, timestamp);
      if (!code) return "";
      shortest = Math.min(shortest, code.remainingSeconds);
      return `
        <tr>
          <td><div class="account-cell">
            <span class="account-avatar"><i data-lucide="key-round"></i></span>
            <span class="account-copy"><strong>${escapeHtml(entry.label)}</strong><small>${escapeHtml(entry.issuer || entry.sourceType)}</small></span>
          </div></td>
          <td><button class="totp-code" type="button" data-totp-code="${escapeHtml(entry.uid)}" title="复制验证码">${escapeHtml(formatTotpCode(code.code))}</button></td>
          <td><div class="totp-time"><span><strong data-totp-seconds="${escapeHtml(entry.uid)}">${code.remainingSeconds}</strong> 秒</span>
            <span class="totp-progress"><span data-totp-progress="${escapeHtml(entry.uid)}" style="width:${(code.progress * 100).toFixed(2)}%"></span></span></div></td>
          <td><div class="totp-config"><code>${escapeHtml(maskTotpSecret(entry.secret))}</code><small>${escapeHtml(entry.algorithm)} · ${entry.digits} 位 · ${entry.period}s</small></div></td>
          <td class="action-column"><div class="row-actions">
            <button class="icon-button small" type="button" data-twofa-action="copy" data-uid="${escapeHtml(entry.uid)}" title="复制验证码" aria-label="复制验证码"><i data-lucide="copy"></i></button>
            <button class="icon-button small" type="button" data-twofa-action="remove" data-uid="${escapeHtml(entry.uid)}" title="从结果移除" aria-label="从结果移除"><i data-lucide="x"></i></button>
          </div></td>
        </tr>`;
    }).join("");
    elements.twoFaGlobalSeconds.textContent = Number.isFinite(shortest) ? String(shortest) : "--";
    renderIcons();
  }

  function renderFavorites() {
    if (!pageState.onlineFavorites.length) {
      elements.mfaOnlineFavorites.innerHTML = '<span class="mfa-favorite-placeholder">尚未保存常用邮箱</span>';
      return;
    }
    elements.mfaOnlineFavorites.innerHTML = pageState.onlineFavorites.map(favorite => `
      <span class="mfa-favorite-chip">
        <button type="button" data-online-favorite-action="query" data-email="${escapeHtml(favorite.email)}">${escapeHtml(favorite.platform || favorite.email)}</button>
        <button type="button" data-online-favorite-action="remove" data-email="${escapeHtml(favorite.email)}" aria-label="移除常用邮箱"><i data-lucide="x"></i></button>
      </span>`).join("");
  }

  function renderOnline() {
    if (isDisposed()) return;
    if (documentRef.hidden) {
      elements.mfaOnlineFavorites.innerHTML = "";
      elements.mfaOnlineResults.innerHTML = "";
      return;
    }
    const now = Date.now();
    elements.mfaOnlineEmpty.hidden = pageState.onlineResults.length > 0 || pageState.onlineLoading;
    elements.queryOnlineMfa.disabled = pageState.onlineLoading;
    elements.saveMfaFavorites.disabled = pageState.onlineLoading || !parseMfaEmails(elements.mfaOnlineInput.value).emails.length;
    elements.queryOnlineMfa.classList.toggle("is-spinning", pageState.onlineLoading);
    elements.queryOnlineMfa.querySelector("span").textContent = pageState.onlineLoading ? "查询中" : "查询验证码";
    renderFavorites();
    elements.mfaOnlineResults.innerHTML = pageState.onlineLoading && !pageState.onlineResults.length
      ? '<div class="mfa-loading-row"><i data-lucide="refresh-cw"></i><span>正在查询在线验证码...</span></div>'
      : pageState.onlineResults.map(result => {
        const countdown = mfaCountdown(result, now);
        const expired = result.found && countdown.expired;
        const favorite = pageState.onlineFavorites.some(item => item.email === result.email);
        return `
          <article class="mfa-code-card${result.found ? "" : " is-missing"}${expired ? " is-expired" : ""}" data-online-mfa-card="${escapeHtml(result.uid)}">
            <div class="mfa-card-identity"><span class="account-avatar"><i data-lucide="mail"></i></span>
              <span class="account-copy"><strong>${escapeHtml(result.platform || "在线 2FA")}</strong><small>${escapeHtml(result.email || "未知邮箱")}</small></span>
            </div>
            <div class="mfa-card-note">${escapeHtml(result.note || result.error || "在线查询")}</div>
            ${result.found ? `
              <button class="totp-code" type="button" data-online-mfa-code="${escapeHtml(result.uid)}" ${expired ? "disabled" : ""}>${escapeHtml(formatTotpCode(result.code))}</button>
              <div class="totp-time"><span data-online-mfa-valid="${escapeHtml(result.uid)}" ${expired ? "hidden" : ""}><strong data-online-mfa-seconds="${escapeHtml(result.uid)}">${countdown.remainingSeconds}</strong> 秒</span>
                <span class="mfa-missing-state" data-online-mfa-expired="${escapeHtml(result.uid)}" ${expired ? "" : "hidden"}>已过期</span>
                <span class="totp-progress"><span data-online-mfa-progress="${escapeHtml(result.uid)}" style="width:${(countdown.progress * 100).toFixed(2)}%"></span></span></div>
            ` : '<span class="mfa-missing-state">未查询到可用验证码</span>'}
            <div class="row-actions">
              ${result.found ? `<button class="icon-button small" type="button" data-online-mfa-action="copy" data-uid="${escapeHtml(result.uid)}" ${expired ? "disabled" : ""}><i data-lucide="copy"></i></button>` : ""}
              <button class="icon-button small${favorite ? " is-selected" : ""}" type="button" data-online-mfa-action="favorite" data-uid="${escapeHtml(result.uid)}"><i data-lucide="database"></i></button>
            </div>
          </article>`;
      }).join("");
    renderIcons();
  }

  function renderLocal() {
    if (isDisposed()) return;
    onSummaryChange(getSummary());
    if (documentRef.hidden) {
      elements.localMfaResults.innerHTML = "";
      return;
    }
    const timestamp = Date.now();
    elements.localMfaEmpty.hidden = pageState.localAccounts.length > 0;
    elements.exportLocalMfa.disabled = !pageState.localAccounts.length;
    elements.localMfaStatus.textContent = `${pageState.localAccounts.length} 个本页账户`;
    elements.localMfaResults.innerHTML = pageState.localAccounts.map(account => {
      const code = localRow(account, timestamp);
      return `
        <article class="mfa-code-card">
          <div class="mfa-card-identity"><span class="account-avatar"><i data-lucide="key-round"></i></span>
            <span class="account-copy"><strong>${escapeHtml(account.platform || "本地 MFA")}</strong><small>${escapeHtml(account.email || "未命名账户")}</small></span>
          </div>
          <div class="mfa-card-note">${escapeHtml(account.note || maskTotpSecret(account.secret))}</div>
          ${code ? `<button class="totp-code" type="button" data-local-mfa-code="${escapeHtml(account.uid)}">${escapeHtml(formatTotpCode(code.code))}</button>
            <div class="totp-time"><span><strong data-local-mfa-seconds="${escapeHtml(account.uid)}">${code.remainingSeconds}</strong> 秒</span>
              <span class="totp-progress"><span data-local-mfa-progress="${escapeHtml(account.uid)}" style="width:${(code.progress * 100).toFixed(2)}%"></span></span></div>`
            : '<span class="mfa-missing-state">密钥解析失败</span>'}
          <div class="row-actions">
            ${code ? `<button class="icon-button small" type="button" data-local-mfa-action="copy" data-uid="${escapeHtml(account.uid)}"><i data-lucide="copy"></i></button>` : ""}
            <button class="icon-button small" type="button" data-local-mfa-action="edit" data-uid="${escapeHtml(account.uid)}"><i data-lucide="file-text"></i></button>
            <button class="icon-button small" type="button" data-local-mfa-action="remove" data-uid="${escapeHtml(account.uid)}"><i data-lucide="trash-2"></i></button>
          </div>
        </article>`;
    }).join("");
    renderIcons();
  }

  function render() {
    if (isDisposed()) return;
    renderTwoFa();
    renderOnline();
    renderLocal();
  }

  function getSummary() {
    return {
      twoFaCount: pageState.twoFaEntries.length + pageState.localAccounts.length,
      issueCount: pageState.twoFaIssues.length
    };
  }

  async function queryOnline({ automatic = false, quiet = false, emails } = {}) {
    if (isDisposed()) return;
    const parsed = emails ? { emails, invalid: [] } : parseMfaEmails(elements.mfaOnlineInput.value);
    if (!parsed.emails.length) {
      if (!quiet) notify(parsed.invalid.length ? "部分输入不是有效邮箱" : "请输入要查询的邮箱", "danger");
      return;
    }
    pageState.onlineController?.abort();
    const controller = new AbortController();
    const release = operations.registerAbortController(controller);
    pageState.onlineController = controller;
    const ownsRequest = () => pageState.onlineController === controller;
    const isCurrentRequest = () => !isDisposed() && ownsRequest() && !controller.signal.aborted;
    pageState.onlineLoading = true;
    pageState.onlineQuery = parsed.emails;
    pageState.onlineNextRefreshAt = 0;
    if (!automatic) pageState.onlineRetryCount = 0;
    elements.mfaOnlineStatus.textContent = `正在查询 ${parsed.emails.length} 个邮箱...`;
    render();
    try {
      const results = await lookupMfaCodes(parsed.emails, { signal: controller.signal });
      if (!isCurrentRequest()) return;
      pageState.onlineResults = results;
      pageState.onlineRetryCount = 0;
      pageState.onlineNextRefreshAt = nextMfaRefreshAt(results);
      const found = results.filter(result => result.found).length;
      elements.mfaOnlineStatus.textContent = `已查询 ${parsed.emails.length} 个邮箱 · ${found} 个验证码`;
      if (!quiet) notify(`在线查询完成：${found} 个验证码${parsed.invalid.length ? `，忽略 ${parsed.invalid.length} 项` : ""}`, found ? "ok" : "danger");
    } catch (error) {
      if (error?.name === "AbortError" || !isCurrentRequest()) return;
      const message = errorMessage(error, "在线查询失败", parsed.emails);
      if (automatic && isCurrentRequest() && pageState.onlineResults.some(result => result.found)) {
        pageState.onlineRetryCount += 1;
        const delay = mfaRetryDelay(pageState.onlineRetryCount);
        pageState.onlineNextRefreshAt = Date.now() + delay;
        elements.mfaOnlineStatus.textContent = `${message} · ${Math.ceil(delay / 1000)} 秒后自动重试`;
      } else {
        pageState.onlineNextRefreshAt = 0;
        elements.mfaOnlineStatus.textContent = message;
      }
      if (!quiet) notify(message, "danger");
    } finally {
      release();
      if (ownsRequest()) {
        pageState.onlineController = undefined;
        pageState.onlineLoading = false;
        if (!isDisposed()) render();
      }
    }
  }

  function parseTwoFa() {
    const parsed = parseMfaText(elements.twoFaInput.value);
    pageState.twoFaEntries = parsed.entries;
    pageState.twoFaIssues = parsed.issues;
    pageState.twoFaInstances = new Map(parsed.entries.map(entry => [entry.uid, createTotpInstance(entry)]));
    pageState.twoFaCodes = new Map();
    elements.twoFaInputStatus.textContent = parsed.entries.length
      ? `已识别 ${parsed.entries.length} 条${parsed.issues.length ? `，${parsed.issues.length} 个问题` : ""}`
      : parsed.issues[0]?.reason || "等待输入";
    renderTwoFa();
    if (parsed.entries.length) {
      elements.twoFaInput.value = "";
      notify(`已生成 ${parsed.entries.length} 个验证码`);
    } else if (parsed.issues.length) {
      notify(parsed.issues[0].reason, "danger");
    }
  }

  async function importTwoFaFiles(fileList) {
    if (isDisposed()) return;
    const files = [...(fileList || [])].filter(file => /\.(txt|csv)$/i.test(file?.name || ""));
    const generation = ++twoFaImportGeneration;
    elements.twoFaFileInput.value = "";
    if (!files.length) {
      notify("没有找到 TXT 或 CSV 文件", "danger");
      return;
    }
    try {
      const texts = await Promise.all(files.map(file => file.text()));
      if (isDisposed() || generation !== twoFaImportGeneration) return;
      elements.twoFaInput.value = texts.join("\n");
      parseTwoFa();
    } catch (error) {
      if (isDisposed() || generation !== twoFaImportGeneration) return;
      notify(errorMessage(error, "2FA 文件读取失败"), "danger");
    }
  }

  async function copyAllTwoFa() {
    if (isDisposed()) return;
    const timestamp = Date.now();
    const lines = pageState.twoFaEntries.map(entry => {
      const current = twoFaRow(entry, timestamp);
      return `${entry.label}\t${current?.code || ""}`;
    });
    if (!lines.length) return;
    try {
      await downloads.copyText(lines.join("\n"));
      notify(`已复制 ${lines.length} 个验证码`);
    } catch (error) {
      notify(
        errorMessage(
          error,
          "复制失败",
          [...pageState.twoFaEntries.map(entry => entry.secret), ...lines]
        ),
        "danger"
      );
    }
  }

  function saveFavorites() {
    const parsed = parseMfaEmails(elements.mfaOnlineInput.value);
    if (!parsed.emails.length) {
      notify(parsed.invalid.length ? "部分输入不是有效邮箱" : "请输入要保存的邮箱", "danger");
      return;
    }
    pageState.onlineFavorites = mergeMfaFavorites(pageState.onlineFavorites, parsed.emails.map(email => {
      const result = pageState.onlineResults.find(item => item.email === email);
      return { email, platform: result?.platform || "", note: result?.note || "" };
    }));
    renderOnline();
    notify(`已加入 ${parsed.emails.length} 个当前页面常用邮箱`);
  }

  function clearOnline() {
    if (isDisposed()) return;
    pageState.onlineController?.abort();
    pageState.onlineController = undefined;
    pageState.onlineLoading = false;
    pageState.onlineQuery = [];
    pageState.onlineResults = [];
    pageState.onlineNextRefreshAt = 0;
    pageState.onlineRetryCount = 0;
    elements.mfaOnlineInput.value = "";
    elements.mfaOnlineStatus.textContent = "等待查询";
    renderOnline();
  }

  function resetEditor() {
    pageState.localEditingUid = undefined;
    elements.localMfaForm.reset();
    elements.cancelLocalMfaEdit.hidden = true;
    elements.saveLocalMfa.querySelector("span").textContent = "加入本页";
  }

  function saveLocal() {
    const existing = pageState.localAccounts.find(account => account.uid === pageState.localEditingUid);
    try {
      const account = normalizeLocalMfaAccount({
        platform: elements.localMfaPlatform.value,
        email: elements.localMfaEmail.value,
        note: elements.localMfaNote.value,
        secret: elements.localMfaSecret.value,
        createdAt: existing?.createdAt
      }, 0, { uid: existing?.uid });
      pageState.localAccounts = existing
        ? pageState.localAccounts.map(item => item.uid === existing.uid ? account : item)
        : [...pageState.localAccounts, account];
      pageState.localInstances.delete(account.uid);
      pageState.localCodes.delete(account.uid);
      resetEditor();
      renderLocal();
      notify(existing ? "当前页面 MFA 账户已更新" : "MFA 账户已加入当前页面");
    } catch (error) {
      notify(errorMessage(error, "MFA 账户保存失败", [elements.localMfaSecret.value]), "danger");
      elements.localMfaSecret.focus();
    }
  }

  async function importLocal(file) {
    if (!file || isDisposed()) return;
    const generation = ++localImportGeneration;
    try {
      const text = await file.text();
      if (isDisposed() || generation !== localImportGeneration) return;
      const parsed = parseMfaAccounts(text);
      const existing = new Set(
        pageState.localAccounts.map(account => `${account.email}\0${account.secret}`)
      );
      const additions = parsed.accounts.filter(account => {
        const key = `${account.email}\0${account.secret}`;
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      });
      pageState.localAccounts = [...pageState.localAccounts, ...additions];
      pageState.localInstances.clear();
      pageState.localCodes.clear();
      renderLocal();
      notify(`已导入 ${additions.length} 个本地 MFA 账户${parsed.issues.length ? `，${parsed.issues.length} 个问题` : ""}`, additions.length ? "ok" : "danger");
    } catch (error) {
      if (isDisposed() || generation !== localImportGeneration) return;
      notify(errorMessage(error, "MFA JSON 导入失败"), "danger");
    }
  }

  function clearTwoFa() {
    if (isDisposed()) return;
    twoFaImportGeneration += 1;
    pageState.twoFaEntries = [];
    pageState.twoFaIssues = [];
    pageState.twoFaInstances.clear();
    pageState.twoFaCodes.clear();
    elements.twoFaInput.value = "";
    elements.twoFaInputStatus.textContent = "等待输入";
    renderTwoFa();
  }

  function clear() {
    if (isDisposed()) return;
    localImportGeneration += 1;
    twoFaImportGeneration += 1;
    pageState.onlineController?.abort();
    pageState.onlineController = undefined;
    pageState.onlineLoading = false;
    pageState.onlineQuery = [];
    pageState.onlineResults = [];
    pageState.onlineFavorites = [];
    pageState.onlineNextRefreshAt = 0;
    pageState.onlineRetryCount = 0;
    pageState.localAccounts = [];
    pageState.localInstances.clear();
    pageState.localCodes.clear();
    clearTwoFa();
    elements.mfaOnlineInput.value = "";
    elements.mfaOnlineStatus.textContent = "等待查询";
    resetEditor();
    render();
  }

  function tick() {
    if (isDisposed() || documentRef.hidden) return;
    const timestamp = Date.now();
    for (const entry of pageState.twoFaEntries) {
      const next = twoFaRow(entry, timestamp);
      const seconds = root.querySelector(`[data-totp-seconds="${entry.uid}"]`);
      const progress = root.querySelector(`[data-totp-progress="${entry.uid}"]`);
      const code = root.querySelector(`[data-totp-code="${entry.uid}"]`);
      if (next) {
        seconds && (seconds.textContent = String(next.remainingSeconds));
        progress && (progress.style.width = `${(next.progress * 100).toFixed(2)}%`);
        if (code) code.textContent = formatTotpCode(next.code);
      }
    }
    for (const account of pageState.localAccounts) {
      const next = localRow(account, timestamp);
      const seconds = root.querySelector(`[data-local-mfa-seconds="${account.uid}"]`);
      const progress = root.querySelector(`[data-local-mfa-progress="${account.uid}"]`);
      const code = root.querySelector(`[data-local-mfa-code="${account.uid}"]`);
      if (next) {
        seconds && (seconds.textContent = String(next.remainingSeconds));
        progress && (progress.style.width = `${(next.progress * 100).toFixed(2)}%`);
        if (code) code.textContent = formatTotpCode(next.code);
      }
    }
    if (!pageState.onlineLoading && pageState.onlineQuery.length && pageState.onlineNextRefreshAt && timestamp >= pageState.onlineNextRefreshAt) {
      pageState.onlineNextRefreshAt = 0;
      queryOnline({ emails: pageState.onlineQuery, quiet: true, automatic: true });
    }
  }

  function bind() {
    lifecycle.listen(elements.generateTwoFa, "click", parseTwoFa);
    lifecycle.listen(elements.loadTwoFaExample, "click", () => {
      twoFaImportGeneration += 1;
      elements.twoFaInput.value = [
        "JBSWY3DPEHPK3PXP",
        "otpauth://totp/Example:demo@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Example&algorithm=SHA1&digits=6&period=30"
      ].join("\n");
      parseTwoFa();
    });
    lifecycle.listen(elements.clearTwoFa, "click", clearTwoFa);
    lifecycle.listen(elements.pickTwoFaFile, "click", () => elements.twoFaFileInput.click());
    lifecycle.listen(elements.twoFaFileInput, "change", event => importTwoFaFiles(event.target.files));
    lifecycle.listen(elements.copyAllTwoFa, "click", copyAllTwoFa);
    lifecycle.listen(elements.twoFaInput, "input", () => {
      twoFaImportGeneration += 1;
      pageState.twoFaEntries = [];
      pageState.twoFaIssues = [];
      pageState.twoFaInstances = new Map();
      pageState.twoFaCodes = new Map();
      elements.twoFaInputStatus.textContent = elements.twoFaInput.value.trim() ? "待生成" : "等待输入";
      renderTwoFa();
    });
    lifecycle.listen(elements.twoFaInput, "keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        parseTwoFa();
      }
    });
    lifecycle.listen(elements.twoFaRows, "click", event => {
      const action = event.target.closest("[data-twofa-action]");
      const code = event.target.closest("[data-totp-code]");
      if (action?.dataset.twofaAction === "remove") {
        pageState.twoFaEntries = pageState.twoFaEntries.filter(entry => entry.uid !== action.dataset.uid);
        pageState.twoFaInstances.delete(action.dataset.uid);
        pageState.twoFaCodes.delete(action.dataset.uid);
        renderTwoFa();
      }
      if (action?.dataset.twofaAction === "copy" || code) {
        const uid = action?.dataset.uid || code?.dataset.totpCode;
        const value = pageState.twoFaCodes.get(uid)?.code;
        value && downloads.copyText(value).then(() => notify("已复制验证码")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
      }
    });
    lifecycle.listen(elements.queryOnlineMfa, "click", () => queryOnline());
    lifecycle.listen(elements.mfaOnlineInput, "input", renderOnline);
    lifecycle.listen(elements.mfaOnlineInput, "keydown", event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        queryOnline();
      }
    });
    lifecycle.listen(elements.clearOnlineMfa, "click", clearOnline);
    lifecycle.listen(elements.saveMfaFavorites, "click", saveFavorites);
    lifecycle.listen(elements.queryMfaFavorites, "click", () => queryOnline({ emails: pageState.onlineFavorites.map(item => item.email) }));
    lifecycle.listen(elements.mfaOnlineFavorites, "click", event => {
      const target = event.target.closest("[data-online-favorite-action]");
      if (!target) return;
      const email = target.dataset.email;
      if (target.dataset.onlineFavoriteAction === "query") {
        elements.mfaOnlineInput.value = email;
        queryOnline({ emails: [email] });
      } else {
        pageState.onlineFavorites = pageState.onlineFavorites.filter(item => item.email !== email);
        renderFavorites();
      }
    });
    lifecycle.listen(elements.mfaOnlineResults, "click", event => {
      const action = event.target.closest("[data-online-mfa-action]");
      const codeButton = event.target.closest("[data-online-mfa-code]");
      const uid = action?.dataset.uid || codeButton?.dataset.onlineMfaCode;
      const result = pageState.onlineResults.find(item => item.uid === uid);
      if (!result) return;
      if (action?.dataset.onlineMfaAction === "favorite") {
        const exists = pageState.onlineFavorites.some(item => item.email === result.email);
        pageState.onlineFavorites = exists
          ? pageState.onlineFavorites.filter(item => item.email !== result.email)
          : mergeMfaFavorites(pageState.onlineFavorites, [result]);
        renderOnline();
      } else if (result.code && !mfaCountdown(result).expired) {
        downloads.copyText(result.code).then(() => notify("已复制验证码")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
      }
    });
    lifecycle.listen(elements.localMfaForm, "submit", event => {
      event.preventDefault();
      saveLocal();
    });
    lifecycle.listen(elements.cancelLocalMfaEdit, "click", resetEditor);
    lifecycle.listen(elements.importLocalMfa, "click", () => elements.localMfaFileInput.click());
    lifecycle.listen(elements.localMfaFileInput, "change", event => {
      const file = event.target.files?.[0];
      event.target.value = "";
      importLocal(file);
    });
    lifecycle.listen(elements.exportLocalMfa, "click", () => downloads.downloadText(exportMfaAccounts(pageState.localAccounts), "mfa-accounts.json"));
    lifecycle.listen(elements.localMfaResults, "click", event => {
      const action = event.target.closest("[data-local-mfa-action]");
      const codeButton = event.target.closest("[data-local-mfa-code]");
      const uid = action?.dataset.uid || codeButton?.dataset.localMfaCode;
      const account = pageState.localAccounts.find(item => item.uid === uid);
      if (!account) return;
      if (action?.dataset.localMfaAction === "copy" || codeButton) {
        const code = pageState.localCodes.get(uid)?.code;
        code && downloads.copyText(code).then(() => notify("已复制验证码")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
      } else if (action?.dataset.localMfaAction === "edit") {
        pageState.localEditingUid = uid;
        elements.localMfaPlatform.value = account.platform || "";
        elements.localMfaEmail.value = account.email || "";
        elements.localMfaNote.value = account.note || "";
        elements.localMfaSecret.value = account.secret || "";
        elements.cancelLocalMfaEdit.hidden = false;
        elements.saveLocalMfa.querySelector("span").textContent = "更新本页账户";
      } else if (action?.dataset.localMfaAction === "remove") {
        pageState.localAccounts = pageState.localAccounts.filter(item => item.uid !== uid);
        pageState.localInstances.delete(uid);
        pageState.localCodes.delete(uid);
        renderLocal();
      }
    });
  }

  clockCleanup = lifecycle.interval(tick, 250);
  lifecycle.addCleanup(() => pageState.onlineController?.abort());
  bind();
  const api = {
    render,
    getSummary,
    queryOnline,
    clearOnline,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      localImportGeneration += 1;
      twoFaImportGeneration += 1;
      clockCleanup?.();
      clockCleanup = undefined;
      pageState.onlineController?.abort();
      pageState.onlineController = undefined;
      lifecycle.dispose();
      clearLegacyMfaStorage();
    }
  };
  render();
  return Object.freeze(api);
}
