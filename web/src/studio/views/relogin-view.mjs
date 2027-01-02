import { escapeHtml } from "../lib/html.mjs";
import { setDisabled, setHidden, setPressed, setText } from "../core/view-utils.mjs";
import { summarizePromotion } from "../../lib/promotion-summary.mjs";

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
  if (failure.httpStatus) meta.push(`本站 HTTP ${failure.httpStatus}`);
  if (failure.providerStatus) meta.push(`上游 HTTP ${failure.providerStatus}`);
  if (failure.providerErrorLabel) meta.push(`上游分类：${failure.providerErrorLabel}`);
  if (failure.responseFormatLabel) meta.push(`响应：${failure.responseFormatLabel}`);
  if (failure.contentType) meta.push(`类型：${failure.contentType}`);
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

function renderPromotion(promotion, checking = false) {
  const summary = summarizePromotion(promotion, checking);
  if (!summary) return "";
  const { status, label, names, remaining, title } = summary;
  const content = names.length
    ? `${names.map(name =>
         `<span class="relogin-promotion-offer">${escapeHtml(name)}</span>`
       ).join('<span aria-hidden="true">·</span>')}
       ${remaining ? `<span class="relogin-promotion-more">+${escapeHtml(remaining)}</span>` : ""}`
    : `<span class="relogin-promotion-state">${escapeHtml(label)}</span>`;
  return `
    <span class="relogin-promotion-result" data-promotion-status="${escapeHtml(status)}"
      role="group" aria-label="优惠" title="${escapeHtml(title)}">${content}</span>`;
}

