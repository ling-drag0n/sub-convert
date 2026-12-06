import { escapeHtml } from "../lib/html.mjs";
import { setDisabled, setHidden, setPressed, setText } from "../core/view-utils.mjs";

function renderFailure(failure) {
  if (!failure) return "";
  const meta = [];
  if (failure.stageLabel) meta.push(`阶段：${failure.stageLabel}`);
  if (failure.oauthStepLabel) meta.push(`具体步骤：${failure.oauthStepLabel}`);
  if (failure.oauthReasonLabel) meta.push(`诊断：${failure.oauthReasonLabel}`);
  if (failure.retryable) meta.push("服务端标记为可重试");
  if (failure.code && failure.code !== "relogin_failed") {
    meta.push(`代码：${failure.code}`);
  }
  if (failure.providerStatus) meta.push(`上游 HTTP ${failure.providerStatus}`);
  if (failure.providerErrorLabel) meta.push(`上游分类：${failure.providerErrorLabel}`);
  if (failure.responseFormatLabel) meta.push(`响应：${failure.responseFormatLabel}`);
  return `
    <div class="relogin-error-card" role="alert" aria-label="${escapeHtml(
      `${failure.label}：${failure.reason}`
    )}">
      <p class="relogin-error-reason">${escapeHtml(failure.reason)}</p>
      ${failure.detail ? `<p class="relogin-error-detail">${escapeHtml(failure.detail)}</p>` : ""}
      ${meta.length ? `<p class="relogin-error-meta">${meta.map(escapeHtml).join(" · ")}</p>` : ""}
      ${
        failure.suggestion
          ? `<p class="relogin-error-suggestion">建议：${escapeHtml(failure.suggestion)}</p>`
          : ""
      }
    </div>`;
}

function renderProbe(probe) {
  if (!probe) return "";
  const summary = [
    probe.model,
    probe.reasoningEffort === "xhigh" ? "极高" : "",
    probe.checkedAtLabel,
    probe.status === "active" && probe.latencyMs
      ? `${(probe.latencyMs / 1000).toFixed(1)} 秒`
      : "",
    probe.retried ? "已自动重登 1 次" : ""
  ]
    .filter(Boolean)
    .join(" · ");
  const diagnostics = [
    probe.stageLabel ? `阶段：${probe.stageLabel}` : "",
    probe.httpStatus ? `本站 HTTP ${probe.httpStatus}` : "",
    probe.providerStatus ? `上游 HTTP ${probe.providerStatus}` : "",
    probe.code ? `代码：${probe.code}` : "",
    probe.diagnosticCode || "",
    probe.responseFormatLabel ? `响应：${probe.responseFormatLabel}` : "",
    probe.contentType ? `类型：${probe.contentType}` : ""
  ]
    .filter(Boolean)
    .join(" · ");
  return `
    <div class="relogin-probe-result">
      ${probe.message ? `<p class="relogin-progress-message">${escapeHtml(probe.message)}</p>` : ""}
      ${
        diagnostics
          ? `<p class="relogin-probe-diagnostics">${escapeHtml(diagnostics)}</p>`
          : ""
      }
      ${
        probe.recoveryMessage
          ? `<p class="relogin-progress-message">${escapeHtml(probe.recoveryMessage)}</p>`
          : ""
      }
      ${probe.recoveryFailure ? renderFailure(probe.recoveryFailure) : ""}
      ${summary ? `<small>${escapeHtml(summary)}</small>` : ""}
      ${
        probe.answer
          ? `<div class="relogin-probe-answer" role="region" aria-label="测活回复"><strong>模型回答</strong><pre>${escapeHtml(
              probe.answer
            )}</pre></div>`
          : ""
      }
    </div>`;
}

