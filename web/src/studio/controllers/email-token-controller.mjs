import { errorMessage } from "../lib/input-text.mjs";
import {
  deduplicateCredentials,
  isCredentialFile,
  parseSessionCredentials
} from "../domain/credentials.mjs";
import { collectEmailTokens, emailTokenStatistics, serializeEmailTokens } from "../domain/email-token.mjs";

export function createEmailTokenController({
  root,
  elements,
  lifecycle,
  accounts,
  operations,
  downloads,
  notify
} = {}) {
  if (!root || !elements || !lifecycle || !accounts || !operations || !downloads) {
    throw new TypeError("邮箱 Token controller 参数不完整");
  }
  lifecycle = lifecycle.createScope ? lifecycle.createScope() : lifecycle;

  const pageState = {
    rows: [],
    fileName: "email_tokens.txt",
    includeRefresh: true,
    includeAccess: true,
    masked: true
  };
  let disposed = false;
  let importGeneration = 0;

  function isDisposed() {
    return disposed || lifecycle.disposed;
  }

  function isCurrentImport(generation) {
    return !isDisposed() && generation === importGeneration;
  }

  function options(masked = pageState.masked) {
    return {
      includeRefresh: pageState.includeRefresh,
      includeAccess: pageState.includeAccess,
      masked
    };
  }

  function output(masked = pageState.masked) {
    return serializeEmailTokens(pageState.rows, options(masked));
  }

  function render() {
    if (isDisposed()) return;
    const stats = emailTokenStatistics(pageState.rows);
    const value = output();
    const busy = operations.isBusy();
    elements.emailTokenAccountCount.textContent = String(stats.accounts);
    elements.emailTokenRtCount.textContent = String(stats.refreshTokens);
    elements.emailTokenAtCount.textContent = String(stats.accessTokens);
    elements.emailTokenRowCount.textContent = String(value ? value.split("\n").length : 0);
    elements.emailTokenOutput.value = value;
    elements.emailTokenFileName.textContent = pageState.fileName;
    elements.emailTokenHeadingStatus.textContent = stats.accounts
      ? `${stats.accounts} 个账号 · ${value ? value.split("\n").length : 0} 行`
      : "等待账号";
    elements.copyEmailToken.disabled = busy || !value;
    elements.downloadEmailToken.disabled = busy || !value;
    for (const element of [
      elements.pickEmailTokenFiles,
      elements.pickEmailTokenFolder,
      elements.emailTokenDropZone,
      elements.emailTokenFileInput,
      elements.emailTokenFolderInput,
      elements.emailTokenUseCurrent,
      elements.clearEmailToken
    ]) {
      element.disabled = busy;
    }
  }

  function setRows(records, fileName = "email_tokens") {
    if (isDisposed()) return false;
    pageState.rows = collectEmailTokens(records);
    pageState.fileName = "email_tokens.txt";
    pageState.masked = true;
    elements.emailTokenMaskPreview.checked = true;
    elements.emailTokenInputStatus.textContent = pageState.rows.length
      ? `已识别 ${emailTokenStatistics(pageState.rows).accounts} 个账号`
      : "未识别到 OAuth Token";
    if (fileName && fileName !== "email_tokens") {
      elements.emailTokenFileName.dataset.source = fileName;
    }
    render();
    return true;
  }

  async function importFiles(files) {
    if (isDisposed()) return;
    if (!operations.assertMutationAllowed("导入邮箱 Token")) return;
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
        if (!isCurrentImport(generation)) return;
        const parsed = parseSessionCredentials(text, file.name);
        records.push(...parsed.records);
        issues.push(...parsed.issues);
      } catch (error) {
        if (!isCurrentImport(generation)) return;
        issues.push({ sourceName: file.name, path: "$", reason: errorMessage(error, "文件读取失败") });
      }
    }
    if (!isCurrentImport(generation)) return;
    if (!setRows(deduplicateCredentials(records), validFiles.length === 1 ? validFiles[0].name : "email_tokens")) return;
    notify(
      records.length ? `已读取 ${validFiles.length} 个文件，生成 ${pageState.rows.length} 行` : issues[0]?.reason || "未识别到 OAuth Token",
      records.length ? "ok" : "danger"
    );
  }

  function useCurrent() {
    if (isDisposed()) return;
    if (!operations.assertMutationAllowed("读取当前账号")) return;
    importGeneration += 1;
    setRows(accounts.records(), "current_accounts");
    notify(`已从当前账号生成 ${pageState.rows.length} 行邮箱 Token`);
  }

  function clear() {
    if (isDisposed()) return;
    if (!operations.assertMutationAllowed("清空邮箱 Token")) return;
    importGeneration += 1;
    pageState.rows = [];
    pageState.fileName = "email_tokens.txt";
    elements.emailTokenInputStatus.textContent = "等待文件";
    render();
  }

  function bind() {
    lifecycle.listen(elements.pickEmailTokenFiles, "click", () => elements.emailTokenFileInput.click());
    lifecycle.listen(elements.pickEmailTokenFolder, "click", () => elements.emailTokenFolderInput.click());
    lifecycle.listen(elements.emailTokenDropZone, "click", () => elements.emailTokenFileInput.click());
    lifecycle.listen(elements.emailTokenFileInput, "change", event => importFiles(event.target.files));
    lifecycle.listen(elements.emailTokenFolderInput, "change", event => importFiles(event.target.files));
    lifecycle.listen(elements.emailTokenDropZone, "dragover", event => event.preventDefault());
    lifecycle.listen(elements.emailTokenDropZone, "drop", event => {
      event.preventDefault();
      importFiles(event.dataTransfer.files);
    });
    lifecycle.listen(elements.emailTokenUseCurrent, "click", useCurrent);
    lifecycle.listen(elements.emailTokenIncludeRt, "change", event => {
      pageState.includeRefresh = event.target.checked;
      render();
    });
    lifecycle.listen(elements.emailTokenIncludeAt, "change", event => {
      pageState.includeAccess = event.target.checked;
      render();
    });
    lifecycle.listen(elements.emailTokenMaskPreview, "change", event => {
      pageState.masked = event.target.checked;
      render();
    });
    lifecycle.listen(elements.clearEmailToken, "click", clear);
    lifecycle.listen(elements.copyEmailToken, "click", () => {
      const value = output(false);
      value && downloads.copyText(value).then(() => notify("已复制邮箱 Token")).catch(error => notify(errorMessage(error, "复制失败"), "danger"));
    });
    lifecycle.listen(elements.downloadEmailToken, "click", () => {
      const value = output(false);
      value && downloads.downloadText(value, pageState.fileName);
    });
  }

  const unsubscribe = accounts.subscribe(render);
  lifecycle.addCleanup(unsubscribe);
  bind();
  const api = {
    render,
    importFiles,
    useCurrent,
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      importGeneration += 1;
      lifecycle.dispose();
    }
  };
  render();
  return Object.freeze(api);
}
