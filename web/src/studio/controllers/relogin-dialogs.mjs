import {
  EMAIL_OTP_MODE,
  PASSWORD_MFA_MODE,
  PHONE_CHANNELS,
  normalizePhoneNumber,
  normalizePhoneVerificationCode,
  normalizeVerificationCode,
  phoneChallengeMessage
} from "../domain/relogin-input.mjs";
import { createChallengeExpiredError } from "../lib/concurrency.mjs";

function openDialog(dialog) {
  if (!dialog || dialog.open) return;
  dialog.showModal?.();
}

function closeDialog(dialog) {
  if (!dialog?.close) return;
  if (dialog.open || dialog.hasAttribute?.("open")) dialog.close();
}

function focusDialogInput(input) {
  input?.focus({ preventScroll: true });
  input?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function setButtonLabel(button, value) {
  const label = button?.querySelector?.("span");
  if (label) label.textContent = value;
}

export function createReloginDialogs({
  elements,
  lifecycle,
  parseRecoveryCandidate = () => undefined,
  onChallengeCancel = () => {},
  onChallengeDismiss = () => {},
  onDialogOwnerChange = () => {}
} = {}) {
  if (!elements || !lifecycle) {
    throw new TypeError("重登 dialogs 参数不完整");
  }

  const scope = lifecycle.createScope ? lifecycle.createScope() : lifecycle;
  let disposed = false;
  let resolveReloginConfirmation;
  let resolveEmailCode;
  let rejectEmailCode;
  let resolvePhoneChallenge;
  let rejectPhoneChallenge;
  let resolveProbeConfirmation;
  let resolveRecovery;
  let rejectRecovery;
  let emailCodeClock;
  let phoneCodeClock;
  let recoveryDialogTimer;
  let phoneChallengePending = false;
  let dialogOwnerUid = "";
  let phoneChannel;
  let recoveryDialogState;

  function assertActive() {
    if (disposed || scope.disposed) throw new Error("重登对话框已销毁");
  }

  function setDialogOwner(uid) {
    const next = String(uid || "");
    if (dialogOwnerUid === next) return;
    dialogOwnerUid = next;
    onDialogOwnerChange(dialogOwnerUid);
  }

  function clearDialogOwner(uid) {
    if (!uid || dialogOwnerUid === uid) setDialogOwner("");
  }

  function clearEmailCodeClock() {
    emailCodeClock?.();
    emailCodeClock = undefined;
  }

  function clearPhoneCodeClock() {
    phoneCodeClock?.();
    phoneCodeClock = undefined;
  }

  function clearRecoveryDialogTimer() {
    recoveryDialogTimer?.();
    recoveryDialogTimer = undefined;
  }

  function resolveReloginDialog(value) {
    const resolve = resolveReloginConfirmation;
    resolveReloginConfirmation = undefined;
    closeDialog(elements.reloginDialog);
    resolve?.(value);
  }

  function showReloginConfirmation({ count, modeLabel, concurrency } = {}) {
    assertActive();
    resolveReloginDialog(false);
    if (elements.reloginDialogCount) {
      elements.reloginDialogCount.textContent = `${Number(count) || 0} 个账号`;
    }
    if (elements.reloginDialogMode) {
      elements.reloginDialogMode.textContent = modeLabel || "自动识别";
    }
    if (elements.reloginDialogConcurrency) {
      const count = Number.isInteger(Number(concurrency)) && Number(concurrency) >= 1
        ? Number(concurrency)
        : 1;
      elements.reloginDialogConcurrency.textContent = count > 1
        ? `多账号并发 · 同时 ${count} 个，验证弹窗依次处理`
        : "顺序登录 · 1 个账号";
    }
    return new Promise(resolve => {
      resolveReloginConfirmation = resolve;
      openDialog(elements.reloginDialog);
    });
  }

  function closeEmailCodeDialog(value, error) {
    const resolve = resolveEmailCode;
    const reject = rejectEmailCode;
    resolveEmailCode = undefined;
    rejectEmailCode = undefined;
    clearEmailCodeClock();
    closeDialog(elements.reloginEmailCodeDialog);
    if (elements.reloginEmailCodeInput) {
      elements.reloginEmailCodeInput.value = "";
      elements.reloginEmailCodeInput.removeAttribute("aria-invalid");
    }
    if (elements.reloginEmailCodeAccount) {
      elements.reloginEmailCodeAccount.textContent = "当前账号";
    }
    if (elements.reloginEmailCodeExpiry) {
      elements.reloginEmailCodeExpiry.textContent = "等待输入";
    }
    if (elements.reloginEmailCodeError) elements.reloginEmailCodeError.textContent = "";
    if (elements.submitReloginEmailCode) {
      elements.submitReloginEmailCode.disabled = true;
    }
    if (error) reject?.(error);
    else resolve?.(value);
  }

  // 关闭弹窗不等于取消验证；挑战仍由重登行内控件接管，避免弹窗被遮挡时
  // 只能重新发起整次登录。显式“取消登录”仍调用 closeEmailCodeDialog(null)。
  function dismissEmailCodeDialog() {
    closeDialog(elements.reloginEmailCodeDialog);
    onChallengeDismiss(dialogOwnerUid, {
      emailCode: elements.reloginEmailCodeInput?.value || ""
    });
  }

  function showEmailCodeDialog(candidate, challenge) {
    assertActive();
    closePhoneDialog(null);
    closeEmailCodeDialog(null);
    setDialogOwner(candidate?.uid);
    const expiresIn = Math.max(1, Number(challenge?.expires_in) || 180);
    const deadline = Date.now() + expiresIn * 1000;
    if (elements.reloginEmailCodeAccount) {
      elements.reloginEmailCodeAccount.textContent = candidate?.email || "当前账号";
    }
    if (elements.reloginEmailCodeDescription) {
      elements.reloginEmailCodeDescription.textContent =
        challenge?.reason === "email_otp_timeout"
          ? "自动取件在等待时限内没有发现本次新验证码。请输入最新验证码，或重新发送后再提交。"
        : ["oauth_required", "oauth_invalid_code"].includes(challenge?.reason)
          ? "账号已进入 Codex OAuth 授权，服务要求追加邮箱验证。请输入本次新收到的 6 位邮箱验证码。"
          : "登录请求已触发验证码发送。请查看邮箱后输入刚收到的 6 位邮箱验证码。";
    }
    if (elements.reloginEmailCodeInput) elements.reloginEmailCodeInput.value = "";
    if (elements.reloginEmailCodeError) {
      elements.reloginEmailCodeError.textContent = challenge?.reason === "email_otp_timeout"
        ? (challenge.message || "自动获取邮箱验证码超时，请输入最新验证码")
        : [
        "invalid_code",
        "oauth_invalid_code"
      ].includes(challenge?.reason)
        ? `验证码不正确，请输入新验证码（剩余 ${challenge?.attempts_left || 1} 次）`
        : "";
    }
    if (elements.submitReloginEmailCode) {
      elements.submitReloginEmailCode.disabled = true;
    }
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (elements.reloginEmailCodeExpiry) {
        elements.reloginEmailCodeExpiry.textContent = seconds
          ? `${seconds} 秒`
          : "已过期";
      }
      if (!seconds) closeEmailCodeDialog(null, createChallengeExpiredError());
    };
    tick();
    emailCodeClock = scope.interval(tick, 1000);
    return new Promise((resolve, reject) => {
      resolveEmailCode = resolve;
      rejectEmailCode = reject;
      // 弹窗统一使用浏览器模态层；切换到表格填写时只收起，不取消验证。
      openDialog(elements.reloginEmailCodeDialog);
      queueMicrotask(() => focusDialogInput(elements.reloginEmailCodeInput));
    });
  }

  function phoneChannelLabel(channel) {
    return channel === "whatsapp" ? "WhatsApp" : "短信";
  }

  function closePhoneDialog(value, error) {
    const resolve = resolvePhoneChallenge;
    const reject = rejectPhoneChallenge;
    resolvePhoneChallenge = undefined;
    rejectPhoneChallenge = undefined;
    clearPhoneCodeClock();
    phoneChallengePending = false;
    elements.reloginPhoneDialog?.removeAttribute("aria-busy");
    closeDialog(elements.reloginPhoneDialog);
    for (const input of [elements.reloginPhoneNumberInput, elements.reloginPhoneCodeInput]) {
      input.value = "";
      input.disabled = false;
      input.removeAttribute("aria-invalid");
    }
    if (elements.reloginPhoneChannels) {
      for (const button of elements.reloginPhoneChannels.querySelectorAll(
        "[data-phone-channel]"
      )) {
        button.disabled = false;
      }
    }
    if (elements.reloginPhoneAccount) {
      elements.reloginPhoneAccount.textContent = "当前账号";
    }
    if (elements.reloginPhoneChannelLabel) {
      elements.reloginPhoneChannelLabel.textContent = "短信";
    }
    if (elements.reloginPhoneExpiry) {
      elements.reloginPhoneExpiry.textContent = "等待输入";
    }
    if (elements.reloginPhoneError) elements.reloginPhoneError.textContent = "";
    if (elements.submitReloginPhone) {
      elements.submitReloginPhone.disabled = true;
      setButtonLabel(elements.submitReloginPhone, "提交验证码");
    }
    if (error) reject?.(error);
    else resolve?.(value);
  }

  // 保留 resolvePhoneChallenge 和倒计时，让表格中的手机号/验证码控件可以
  // 在弹窗关闭后继续提交同一个 challenge。
  function dismissPhoneDialog() {
    closeDialog(elements.reloginPhoneDialog);
    onChallengeDismiss(dialogOwnerUid, {
      phoneNumber: elements.reloginPhoneNumberInput?.value || "",
      phoneCode: elements.reloginPhoneCodeInput?.value || "",
      phoneChannel
    });
  }

  function submitPhoneChallenge(value) {
    const resolve = resolvePhoneChallenge;
    if (!resolve || phoneChallengePending) return;
    phoneChallengePending = true;
    resolvePhoneChallenge = undefined;
    rejectPhoneChallenge = undefined;
    clearPhoneCodeClock();
    elements.reloginPhoneExpiry.textContent = "提交中";
    elements.reloginPhoneDialog?.setAttribute("aria-busy", "true");
    if (elements.reloginPhoneNumberInput) {
      elements.reloginPhoneNumberInput.disabled = true;
    }
    if (elements.reloginPhoneCodeInput) {
      elements.reloginPhoneCodeInput.disabled = true;
    }
    if (elements.reloginPhoneChannels) {
      for (const button of elements.reloginPhoneChannels.querySelectorAll(
        "[data-phone-channel]"
      )) {
        button.disabled = true;
      }
    }
    if (elements.submitReloginPhone) {
      elements.submitReloginPhone.disabled = true;
      setButtonLabel(elements.submitReloginPhone, "正在提交…");
    }
    if (elements.reloginPhoneError) {
      elements.reloginPhoneError.textContent =
        "正在提交验证，请稍候；窗口会保留，可取消本次操作。";
    }
    resolve(value);
  }

  function showPhoneDialog(candidate, challenge) {
    assertActive();
    // 同一任务可能先经历邮箱验证再进入手机号绑定；原弹窗必须先关闭，
    // 否则浏览器会把后续手机号弹窗压在旧邮箱弹窗后面。
    closeEmailCodeDialog(null);
    const continuing = phoneChallengePending && dialogOwnerUid === candidate?.uid;
    const wasNumberStep = !elements.reloginPhoneNumberField.hidden;
    if (continuing) {
      clearPhoneCodeClock();
      phoneChallengePending = false;
      elements.reloginPhoneDialog?.removeAttribute("aria-busy");
    } else {
      closePhoneDialog(null);
    }
    setDialogOwner(candidate?.uid);
    const type = String(challenge?.type || "phone_number").toLowerCase();
    const expiresIn = Math.max(1, Number(challenge?.expires_in) || 180);
    const deadline = Date.now() + expiresIn * 1000;
    const numberStep = type === "phone_number";
    const channels = Array.isArray(challenge?.channels)
      ? challenge.channels.map(value => String(value).toLowerCase()).filter(value => PHONE_CHANNELS.includes(value))
      : PHONE_CHANNELS;
    const challengeChannel = String(challenge?.channel || "").toLowerCase();
    if (numberStep) phoneChannel = channels.includes(challengeChannel) ? challengeChannel : channels[0];
    else if (PHONE_CHANNELS.includes(challengeChannel)) phoneChannel = challengeChannel;
    else if (!continuing) phoneChannel = undefined;
    elements.reloginPhoneNumberInput.disabled = !numberStep;
    elements.reloginPhoneCodeInput.disabled = numberStep;
    if (elements.reloginPhoneAccount) {
      elements.reloginPhoneAccount.textContent = candidate?.email || "当前账号";
    }
    if (elements.reloginPhoneNumberField) {
      elements.reloginPhoneNumberField.hidden = !numberStep;
    }
    if (elements.reloginPhoneCodeField) {
      elements.reloginPhoneCodeField.hidden = numberStep;
    }
    if (elements.reloginPhoneChannels) {
      elements.reloginPhoneChannels.hidden = !numberStep;
      for (const button of elements.reloginPhoneChannels.querySelectorAll(
        "[data-phone-channel]"
      )) {
        button.disabled = !channels.includes(button.dataset.phoneChannel);
        button.setAttribute(
          "aria-checked",
          String(button.dataset.phoneChannel === phoneChannel)
        );
      }
    }
    if (elements.reloginPhoneChannelLabel) {
      elements.reloginPhoneChannelLabel.textContent = phoneChannel
        ? phoneChannelLabel(phoneChannel) : numberStep ? "暂无可用方式" : "以实际接收方式为准";
    }
    if (elements.reloginPhoneError) {
      // 服务端再次要求同一步骤时不一定附带具体错误码，避免看上去像点击无效。
      const repeatMessage = continuing && wasNumberStep === numberStep
        ? (numberStep ? "请核对手机号后重新提交" : "请核对手机验证码后重新提交") : "";
      elements.reloginPhoneError.textContent = numberStep && !phoneChannel
        ? "当前没有可用的验证码发送方式"
        : String(challenge?.message || "").trim()
          || phoneChallengeMessage(challenge)
          || repeatMessage;
    }
    if (elements.submitReloginPhone) {
      // 空值和格式错误由表单明确提示，不静默禁用按钮或依赖某次 input 事件。
      elements.submitReloginPhone.disabled = numberStep && !phoneChannel;
      setButtonLabel(
        elements.submitReloginPhone,
        numberStep ? "发送验证码" : "提交验证码"
      );
    }
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (elements.reloginPhoneExpiry) {
        elements.reloginPhoneExpiry.textContent = seconds
          ? `${seconds} 秒`
          : "已过期";
      }
      if (!seconds) closePhoneDialog(null, createChallengeExpiredError());
    };
    tick();
    phoneCodeClock = scope.interval(tick, 1000);
    return new Promise((resolve, reject) => {
      resolvePhoneChallenge = resolve;
      rejectPhoneChallenge = reject;
      openDialog(elements.reloginPhoneDialog);
      queueMicrotask(() => focusDialogInput(
        numberStep
          ? elements.reloginPhoneNumberInput
          : elements.reloginPhoneCodeInput
      ));
    });
  }

  function closeRecoveryDialog(value, error) {
    const resolve = resolveRecovery;
    const reject = rejectRecovery;
    const ownerUid = recoveryDialogState?.uid;
    resolveRecovery = undefined;
    rejectRecovery = undefined;
    clearRecoveryDialogTimer();
    recoveryDialogState = undefined;
    for (const element of [
      elements.probeRecoveryPassword,
      elements.probeRecoveryMfa,
      elements.probeRecoveryInbox
    ]) {
      if (element) element.value = "";
    }
    if (elements.probeRecoveryError) elements.probeRecoveryError.textContent = "";
    if (elements.probeRecoveryAccount) {
      elements.probeRecoveryAccount.textContent = "";
    }
    closeDialog(elements.probeRecoveryDialog);
    if (ownerUid && dialogOwnerUid === ownerUid) clearDialogOwner(ownerUid);
    if (error) reject?.(error);
    else resolve?.(value);
  }

  function showRecoveryDialog({
    candidate,
    signal,
    deadline = Date.now() + 180000,
    onStatusChange
  } = {}) {
    assertActive();
    if (!candidate?.email) return Promise.resolve(null);
    if (signal?.aborted) return Promise.resolve(null);
    closeRecoveryDialog(null);
    const state = {
      uid: candidate.uid || "",
      email: candidate.email,
      accountId: candidate.accountId || ""
    };
    recoveryDialogState = state;
    setDialogOwner(state.uid);
    if (elements.probeRecoveryAccount) {
      elements.probeRecoveryAccount.textContent = state.email;
    }
    if (elements.probeRecoveryMode) {
      elements.probeRecoveryMode.value = PASSWORD_MFA_MODE;
    }
    if (elements.probeRecoveryPasswordFields) {
      elements.probeRecoveryPasswordFields.hidden = false;
    }
    if (elements.probeRecoveryInboxField) {
      // 密码 + 2FA 后也可能继续要求邮箱 OTP；收件箱不是邮箱登录方式专属字段。
      elements.probeRecoveryInboxField.hidden = false;
    }
    onStatusChange?.("reauthorizing");
    const closeOnAbort = () => closeRecoveryDialog(null);
    signal?.addEventListener("abort", closeOnAbort, { once: true });
    return new Promise((resolve, reject) => {
      resolveRecovery = value => {
        signal?.removeEventListener("abort", closeOnAbort);
        resolve(value);
      };
      rejectRecovery = error => {
        signal?.removeEventListener("abort", closeOnAbort);
        reject(error);
      };
      openDialog(elements.probeRecoveryDialog);
      recoveryDialogTimer = scope.timeout(
        () => closeRecoveryDialog(null, createChallengeExpiredError()),
        Math.max(1, deadline - Date.now())
      );
      queueMicrotask(() => elements.probeRecoveryPassword?.focus());
    });
  }

  function settleProbeConfirmation(value) {
    const resolve = resolveProbeConfirmation;
    resolveProbeConfirmation = undefined;
    closeDialog(elements.probeConfirmationDialog);
    resolve?.(value);
  }

  function showProbeConfirmation({
    accountLabel,
    modelLabel,
    concurrencyLabel
  } = {}) {
    assertActive();
    settleProbeConfirmation(false);
    if (elements.probeConfirmationAccount) {
      elements.probeConfirmationAccount.textContent = accountLabel || "";
    }
    if (elements.probeConfirmationModel) {
      elements.probeConfirmationModel.textContent = modelLabel || "";
    }
    if (elements.probeConfirmationConcurrency) {
      elements.probeConfirmationConcurrency.textContent = concurrencyLabel || "";
    }
    return new Promise(resolve => {
      resolveProbeConfirmation = resolve;
      openDialog(elements.probeConfirmationDialog);
    });
  }

  function handleEmailCodeInput(event) {
    const value = String(event.target.value || "").replace(/\D/g, "").slice(0, 6);
    event.target.value = value;
    event.target.removeAttribute("aria-invalid");
    if (elements.submitReloginEmailCode) {
      elements.submitReloginEmailCode.disabled = value.length !== 6;
    }
    if (elements.reloginEmailCodeError) elements.reloginEmailCodeError.textContent = "";
  }

  function handleEmailCodeSubmit(event) {
    event.preventDefault();
    const result = submitEmailCode(elements.reloginEmailCodeInput?.value);
    if (result.ok) return;
    elements.reloginEmailCodeInput?.setAttribute("aria-invalid", "true");
    if (elements.reloginEmailCodeError) {
      elements.reloginEmailCodeError.textContent = result.message;
    }
    elements.reloginEmailCodeInput?.focus({ preventScroll: true });
  }

  function handlePhoneInput(event) {
    if (phoneChallengePending || !resolvePhoneChallenge) return;
    if (!elements.reloginPhoneNumberField.hidden && !phoneChannel) return;
    event.target.removeAttribute("aria-invalid");
    elements.reloginPhoneError.textContent = "";
  }

  function handlePhoneSubmit(event) {
    event.preventDefault();
    if (!resolvePhoneChallenge || phoneChallengePending) return;
    const numberStep = !elements.reloginPhoneNumberField.hidden;
    if (numberStep && !phoneChannel) return;
    const input = numberStep ? elements.reloginPhoneNumberInput : elements.reloginPhoneCodeInput;
    const value = numberStep ? normalizePhoneNumber(input.value) : normalizePhoneVerificationCode(input.value);
    if (!value) {
      input.setAttribute("aria-invalid", "true");
      elements.reloginPhoneError.textContent = numberStep
        ? "请输入以 + 开头、含国家或地区代码的 7–15 位国际手机号"
        : "请输入 4–8 位数字验证码";
      input.focus();
      return;
    }
    submitPhoneChallenge(numberStep ? { phone_number: value, channel: phoneChannel } : { phone_code: value });
  }

  function submitEmailCode(value) {
    const code = normalizeVerificationCode(value);
    if (!resolveEmailCode) return { ok: false, message: "当前没有等待中的邮箱验证码" };
    if (!code) return { ok: false, message: "请输入 6 位邮箱验证码" };
    closeEmailCodeDialog(code);
    return { ok: true };
  }

  function submitPhoneFromRow(value) {
    if (!resolvePhoneChallenge || phoneChallengePending || !value) {
      return { ok: false, message: "当前没有等待中的手机号验证" };
    }
    const numberStep = !elements.reloginPhoneNumberField.hidden;
    if (numberStep) {
      const channel = String(value.channel || phoneChannel || "").toLowerCase();
      if (PHONE_CHANNELS.includes(channel)) phoneChannel = channel;
      if (!phoneChannel) return { ok: false, message: "当前没有可用的验证码发送方式" };
      const phone = normalizePhoneNumber(value.phone_number ?? value.phone ?? "");
      if (!phone) return { ok: false, message: "请输入以 + 开头、含国家或地区代码的 7–15 位国际手机号" };
      submitPhoneChallenge({ phone_number: phone, channel: phoneChannel });
      return { ok: true };
    }
    const code = normalizePhoneVerificationCode(value.phone_code ?? value.code ?? "");
    if (!code) return { ok: false, message: "请输入 4–8 位数字验证码" };
    submitPhoneChallenge({ phone_code: code });
    return { ok: true };
  }

  function handleRecoveryModeChange() {
    const emailMode = elements.probeRecoveryMode?.value === EMAIL_OTP_MODE;
    if (elements.probeRecoveryPasswordFields) {
      elements.probeRecoveryPasswordFields.hidden = emailMode;
    }
    if (elements.probeRecoveryInboxField) {
      // 两种登录方式都保留收件箱输入，后续邮箱验证才能自动收码。
      elements.probeRecoveryInboxField.hidden = false;
    }
    for (const element of [
      elements.probeRecoveryPassword,
      elements.probeRecoveryMfa,
      elements.probeRecoveryInbox
    ]) {
      if (element) element.value = "";
    }
    if (elements.probeRecoveryError) elements.probeRecoveryError.textContent = "";
  }

  function handleRecoverySubmit(event) {
    event.preventDefault();
    const state = recoveryDialogState;
    if (!state) return;
    const mode = elements.probeRecoveryMode?.value || PASSWORD_MFA_MODE;
    const emailMode = mode === EMAIL_OTP_MODE;
    const candidate = parseRecoveryCandidate({
      state: { ...state },
      mode,
      password: emailMode ? undefined : elements.probeRecoveryPassword?.value,
      mfa: emailMode ? undefined : elements.probeRecoveryMfa?.value,
      inboxUrl: elements.probeRecoveryInbox?.value
    });
    if (!candidate) {
      if (elements.probeRecoveryError) {
        elements.probeRecoveryError.textContent =
          "请补全当前账号所选方式的有效资料";
      }
      return;
    }
    closeRecoveryDialog(candidate);
  }

  function cancelPhoneDialog() {
    const uid = dialogOwnerUid;
    closePhoneDialog(null);
    if (uid) onChallengeCancel(uid);
  }

  function bind() {
    scope.listen(elements.cancelRelogin, "click", () => resolveReloginDialog(false));
    scope.listen(elements.confirmRelogin, "click", () => resolveReloginDialog(true));
    scope.listen(elements.reloginDialog, "cancel", event => {
      event.preventDefault();
      resolveReloginDialog(false);
    });

    scope.listen(elements.reloginEmailCodeInput, "input", handleEmailCodeInput);
    scope.listen(elements.submitReloginEmailCode.form, "submit", handleEmailCodeSubmit);
    scope.listen(elements.dismissReloginEmailCode, "click", dismissEmailCodeDialog);
    scope.listen(elements.cancelReloginEmailCode, "click", () =>
      closeEmailCodeDialog(null)
    );
    scope.listen(elements.reloginEmailCodeDialog, "cancel", event => {
      event.preventDefault();
      dismissEmailCodeDialog();
    });
    scope.listen(elements.reloginEmailCodeDialog, "keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissEmailCodeDialog();
    });

    for (const input of [elements.reloginPhoneNumberInput, elements.reloginPhoneCodeInput]) {
      scope.listen(input, "input", handlePhoneInput);
      scope.listen(input, "change", handlePhoneInput);
    }
    scope.listen(elements.reloginPhoneChannels, "click", event => {
      if (phoneChallengePending) return;
      const button = event.target.closest("[data-phone-channel]");
      if (!button || button.disabled || !PHONE_CHANNELS.includes(button.dataset.phoneChannel)) return;
      phoneChannel = button.dataset.phoneChannel;
      for (const item of elements.reloginPhoneChannels.querySelectorAll(
        "[data-phone-channel]"
      )) {
        item.setAttribute("aria-checked", String(item === button));
      }
      if (elements.reloginPhoneChannelLabel) {
        elements.reloginPhoneChannelLabel.textContent =
          phoneChannelLabel(phoneChannel);
      }
    });
    scope.listen(elements.submitReloginPhone.form, "submit", handlePhoneSubmit);
    scope.listen(elements.dismissReloginPhone, "click", dismissPhoneDialog);
    scope.listen(elements.cancelReloginPhone, "click", cancelPhoneDialog);
    scope.listen(elements.reloginPhoneDialog, "cancel", event => {
      event.preventDefault();
      dismissPhoneDialog();
    });
    scope.listen(elements.reloginPhoneDialog, "keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissPhoneDialog();
    });

    scope.listen(elements.cancelProbeConfirmation, "click", () =>
      settleProbeConfirmation(false)
    );
    scope.listen(elements.confirmProbe, "click", () =>
      settleProbeConfirmation(true)
    );
    scope.listen(elements.probeConfirmationDialog, "cancel", event => {
      event.preventDefault();
      settleProbeConfirmation(false);
    });

    scope.listen(elements.cancelProbeRecovery, "click", () =>
      closeRecoveryDialog(null)
    );
    scope.listen(elements.probeRecoveryDialog, "cancel", event => {
      event.preventDefault();
      closeRecoveryDialog(null);
    });
    scope.listen(elements.probeRecoveryMode, "change", handleRecoveryModeChange);
    scope.listen(elements.probeRecoveryForm, "submit", handleRecoverySubmit);
  }

  function cancelAll() {
    if (disposed) return;
    resolveReloginDialog(false);
    settleProbeConfirmation(false);
    closeEmailCodeDialog(null);
    closePhoneDialog(null);
    closeRecoveryDialog(null);
    clearDialogOwner();
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    resolveReloginDialog(false);
    settleProbeConfirmation(false);
    closeEmailCodeDialog(null);
    closePhoneDialog(null);
    closeRecoveryDialog(null);
    clearDialogOwner();
    clearEmailCodeClock();
    clearPhoneCodeClock();
    clearRecoveryDialogTimer();
  }

  scope.addCleanup(cleanup);
  bind();

  return Object.freeze({
    showReloginConfirmation,
    resolveReloginDialog,
    showEmailCodeDialog,
    submitEmailCode,
    closeEmailCodeDialog,
    dismissEmailCodeDialog,
    showPhoneDialog,
    submitPhoneFromRow,
    closePhoneDialog,
    dismissPhoneDialog,
    showProbeConfirmation,
    settleProbeConfirmation,
    showRecoveryDialog,
    closeRecoveryDialog,
    getRecoveryState: () =>
      recoveryDialogState ? { ...recoveryDialogState } : undefined,
    setDialogOwner,
    clearDialogOwner,
    cancelAll,
    dispose() {
      cleanup();
      scope.dispose();
    },
    get ownerUid() {
      return dialogOwnerUid;
    }
  });
}