function renderCodeEditor(row) {
  if (row.readinessMode === "conflict") {
    return `<small class="relogin-code-hint">同时发现多种登录字段，请修正输入或手动选择登录方式。</small>`;
  }
  if (row.isEmailMode) {
    return `<small class="relogin-code-hint">${
      row.inboxUrl
        ? "登录后自动从收件箱获取验证码"
        : "登录触发验证码后弹窗输入，无需提前填写"
    }</small>`;
  }
  return `
    <div class="relogin-code-editor">
      <label class="relogin-code-field">
        <span>2FA 验证码</span>
        <input class="relogin-code-input" type="text" inputmode="numeric"
          autocomplete="one-time-code" maxlength="6"
          data-relogin-code-field="mfaCode" data-uid="${escapeHtml(row.uid)}"
          value="${escapeHtml(row.mfaCode)}" placeholder="自动/手动"
          aria-label="${escapeHtml(`${row.email} 2FA 验证码`)}"
          ${row.operationBusy ? "disabled" : ""} />
      </label>
      ${
        row.mfaSecret
          ? `<button class="text-button relogin-fill-code" type="button"
               data-relogin-action="fill-mfa" data-uid="${escapeHtml(row.uid)}"
               ${row.operationBusy ? "disabled" : ""}>当前码</button>`
          : ""
      }
    </div>
    <small class="relogin-code-hint">可留空，默认按 MFA / 2FA 密钥生成</small>`;
}

function renderRow(row) {
  const readinessText = row.result
    ? " · 登录资料已从内存清理"
    : row.ready
      ? " · 已就绪"
      : ` · 缺少 ${escapeHtml(row.missing.join("、"))}`;
  const actionButtons = `
    ${
      row.canCancel
        ? `<button class="icon-button small danger-action" type="button"
             data-relogin-action="cancel" data-uid="${escapeHtml(row.uid)}"
             title="取消当前任务" aria-label="取消当前任务">×</button>`
        : ""
    }
    <button class="icon-button small" type="button" data-relogin-action="run"
      data-uid="${escapeHtml(row.uid)}" title="${
        row.ready ? "重登此账号" : "资料不完整"
      }" aria-label="重登此账号" ${row.ready && !row.operationBusy ? "" : "disabled"}>↻</button>
    <button class="icon-button small" type="button" data-relogin-action="download"
      data-uid="${escapeHtml(row.uid)}" title="${escapeHtml(
        row.canExport ? `下载 ${row.formatLabel}` : "当前格式与结果不兼容"
      )}" aria-label="下载重登结果" ${row.canExport && !row.operationBusy ? "" : "disabled"}>↓</button>
    ${
      row.result
        ? `<button class="icon-button small" type="button" data-relogin-action="probe"
             data-uid="${escapeHtml(row.uid)}" title="测活" aria-label="测活此账号"
             ${row.operationBusy ? "disabled" : ""}>◉</button>
           <button class="icon-button small" type="button" data-relogin-action="open-security-settings"
             data-uid="${escapeHtml(row.uid)}" title="打开官方远端会话管理"
             aria-label="打开官方远端会话管理" ${row.operationBusy ? "disabled" : ""}>⚿</button>`
        : ""
    }
    <button class="icon-button small danger-action" type="button" data-relogin-action="remove"
      data-uid="${escapeHtml(row.uid)}" title="删除此账号" aria-label="删除此账号"
      ${row.operationBusy ? "disabled" : ""}>×</button>`;
  return `
    <tr>
      <td><div class="account-cell">
        ${
          row.result
            ? `<input class="relogin-probe-row-selection" type="checkbox"
                 data-probe-select="${escapeHtml(row.uid)}"
                 aria-label="${escapeHtml(`选择 ${row.email} 测活`)}"
                 ${row.selected ? "checked" : ""}
                 ${row.operationBusy ? "disabled" : ""} />`
            : ""
        }
        <span class="account-avatar">${escapeHtml(row.email.slice(0, 1).toUpperCase())}</span>
        <span class="account-copy"><strong title="${escapeHtml(row.email)}">${escapeHtml(row.email)}</strong>
          <small>${escapeHtml(row.accountId || "未指定上下文")}</small></span>
      </div></td>
      <td><span class="source-badge" title="${escapeHtml(row.sourcePath)}">${escapeHtml(row.sourceName)}</span></td>
      <td><span class="relogin-readiness"><strong>${escapeHtml(row.modeLabel)}</strong>${readinessText}</span>${renderCodeEditor(row)}</td>
      <td><div class="credential-status">
        <span class="status-badge status-${row.tone}" title="${escapeHtml(
          row.failure?.reason || row.message || row.statusLabel
        )}"><span></span>${escapeHtml(row.statusLabel)}</span>
        ${
          row.failure
            ? renderFailure(row.failure)
            : row.message
              ? `<p class="relogin-progress-message" role="status">${escapeHtml(row.message)}</p>`
              : ""
        }
        ${renderProbe(row.probe)}
      </div></td>
      <td class="action-column"><div class="row-actions">${actionButtons}</div></td>
    </tr>`;
}