function renderCodeEditor(row) {
  if (row.readinessMode === "conflict") {
    return `<small class="relogin-code-hint">同时发现多种登录字段，请修正输入或手动选择登录方式。</small>`;
  }
  const challenge = row.challenge;
  if (challenge?.type === "email_otp") {
    const value = row.challengeInput?.emailCode || "";
    return `
      <div class="relogin-code-editor relogin-challenge-editor" data-relogin-challenge="email_otp">
        <label class="relogin-code-field">
          <span>邮箱验证码</span>
          <input class="relogin-code-input" type="text" inputmode="numeric"
            autocomplete="one-time-code" maxlength="6"
            data-relogin-challenge-field="emailCode" data-uid="${escapeHtml(row.uid)}"
            value="${escapeHtml(value)}" placeholder="6 位验证码"
            aria-label="${escapeHtml(`${row.email} 邮箱验证码`)}" />
        </label>
        <button class="text-button" type="button" data-relogin-action="submit-email-code"
          data-uid="${escapeHtml(row.uid)}">提交</button>
      </div>
      <small class="relogin-code-hint">${row.inboxUrl ? "取件地址自动获取超时，可在此手动提交最新验证码" : "请输入当前登录会话收到的 6 位邮箱验证码"}</small>`;
  }
  if (challenge?.type === "phone_number") {
    const value = row.challengeInput?.phoneNumber || "";
    const channels = Array.isArray(challenge.channels) && challenge.channels.length
      ? challenge.channels
      : ["sms"];
    const selectedChannel = channels.includes(row.challengeInput?.phoneChannel)
      ? row.challengeInput.phoneChannel
      : channels[0];
    return `
      <div class="relogin-code-editor relogin-challenge-editor" data-relogin-challenge="phone_number">
        <label class="relogin-code-field">
          <span>手机号</span>
          <input class="relogin-code-input" type="tel" inputmode="tel"
            autocomplete="tel" maxlength="32"
            data-relogin-challenge-field="phoneNumber" data-uid="${escapeHtml(row.uid)}"
            value="${escapeHtml(value)}" placeholder="+14155552671"
            aria-label="${escapeHtml(`${row.email} 国际手机号`)}" />
        </label>
        <label class="relogin-code-field">
          <span>接收方式</span>
          <select class="relogin-code-input relogin-challenge-select"
            data-relogin-challenge-field="phoneChannel" data-uid="${escapeHtml(row.uid)}"
            aria-label="${escapeHtml(`${row.email} 手机验证码接收方式`)}">
            ${channels.map(channel => `<option value="${escapeHtml(channel)}" ${channel === selectedChannel ? "selected" : ""}>${channel === "whatsapp" ? "WhatsApp" : "短信"}</option>`).join("")}
          </select>
        </label>
        <button class="text-button" type="button" data-relogin-action="submit-phone-challenge"
          data-uid="${escapeHtml(row.uid)}">发送验证码</button>
      </div>
      <small class="relogin-code-hint">填写以 + 开头的国际手机号，提交后继续收取短信或 WhatsApp 验证码</small>`;
  }
  if (challenge?.type === "phone_otp") {
    const value = row.challengeInput?.phoneCode || "";
    return `
      <div class="relogin-code-editor relogin-challenge-editor" data-relogin-challenge="phone_otp">
        <label class="relogin-code-field">
          <span>手机验证码</span>
          <input class="relogin-code-input" type="text" inputmode="numeric"
            autocomplete="one-time-code" maxlength="8"
            data-relogin-challenge-field="phoneCode" data-uid="${escapeHtml(row.uid)}"
            value="${escapeHtml(value)}" placeholder="4–8 位验证码"
            aria-label="${escapeHtml(`${row.email} 手机验证码`)}" />
        </label>
        <button class="text-button" type="button" data-relogin-action="submit-phone-challenge"
          data-uid="${escapeHtml(row.uid)}">提交</button>
      </div>
      <small class="relogin-code-hint">${escapeHtml(row.challengeInput?.phoneChannel ? `发送方式：${row.challengeInput.phoneChannel === "whatsapp" ? "WhatsApp" : "短信"}` : "请输入收到的 4–8 位手机验证码")}</small>`;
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

function workspaceKindLabel(kind) {
  if (kind === "organization") return "组织空间";
  if (kind === "personal") return "个人空间";
  return "工作区";
}

function workspaceDisplayLabel(workspace) {
  if (!workspace) return "未知工作区";
  return workspace.name || `${workspaceKindLabel(workspace.kind)} · ${workspace.id}`;
}

function renderWorkspaceSelector(row) {
  if (!row.result || row.workspaces?.length < 2) return "";
  const selectedId = row.selectedWorkspaceId || row.workspaceId || "";
  const currentLabel = row.workspaceLabel || "未知工作区";
  const sameAsCurrent = selectedId === row.workspaceId;
  return `
    <div class="relogin-workspace-control">
      <p class="relogin-workspace-current" title="${escapeHtml(currentLabel)}">
        当前生效：<strong>${escapeHtml(currentLabel)}</strong>
      </p>
      <label class="relogin-workspace-field">
        <span>选择空间</span>
        <select data-relogin-workspace="${escapeHtml(row.uid)}"
          aria-label="${escapeHtml(`${row.email} 选择工作区`)}"
          ${row.operationBusy ? "disabled" : ""}>
          ${row.workspaces.map(workspace => `
            <option value="${escapeHtml(workspace.id)}"
              ${workspace.id === selectedId ? "selected" : ""}>
              ${escapeHtml(workspaceDisplayLabel(workspace))}
            </option>`).join("")}
        </select>
      </label>
      <button class="button button-secondary relogin-workspace-button" type="button"
        data-relogin-action="workspace" data-uid="${escapeHtml(row.uid)}"
        data-workspace-id="${escapeHtml(selectedId)}"
        ${row.operationBusy || row.workspaceSwitchBusy || sameAsCurrent ? "disabled" : ""}>
        获取授权
      </button>
    </div>`;
}

function renderRow(row) {
  const readinessText = row.result
    ? row.authorizationProfile === "siwc"
      ? " · 回调已捕获，等待授权服务换票"
      : " · 登录资料已从内存清理"
    : row.ready
      ? " · 资料就绪"
      : ` · 缺少 ${escapeHtml(row.missing.join("、"))}`;
  const actionButtons = `
    ${
      row.canCancel
        ? `<button class="icon-button small danger-action" type="button"
             data-relogin-action="cancel" data-uid="${escapeHtml(row.uid)}"
             title="${escapeHtml(row.cancelLabel || "取消当前任务")}"
             aria-label="${escapeHtml(row.cancelLabel || "取消当前任务")}">×</button>`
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
        ? `${row.canCheckPromotion
          ? `<button class="icon-button small" type="button" data-relogin-action="promotions"
             data-uid="${escapeHtml(row.uid)}" title="检测优惠 / 试用" aria-label="检测优惠 / 试用"
             ${row.operationBusy || row.promotionChecking ? "disabled" : ""}>🎁</button>`
          : ""}
          ${row.authorizationMode !== "web"
          ? `<button class="icon-button small" type="button" data-relogin-action="probe"
             data-uid="${escapeHtml(row.uid)}" title="测活" aria-label="测活此账号"
             ${row.operationBusy ? "disabled" : ""}>◉</button>`
          : ""}`
        : ""
    }
    <button class="icon-button small danger-action" type="button" data-relogin-action="remove"
      data-uid="${escapeHtml(row.uid)}" title="删除此账号" aria-label="删除此账号"
      ${row.operationBusy ? "disabled" : ""}>×</button>`;
  return `
    <tr>
      <td><div class="account-cell">
        ${
          row.selectable
            ? `<label class="relogin-row-selection"
                 title="${row.authorizationMode === "web" ? "选择后可复制 Session / AT 或检测优惠" : "选择后可复制 AT 或测活"}">
                 <input type="checkbox"
                   data-relogin-select="${escapeHtml(row.uid)}"
                   aria-label="${escapeHtml(`选择 ${row.email}`)}"
                   ${row.selected ? "checked" : ""}
                   ${row.operationBusy ? "disabled" : ""} />
                 <span aria-hidden="true">选择</span>
               </label>`
            : ""
        }
        <span class="account-avatar">${escapeHtml(row.email.slice(0, 1).toUpperCase())}</span>
        <span class="account-copy"><strong title="${escapeHtml(row.email)}">${escapeHtml(row.email)}</strong>
          ${renderPromotion(row.promotion, row.promotionChecking)}
          <span class="relogin-account-meta">
            ${row.result ? `<small class="source-badge">${escapeHtml(row.authorizationLabel || (row.authorizationProfile === "siwc" ? "SIWC 回调" : "完整 OAuth"))}</small>` : ""}
            <small class="relogin-account-context" title="${escapeHtml(row.accountId)}">${escapeHtml(row.accountId || (row.result ? "" : "未指定上下文"))}</small>
          </span>
        </span>
      </div></td>
      <td><span class="source-badge" title="${escapeHtml(row.sourcePath)}">${escapeHtml(row.sourceName)}</span></td>
      <td><span class="relogin-readiness"><strong>${escapeHtml(row.modeLabel)}</strong>${readinessText}</span>${renderCodeEditor(row)}${renderWorkspaceSelector(row)}</td>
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

  function renderRows(rows, editingCodeUid) {
    const tbody = elements.reloginRows;
    if (!tbody) return;
    const input = editingCodeUid && [...tbody.querySelectorAll("[data-relogin-code-field]")]
      .find(element => element.dataset.uid === editingCodeUid);
    const current = input?.closest("tr");
    const row = rows.find(item => item.uid === editingCodeUid);
    if (!current || !row) {
      tbody.innerHTML = rows.map(renderRow).join("");
      return;
    }
    // 复用同一行模板更新状态与操作，但保留验证码控件，让原生焦点和光标连续。
    const template = tbody.ownerDocument.createElement("tbody");
    template.innerHTML = renderRow(row);
    for (const selector of [".account-cell", ".relogin-readiness", ".credential-status", ".row-actions"]) {
      current.querySelector(selector).replaceWith(template.querySelector(selector));
    }
    if (!row.result) current.querySelector(".relogin-workspace-control")?.remove();
    for (const field of current.querySelectorAll("[data-relogin-code-field]")) {
      const value = row[field.dataset.reloginCodeField] || "";
      if (field.value !== value) field.value = value;
    }
  }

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

  function renderAuthorizationModeControls(model = {}) {
    for (const button of query("[data-authorization-mode]")) {
      const active = button.dataset.authorizationMode === model.authorizationMode;
      button.classList.toggle("is-active", active);
      setPressed(button, active);
      button.setAttribute("aria-checked", String(active));
      button.tabIndex = active ? 0 : -1;
      setDisabled(button, model.controlsDisabled);
    }
    setText(
      elements.reloginAuthorizationHint,
      model.authorizationModes?.[model.authorizationMode]?.hint ||
        "选择授权目标"
    );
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
    setDisabled(elements.copyReloginSession, model.copySessionDisabled);
    setDisabled(elements.copyReloginAccessToken, model.copyAccessTokenDisabled);
    setText(
      elements.copyReloginSession?.querySelector("span"),
      model.copySessionCount ? `复制 Session (${model.copySessionCount})` : "复制 Session"
    );
    setText(
      elements.copyReloginAccessToken?.querySelector("span"),
      model.copyAccessTokenCount ? `复制 AT (${model.copyAccessTokenCount})` : "复制 AT"
    );
  }

  function renderPromotionControls(model = {}) {
    if (elements.reloginPromotionStatus) {
      elements.reloginPromotionStatus.value = model.promotionStatus || "";
      setDisabled(elements.reloginPromotionStatus, model.controlsDisabled);
    }
    if (elements.reloginPromotionOffer) {
      const current = model.promotionOffer || "";
      const offers = (model.promotionOffers || []).filter((offer) => offer?.value);
      elements.reloginPromotionOffer.innerHTML = [
        `<option value="">全部活动</option>`,
        ...(current && !offers.some(({ value }) => value === current)
          ? [`<option value="${escapeHtml(current)}" disabled>所选活动暂无匹配</option>`] : []),
        ...offers.map((offer) =>
          `<option value="${escapeHtml(offer.value)}">${escapeHtml(offer.label)}</option>`
        ),
      ].join("");
      elements.reloginPromotionOffer.value = current;
      setDisabled(
        elements.reloginPromotionOffer,
        Boolean(model.controlsDisabled) || (!offers.length && !current)
      );
    }
    setDisabled(elements.checkReloginPromotions, Boolean(model.promotionCheckDisabled));
    setText(
      elements.checkReloginPromotions?.querySelector("span"),
      model.promotionSelectedCount ? `检测优惠 (${model.promotionSelectedCount})` : "检测优惠"
    );
  }

  function render(model = {}, { editingCodeUid } = {}) {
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
    if (elements.stopRelogin) {
      const label = model.promotionChecking ? "停止优惠检测" : "取消当前重登";
      elements.stopRelogin.setAttribute("aria-label", label);
      elements.stopRelogin.title = label;
    }
    setHidden(elements.importCurrentRelogin, Boolean(model.controlsDisabled));
    renderRows(model.rows || [], editingCodeUid);
    if (elements.reloginInput && model.inputValue != null) {
      elements.reloginInput.value = model.inputValue;
    }
    renderModeControls(model);
    renderAuthorizationModeControls(model);
    renderExportControls(model);
    renderPromotionControls(model);
    setHidden(elements.reloginEmpty, Boolean(model.candidateCount));
    setText(elements.reloginEmpty?.querySelector("span"),
      model.promotionFiltered ? "当前优惠筛选没有匹配结果" : "等待重登账号");
    setDisabled(elements.reloginConcurrency, model.controlsDisabled);
    setDisabled(elements.reloginProbeModel, model.controlsDisabled);
    setDisabled(elements.reloginProbeConcurrency, model.controlsDisabled);
    if (elements.reloginConcurrency && model.concurrency != null) {
      elements.reloginConcurrency.value = String(model.concurrency);
    }
    if (elements.reloginProbeConcurrency && model.probeConcurrency != null) {
      elements.reloginProbeConcurrency.value = String(model.probeConcurrency);
    }
    for (const [control, hint, limit] of [
      [elements.reloginConcurrency, elements.reloginConcurrencyLimit, model.concurrencyLimit],
      [elements.reloginProbeConcurrency, elements.reloginProbeConcurrencyLimit, model.probeConcurrencyLimit],
    ]) {
      if (!control) continue;
      const isRelogin = control === elements.reloginConcurrency;
      if (limit && !isRelogin) control.max = String(limit);
      else control.removeAttribute("max");
      if (isRelogin) {
        const requested = model.concurrency || 5;
        const effective = limit ? Math.min(requested, limit) : requested;
        control.title = limit
          ? `期望同时执行 ${requested} 个；当前工作区上限 ${limit} 个，实际最多执行 ${effective} 个`
          : "填写正整数；实际执行受服务端队列约束";
        setText(
          hint,
          limit
            ? `工作区上限 ${limit} 个 · 本次最多 ${effective} 个`
            : "上限由服务端队列决定"
        );
      } else {
        control.title = limit
          ? `当前工作区最多同时执行 ${limit} 个；共享名额由服务器最终调度`
          : "填写正整数；实际执行受服务端队列约束";
        setText(hint, limit ? `当前工作区上限 ${limit}` : "上限由服务端队列决定");
      }
    }
    if (elements.reloginSelectAll) {
      setDisabled(elements.reloginSelectAll, model.selectAllDisabled);
      elements.reloginSelectAll.checked = Boolean(model.selectAllChecked);
      elements.reloginSelectAll.indeterminate = Boolean(model.selectAllIndeterminate);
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
      model.selectedProbeCount ? `测活所选 (${model.selectedProbeCount})` : "测活所选"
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