export function createReloginView({ elements, root = elements?.root } = {}) {
  if (!elements) throw new TypeError("缺少重登视图元素");
  const query = selector => root?.querySelectorAll(selector) || [];

  function renderModeControls(model = {}) {
    for (const button of query("[data-relogin-mode]")) {
      const active = button.dataset.reloginMode === model.mode;
      button.classList.toggle("is-active", active);
      setPressed(button, active);
      button.setAttribute("aria-checked", String(active));
      button.tabIndex = active ? 0 : -1;
      setDisabled(button, model.controlsDisabled);
    }
    if (elements.reloginInput) elements.reloginInput.placeholder = model.modePlaceholder || "";
    setText(elements.reloginModeHint, model.modeHint || "");
    if (elements.reloginModeHint) elements.reloginModeHint.dataset.tone = model.modeHintTone || "ok";
  }

  function renderExportControls(model = {}) {
    for (const option of query("#relogin-export-format option")) {
      option.disabled = Boolean(model.disabledFormats?.includes(option.value));
    }
    setText(
      elements.downloadReloginResults?.querySelector("span"),
      model.downloadLabel || "下载新 JSON"
    );
    setDisabled(elements.reloginExportFormat, model.exportDisabled);
    if (elements.reloginExportFormat && model.exportFormat != null) {
      elements.reloginExportFormat.value = model.exportFormat;
    }
    setDisabled(elements.downloadReloginResults, model.downloadDisabled);
  }

  function render(model = {}) {
    setText(elements.reloginHeadingStatus, model.headingStatus || "等待账号");
    setText(elements.reloginInputStatus, model.inputStatus || "等待输入");
    setText(elements.reloginResultSummary, model.resultSummary || "");
    setText(elements.reloginProbeSummary, model.probeSummary || "");
    setDisabled(elements.startRelogin, model.startDisabled);
    setDisabled(elements.stopRelogin, !model.running);
    setDisabled(elements.probeReloginSelected, model.probeDisabled);
    setDisabled(elements.stopProbeRelogin, !model.probing);
    setHidden(elements.stopProbeRelogin, !model.probing);
    setHidden(elements.stopRelogin, !model.running || model.probing);
    setHidden(elements.importCurrentRelogin, Boolean(model.controlsDisabled));
    if (elements.reloginRows) {
      elements.reloginRows.innerHTML = (model.rows || []).map(renderRow).join("");
    }
    if (elements.reloginInput && model.inputValue != null) {
      elements.reloginInput.value = model.inputValue;
    }
    renderModeControls(model);
    renderExportControls(model);
    setHidden(elements.reloginEmpty, Boolean(model.candidateCount));
    setDisabled(elements.reloginConcurrency, model.controlsDisabled);
    setDisabled(elements.reloginProbeModel, model.controlsDisabled);
    setDisabled(elements.reloginProbeConcurrency, model.controlsDisabled);
    if (elements.reloginConcurrency && model.concurrency != null) {
      elements.reloginConcurrency.value = String(model.concurrency);
    }
    if (elements.reloginProbeConcurrency && model.probeConcurrency != null) {
      elements.reloginProbeConcurrency.value = String(model.probeConcurrency);
    }
    if (elements.reloginProbeSelectAll) {
      setDisabled(elements.reloginProbeSelectAll, model.selectAllDisabled);
      elements.reloginProbeSelectAll.checked = Boolean(model.selectAllChecked);
      elements.reloginProbeSelectAll.indeterminate = Boolean(model.selectAllIndeterminate);
    }
    for (const element of [
      elements.pickReloginFiles,
      elements.pickReloginFolder,
      elements.reloginDropZone,
      elements.reloginFileInput,
      elements.reloginFolderInput,
      elements.reloginInput,
      elements.clearRelogin
    ]) {
      setDisabled(element, model.controlsDisabled);
    }
    setText(
      elements.probeReloginSelected?.querySelector("span"),
      model.selectedCount ? `测活所选 (${model.selectedCount})` : "测活所选"
    );
    setText(elements.startRelogin?.querySelector("span"), model.startLabel || "开始重登");
  }

  return Object.freeze({
    render,
    setInputValue(value) {
      if (elements.reloginInput) elements.reloginInput.value = String(value ?? "");
    }
  });
}
