import {
  createChallengeExpiredError,
  createChallengeQueue,
  parseReloginConcurrency,
  resolveConcurrencyLimit,
  runEmailQueue
} from "../lib/concurrency.mjs";
import { consoleJson, getAccessSnapshot, subscribeAccess } from "../../api/console-client.mjs";
import { errorMessage } from "../lib/input-text.mjs";
import {
  formatLocalDate,
  parseSessionCredentials
} from "../domain/credentials.mjs";
import { generateTotpCode } from "../domain/totp.mjs";
import {
  EMAIL_OTP_MODE,
  PASSWORD_MFA_MODE,
  PHONE_CHANNELS,
  clearCandidateSecrets,
  isReloginFile,
  mergeLoginCandidates,
  missingLoginFields,
  normalizeVerificationCode,
  normalizePhoneNumber,
  normalizePhoneVerificationCode,
  parseReloginInput,
  removeLoginCandidate,
  serializeLoginCandidate
} from "../domain/relogin-input.mjs";
import { describeReloginFailure } from "../domain/relogin-errors.mjs";
import {
  DEFAULT_PROBE_MODEL,
  PROBE_MODELS,
  describeProbeFailure,
  probeWithRecovery
} from "../api/probe.mjs";
import {
  cancelReloginChallenge,
  resumeEmailCode,
  resumePhoneChallenge,
  startRelogin,
  switchReloginWorkspace
} from "../api/relogin.mjs";
import {
  NATIVE_OAUTH_FORMAT,
  NATIVE_WEB_FORMAT,
  RELOGIN_FORMATS,
  canExportReloginResult,
  exportReloginResult,
  exportReloginResults,
  reloginBundleFilename,
  reloginFormatLabel,
  reloginResultFilename
} from "../domain/relogin-export.mjs";
import { createReloginDialogs } from "./relogin-dialogs.mjs";
import { createReloginView } from "../views/relogin-view.mjs";
import { normalizeProxyPoolText } from "../../../../shared/proxy-pool.mjs";
import { normalizeAuthorizationMode } from "../../../../shared/authorization-mode.mjs";
import { normalizeAuthorizationProfile } from "../../../../shared/authorization-profile.mjs";
import { matchesPromotion } from "../../../../shared/promotion-contract.mjs";
import { personalIntegration, readPersonalSettings } from "../../personal-settings.mjs";
import { buildAuthorizationCopyText } from "../../lib/authorization-copy.mjs";
import {
  clampReloginConcurrency,
  readReloginConcurrencyPreference,
  writeReloginConcurrencyPreference
} from "../lib/execution-preferences.mjs";

const AUTO_LOGIN_MODE = "auto";
const AUTHORIZATION_MODES = Object.freeze({
  oauth: {
    label: "完整 OAuth",
    hint: "获取 AT / RT / ID Token，可继续使用原有 OAuth 导出和刷新流程。"
  },
  web: {
    label: "Web Session",
    hint: "完成 ChatGPT callback 后保存 /api/auth/session、Web AT、Cookie 和工作区；不获取 RT。"
  }
});

function authorizationResultLabel(result) {
  if (result?.authorizationProfile === "siwc") return "SIWC 回调";
  return AUTHORIZATION_MODES[result?.authorizationMode || "oauth"]?.label || "完整 OAuth";
}
const LOGIN_MODES = Object.freeze({
  auto: {
    label: "自动识别",
    placeholder:
      '同一账号记录可写 "email":"name@example.com"、"password":"PASSWORD"、"totp_secret":"BASE32"；或邮箱----密码----MFA；或邮箱----HTTPS 收件箱连接'
  },
  [PASSWORD_MFA_MODE]: {
    label: "密码 + MFA / 2FA",
    placeholder:
      '邮箱：name@example.com 密码：PASSWORD mfa：BASE32/otpauth/123456；支持 password 与 totp_secret'
  },
  [EMAIL_OTP_MODE]: {
    label: "邮箱验证码",
    placeholder:
      "邮箱：fixture-user@synthetic.example；或邮箱：fixture-user@synthetic.example 收件箱连接：https://HOST/任意路径"
  }
});

export function createReloginController({
  root,
  elements,
  lifecycle,
  accounts,
  operations,
  downloads,
  notify,
  renderIcons = () => {},
  navigate = () => {},
  proxyInput = null,
  onSummaryChange = () => {}
} = {}) {
  if (
    !root ||
    !elements ||
    !lifecycle ||
    !accounts ||
    !operations ||
    !downloads
  ) {
    throw new TypeError("重登 controller 参数不完整");
  }
  lifecycle = lifecycle.createScope ? lifecycle.createScope() : lifecycle;

  const view = createReloginView({ elements, root });
  const documentRef = root.ownerDocument || globalThis.document;
  const challengeQueue = createChallengeQueue();
  const pageState = {
    candidates: [],
    issues: [],
    jobs: new Map(),
    results: new Map(),
    mode: AUTO_LOGIN_MODE,
    authorizationMode: "oauth",
    authorizationProfile: "codex",
    concurrency: readReloginConcurrencyPreference(),
    probeConcurrency: 1,
    exportFormat: NATIVE_OAUTH_FORMAT,
    generation: 0,
    running: false,
    probing: false,
    promotionChecking: false,
    controllers: new Map(),
    selected: new Set(),
    workspaceSelections: new Map(),
    promotionFilters: { status: "", offer: "" },
    promotionPrevious: new Map(),
    inputCandidateUids: new Set(),
    inputIssues: [],
    challengeIds: new Map()
  };
  let mounted = false;
  let cancelInputParse;
  let concurrencyPreferenceWarningShown = false;
  const readIntegrations = () => {
    const identity = getAccessSnapshot()?.identity || {};
    const scope = `${identity.kind}:${identity.scope || identity.id || ""}`;
    const stored = readPersonalSettings(scope);
    return {
      mail: personalIntegration(stored, "mail", { allowDefault: identity.kind === "admin" }),
    };
  };

  const workspaceList = value => Array.isArray(value) ? value : [];

  function workspaceKindLabel(kind) {
    if (kind === "organization") return "组织空间";
    if (kind === "personal") return "个人空间";
    return "工作区";
  }

  function workspaceLabel(workspace) {
    if (!workspace) return "未知工作区";
    return workspace.name || `${workspaceKindLabel(workspace.kind)} · ${workspace.id}`;
  }

  function workspaceForId(workspaces, workspaceId) {
    return workspaces.find(item => item.id === String(workspaceId || "").trim());
  }

  function promotionForResult(result) {
    return result?.promotion || {
      status: !result || result.authorizationMode === "web" ? "not_checked" : "unsupported",
      offers: [],
      stale: false,
      reason: !result ? "请先完成 Web Session 授权" : result.authorizationMode === "web"
        ? "尚未检测当前 Web Session"
        : "OAuth 结果不支持优惠检测",
    };
  }

  function visibleCandidates() {
    const { status, offer } = pageState.promotionFilters;
    if (!status && !offer) return pageState.candidates;
    const filters = { promotionStatus: status, promotionOffer: offer };
    return pageState.candidates.filter((candidate) =>
      matchesPromotion(promotionForResult(pageState.results.get(candidate.uid)), filters)
    );
  }

  function selectedPromotionCandidates(candidates) {
    return candidates.filter((candidate) => {
      if (!pageState.selected.has(candidate.uid)) return false;
      const result = pageState.results.get(candidate.uid);
      return result?.authorizationMode === "web" && result?.jobId;
    });
  }

  // 单一选择集按用户勾选顺序保存；每个操作只处理当前可见且支持该能力的结果。
  function selectedCandidates(supports = canSelectResult) {
    const visible = new Map(visibleCandidates().map(candidate => [candidate.uid, candidate]));
    return [...pageState.selected]
      .map(uid => visible.get(uid))
      .filter(candidate => candidate && supports(pageState.results.get(candidate.uid)));
  }

  function collectPromotionOffers(candidates) {
    const offers = new Map();
    for (const candidate of candidates) {
      const result = pageState.results.get(candidate.uid);
      const promotion = promotionForResult(result);
      if (promotion.status !== "eligible" || promotion.stale || !Array.isArray(promotion.offers)) continue;
      for (const offer of promotion.offers) {
        const value = offer?.key;
        if (typeof value !== "string" || !value.trim() || value !== value.trim()
          || value.length > 512 || /[\u0000-\u001f]/.test(value) || offers.has(value)) continue;
        const label = [offer.label, offer.id, value].find(item => typeof item === "string" && item.trim());
        offers.set(value, { value, label: label.trim() });
      }
    }
    return [...offers.values()].sort((left, right) =>
      left.label.localeCompare(right.label, "zh-CN")
    );
  }

  const busy = () =>
    pageState.running || pageState.probing || pageState.promotionChecking || operations.isBusy();
  const mutationBlocked = action => !operations.assertMutationAllowed(action);
  const isCurrentGeneration = generation =>
    mounted && !lifecycle.disposed && generation === pageState.generation;
  const cancelScheduledInput = () => {
    cancelInputParse?.();
    cancelInputParse = undefined;
  };
  const dialogs = createReloginDialogs({
    elements,
    lifecycle,
    parseRecoveryCandidate: ({ state, mode, password, mfa, inboxUrl }) => {
      const emailMode = mode === EMAIL_OTP_MODE;
      const parsed = parseReloginInput(
        JSON.stringify({
          email: state.email,
          password: emailMode ? undefined : password,
          mfa: emailMode ? undefined : mfa,
          // 密码 + 2FA 之后同样可能进入邮箱 OTP，不能丢弃收件箱地址。
          inbox_url: inboxUrl || undefined,
          auth_mode: mode
        }),
        "测活修复",
        { authMode: mode }
      );
      const candidate = parsed.candidates[0];
      if (
        parsed.issues.length ||
        parsed.candidates.length !== 1 ||
        !candidate ||
        !missingLoginFields(candidate).ready ||
        candidate.email.toLowerCase() !== state.email.toLowerCase()
      ) {
        return undefined;
      }
      candidate.accountId = state.accountId;
      candidate.phoneBindingMode = "manual";
      candidate.raw = undefined;
      return candidate;
    },
    onChallengeCancel: uid => cancelAccount(uid),
    onChallengeDismiss: (uid, fields) => {
      for (const [field, value] of Object.entries(fields)) {
        updateChallengeInput(uid, field, value);
      }
      renderRows();
      const input = [...elements.reloginRows.querySelectorAll("input[data-relogin-challenge-field]")]
        .find(element => element.dataset.uid === uid);
      input?.focus();
    }
  });

  function effectiveCandidate(candidate, mode = pageState.mode) {
    if (!candidate || mode === AUTO_LOGIN_MODE) return candidate;
    const next = { ...candidate, authMode: mode };
    if (mode === EMAIL_OTP_MODE) {
      next.password = "";
      next.mfaSecret = "";
      next.mfaCode = "";
    } else {
      // 收件箱地址是密码路线触发追加邮箱验证时的备用自动取码配置，
      // 不能因为选择了密码/2FA 模式而丢弃；仅清除一次性邮箱验证码。
      next.emailCode = "";
    }
    return next;
  }

  function candidateReadiness(candidate, mode = pageState.mode) {
    return missingLoginFields(effectiveCandidate(candidate, mode));
  }

  function readyCandidates(mode = pageState.mode) {
    return pageState.candidates.filter(candidate =>
      candidateReadiness(candidate, mode).ready
    );
  }

  function jobFor(candidate) {
    return pageState.jobs.get(candidate.uid);
  }

  function modeIssue(issue) {
    return /冲突|歧义|混合|登录模式|认证模式/u.test(String(issue?.reason || ""));
  }

  function getModeModel() {
    const mode = LOGIN_MODES[pageState.mode] || LOGIN_MODES.auto;
    const readiness = pageState.candidates.map(candidate =>
      candidateReadiness(candidate)
    );
    const incomplete = readiness.filter(item => !item.ready).length;
    const modeIssues = pageState.issues.filter(modeIssue).length;
    const conflicts = pageState.mode === AUTO_LOGIN_MODE ? modeIssues : 0;
    if (!pageState.candidates.length) {
      return {
        mode: pageState.mode,
        modePlaceholder: mode.placeholder,
        modeHint: pageState.issues.length
          ? `自动识别发现 ${pageState.issues.length} 个问题：${pageState.issues[0].reason}`
          : "自动识别会逐条判断登录方式，并标出冲突或缺失字段。",
        modeHintTone: pageState.issues.length ? "warn" : "ok"
      };
    }
    if (pageState.mode === AUTO_LOGIN_MODE) {
      const counts = new Map();
      for (const item of readiness) {
        if (item.mode !== "conflict") {
          counts.set(item.modeLabel, (counts.get(item.modeLabel) || 0) + 1);
        }
      }
      const summary = [...counts.entries()]
        .map(([label, count]) => `${label} ${count}`)
        .join(" · ");
      const notes = [];
      if (conflicts) notes.push(`冲突 ${conflicts}`);
      if (incomplete) notes.push(`缺失 ${incomplete}`);
      const otherIssues = Math.max(0, pageState.issues.length - modeIssues);
      if (otherIssues) notes.push(`待修正 ${otherIssues}`);
      return {
        mode: pageState.mode,
        modePlaceholder: mode.placeholder,
        modeHint: `自动判定：${
          summary || "暂无可判定账号"
        }${notes.length ? `；${notes.join("，")}，请修正后执行` : "；全部判定明确"}`,
        modeHintTone: conflicts
          ? "danger"
          : incomplete || pageState.issues.length
            ? "warn"
            : "ok"
      };
    }
    const ready = readiness.filter(item => item.ready).length;
    return {
      mode: pageState.mode,
      modePlaceholder: mode.placeholder,
      modeHint: `已选择“${mode.label}”：${ready}/${pageState.candidates.length} 个账号就绪；只校验并提交此方式所需字段。`,
      modeHintTone: incomplete || pageState.issues.length ? "warn" : "ok"
    };
  }

  function renderRows({ editingCodeUid } = {}) {
    const candidates = visibleCandidates();
    const allCandidates = pageState.candidates;
    onSummaryChange(getSummary());
    const operationBusy = busy();
    proxyInput?.setDisabled(operationBusy);
    const selectableCandidates = candidates.filter(candidate =>
      canSelectResult(pageState.results.get(candidate.uid))
    );
    const selectableUids = new Set(selectableCandidates.map(candidate => candidate.uid));
    pageState.selected = new Set(
      [...pageState.selected].filter(uid => selectableUids.has(uid))
    );
    const selectedCount = pageState.selected.size;
    const selectedResults = [...pageState.selected].map(uid => pageState.results.get(uid));
    const selectedProbeCount = selectedResults.filter(canProbeResult).length;
    const copySessionCount = selectedResults.filter(canCopySessionResult).length;
    const copyAccessTokenCount = selectedResults.filter(canCopyAccessTokenResult).length;
    const promotionSelected = selectedPromotionCandidates(candidates);
    const queued = [...pageState.jobs.values()].find(item =>
      ["server_queued", "probe_queued"].includes(item?.status)
    );
    const waiting = [...pageState.jobs.values()].filter(
      item => item?.status === "rate_wait"
    );
    const failures = [...pageState.jobs.values()].filter(
      item => item?.status === "error"
    ).length;
    const probeFailures = [...pageState.results.values()].filter(
      item => item?.probe?.status === "failed"
    ).length;
    const active = [...pageState.jobs.values()].filter(item =>
      [
        "running",
        "mail_polling",
        "mail_baseline",
        "probing",
        "reauthorizing",
        "waiting_code",
        "waiting_phone",
        "waiting_dialog",
        "workspace_switching"
      ].includes(item?.status)
    ).length;
    const probeQueued = [...pageState.jobs.values()].filter(
      item => item?.status === "probe_batch_queued"
    ).length;
    const workspaceActive = [...pageState.jobs.values()].some(
      item => item?.status === "workspace_switching"
    );

    const heading = pageState.promotionChecking ? "优惠检测进行中" :
      pageState.running || pageState.probing
        ? active
          ? `${pageState.probing ? "测活" : workspaceActive ? "空间切换" : "重登"}进行中 ${active} 个`
          : waiting.length
            ? `等待提交名额 · ${Math.max(...waiting.map(item => item.seconds || 1))} 秒`
            : queued
              ? `排队第 ${queued.position} 位`
              : pageState.probing
                ? "测活进行中"
                : "重登进行中"
        : candidates.length
          ? `${readyCandidates().length}/${candidates.length} 个资料完整`
          : "等待账号";
    const resultSummary = `${candidates.length} 个任务${
      pageState.results.size ? ` · 成功 ${pageState.results.size}` : ""
    }${failures ? ` · 失败 ${failures}` : ""}${
      probeFailures ? ` · 测活未通过 ${probeFailures}` : ""
    }${waiting.length ? ` · 等待提交 ${waiting.length} 个` : ""}`;

    const rows = candidates
      .map(candidate => {
        const readiness = candidateReadiness(candidate);
        const job = jobFor(candidate) || {
          status: readiness.ready ? "queued" : "missing"
        };
        const result = pageState.results.get(candidate.uid);
        const failure =
          ["error", "workspace_error"].includes(job.status)
            ? job.failure || describeReloginFailure(job)
            : undefined;
        const statusLabel =
          (job.status === "running" || job.status === "mail_polling" || job.status === "mail_baseline" || job.status === "mail_manual"
            || typeof job.stage === "string" && job.stage.startsWith("email_otp"))
            ? ({
              email_otp_poll: "邮箱验证码获取中",
              email_otp_baseline: "正在检查收件箱",
              email_otp_manual: "等待邮箱验证码",
              email_otp: "邮箱验证码处理中",
              password: "等待密码",
              mfa_otp: "等待 2FA 验证码",
              phone: "等待手机号验证",
              phone_otp: "等待手机验证码",
              timeout: "登录超时"
            }[job.stage] || "重登中")
            : job.status === "workspace_switching"
              ? "切换空间中"
            : job.status === "probing"
              ? "测活中"
              : job.status === "reauthorizing"
                ? "认证失效 · 自动重登"
                : job.status === "probe_queued"
                  ? `测活排队第 ${job.position} 位`
                  : job.status === "probe_batch_queued"
                    ? "等待本页测活名额"
                    : job.status === "server_queued"
                      ? `排队第 ${job.position} 位`
                      : job.status === "rate_wait"
                        ? `本站限频等待 ${job.seconds || 1} 秒`
                        : job.status === "cancelled"
                          ? "已取消"
                            : job.status === "workspace_cancelled"
                              ? "切换已取消 · 原空间仍有效"
                          : job.status === "waiting_code"
                            ? "等待验证码"
                            : job.status === "waiting_dialog"
                              ? "等待验证窗口"
                              : job.status === "batch_queued"
                                ? "等待本批名额"
                                : job.status === "waiting_phone"
                                  ? "等待手机号验证"
                                  : job.status === "success"
                                    ? result?.probe?.status === "active"
                                      ? "测活可用"
                                      : result?.probe?.status === "failed"
                                        ? "已生成 · 测活未通过"
                                    : job.status === "success" && result?.authorizationProfile === "siwc"
                                      ? "SIWC 回调已捕获"
                                      : "已生成"
                                    : job.status === "error"
                                      ? failure?.label || "重登失败"
                                      : job.status === "workspace_error"
                                        ? "切换失败 · 原空间仍有效"
                                      : readiness.ready
                                        ? "待处理"
                                        : `缺少 ${readiness.missing.join("、")}`;
        const tone =
          job.status === "success"
            ? result?.probe?.status === "failed"
              ? "warn"
              : "ok"
            : ["workspace_switching"].includes(job.status)
              ? "warn"
              : ["workspace_error"].includes(job.status)
                ? "danger"
            : job.status === "error"
              ? "danger"
              : ["probe_queued", "running", "mail_polling", "mail_baseline", "mail_manual", "probing", "reauthorizing", "waiting_code", "waiting_phone"].includes(job.status) || readiness.ready
                ? "warn"
                : "muted";
        const workspaces = workspaceList(result?.workspaces);
        const activeWorkspaceId = String(result?.workspaceId || "").trim();
        const activeWorkspace = workspaceForId(workspaces, activeWorkspaceId);
        const selectedWorkspaceId =
          pageState.workspaceSelections.get(candidate.uid) ||
          activeWorkspace?.id ||
          "";
        return {
          uid: candidate.uid,
          email: candidate.email,
          accountId: candidate.accountId || "",
          sourceName: candidate.sourceName,
          sourcePath: candidate.sourcePath,
          modeLabel: readiness.modeLabel,
          readinessMode: readiness.mode,
          ready: readiness.ready,
          missing: readiness.missing,
          result: result?.credential || result?.webSession || result?.authorizationProfile === "siwc"
            ? true
            : undefined,
          authorizationMode: result?.authorizationMode || pageState.authorizationMode,
          authorizationProfile: result?.authorizationProfile || pageState.authorizationProfile || "codex",
          authorizationLabel: authorizationResultLabel(result),
          siwcStatus: result?.siwcStatus || null,
          workspaces,
          workspaceId: activeWorkspaceId,
          selectedWorkspaceId,
          workspaceSwitchBusy: job.status === "workspace_switching",
          workspaceLabel: workspaceLabel(activeWorkspace),
          selectable: canSelectResult(result),
          selected: pageState.selected.has(candidate.uid),
          mfaCode: candidate.mfaCode || "",
          emailCode: candidate.emailCode || "",
          mfaSecret: candidate.mfaSecret || "",
          inboxUrl: candidate.inboxUrl || "",
          challengeType: job.challengeType || "",
          challengeMessage: job.message || "",
          challenge: job.challenge || null,
          challengeInput: job.challengeInput || {},
          stage: job.stage || "",
          mailStatus: job.mailStatus || "",
          mailPollAttempts: job.mailPollAttempts || 0,
          mailApiError: job.mailApiError || "",
          isEmailMode: readiness.mode === EMAIL_OTP_MODE,
          operationBusy,
          canCancel: pageState.controllers.has(candidate.uid),
          cancelLabel: pageState.promotionPrevious.has(candidate.uid)
            ? pageState.promotionPrevious.size > 1 ? "取消本批优惠检测" : "取消优惠检测"
            : "取消当前任务",
          canExport: Boolean(result && canExportReloginResult(result, pageState.exportFormat)),
          canCopySession: canCopySessionResult(result),
          canCopyAccessToken: hasAccessToken(result?.credential),
          canCheckPromotion: Boolean(result?.authorizationMode === "web" && result?.jobId),
          promotion: result ? promotionForResult(result) : null,
          promotionChecking: result?.promotion?.status === "checking",
          formatLabel: reloginFormatLabel(pageState.exportFormat),
          failure,
          message: job.message,
          probe: result?.probe
            ? {
                ...result.probe,
                checkedAtLabel: result.probe.checkedAt
                  ? formatLocalDate(result.probe.checkedAt)
                  : ""
              }
            : undefined,
          statusLabel,
          tone
        };
      })
      ;

    const readyCount = readyCandidates().length;
    const exportModel = getExportModel(operationBusy);
    view.render({
      headingStatus: heading,
      inputStatus: pageState.candidates.length
        ? `已识别 ${pageState.candidates.length} 个账号 · ${
            LOGIN_MODES[pageState.mode]?.label || "自动识别"
          }就绪 ${readyCount}${
            pageState.issues.length ? ` · ${pageState.issues.length} 个问题` : ""
          }`
        : pageState.issues[0]?.reason || "等待输入",
      resultSummary,
      probeSummary: pageState.probing
        ? `本批测活进行中 ${active} 个 · 本页等待 ${probeQueued} 个；可逐个取消。`
        : `已选择 ${selectedCount}/${selectableCandidates.length} 个账号 · 可测活 ${selectedProbeCount} 个；复制 Session 仅处理 Web，测活仅处理 OAuth。`,
      rows,
      mode: pageState.mode,
      authorizationMode: pageState.authorizationMode,
      authorizationProfile: pageState.authorizationProfile || "codex",
      authorizationModes: AUTHORIZATION_MODES,
      ...getModeModel(),
      ...exportModel,
      candidateCount: candidates.length,
      running: pageState.running || pageState.probing || pageState.promotionChecking,
      promotionChecking: pageState.promotionChecking,
      probing: pageState.probing,
      probeDisabled: operationBusy || !selectedProbeCount,
      startDisabled: operationBusy || !readyCount,
      controlsDisabled: operationBusy,
      concurrency: pageState.concurrency,
      probeConcurrency: pageState.probeConcurrency,
      concurrencyLimit: resolveConcurrencyLimit(getAccessSnapshot(), "relogin"),
      probeConcurrencyLimit: resolveConcurrencyLimit(getAccessSnapshot(), "probe"),
      selectAllDisabled: operationBusy || !selectableCandidates.length,
      selectAllChecked: Boolean(selectableCandidates.length && selectedCount === selectableCandidates.length),
      selectAllIndeterminate: selectedCount > 0 && selectedCount < selectableCandidates.length,
      copySessionCount,
      copyAccessTokenCount,
      copySessionDisabled: operationBusy || !copySessionCount,
      copyAccessTokenDisabled: operationBusy || !copyAccessTokenCount,
      selectedCount,
      selectedProbeCount,
      promotionStatus: pageState.promotionFilters.status,
      promotionOffer: pageState.promotionFilters.offer,
      promotionFiltered: Object.values(pageState.promotionFilters).some(Boolean),
      promotionOffers: collectPromotionOffers(allCandidates),
      promotionSelectedCount: promotionSelected.length,
      promotionCheckDisabled: operationBusy || !promotionSelected.length,
      startLabel: pageState.probing
        ? "测活中"
        : pageState.running
          ? queued ? "排队中" : "重登中"
          : "开始重登"
    }, { editingCodeUid });
    if (documentRef.hidden || !elements.reloginRows) return;
    renderIcons();
  }

  function getSummary() {
    return {
      issueCount: pageState.issues.length
    };
  }

  function getExportModel(disabled) {
    const results = [...pageState.results.values()];
    const available = RELOGIN_FORMATS.filter(
      format =>
        results.length > 0 &&
        results.every(result => canExportReloginResult(result, format.value))
    );
    if (!available.some(format => format.value === pageState.exportFormat)) {
      pageState.exportFormat = available[0]?.value || NATIVE_OAUTH_FORMAT;
    }
    return {
      exportFormat: pageState.exportFormat,
      disabledFormats: RELOGIN_FORMATS
        .filter(format => results.length > 0 && !available.some(item => item.value === format.value))
        .map(format => format.value),
      exportDisabled: disabled || !results.length,
      downloadDisabled: disabled || !results.length || !canExportSelected(),
      downloadLabel:
        pageState.exportFormat === NATIVE_OAUTH_FORMAT
          ? `${results.length > 1 ? "合并下载" : "下载"}新 JSON`
          : `${results.length > 1 ? "合并下载" : "下载"} ${reloginFormatLabel(pageState.exportFormat)}`
    };
  }

  function renderInput() {
    view.setInputValue(
      pageState.candidates
      .map(serializeLoginCandidate)
      .join("\n")
    );
    pageState.inputCandidateUids = new Set(
      pageState.candidates.map(candidate => candidate.uid)
    );
    pageState.inputIssues = [...pageState.issues];
  }

  function setCandidates(candidates, issues = [], { append = false } = {}) {
    const previousCandidates = append ? pageState.candidates : [];
    const previousJobs = append ? pageState.jobs : new Map();
    const previousResults = append ? pageState.results : new Map();
    const merged = mergeLoginCandidates(previousCandidates, candidates);
    const uids = new Set(merged.map(candidate => candidate.uid));
    pageState.candidates = merged;
    pageState.issues = append ? [...pageState.issues, ...issues] : issues;
    pageState.jobs = new Map(
      merged.map(candidate => [
        candidate.uid,
        previousJobs.get(candidate.uid) || { status: "queued" }
      ])
    );
    pageState.results = new Map(
      [...previousResults.entries()].filter(([uid]) => uids.has(uid))
    );
    pageState.workspaceSelections = new Map(
      [...pageState.workspaceSelections.entries()].filter(([uid]) => uids.has(uid))
    );
    pageState.selected = new Set(
      [...pageState.selected].filter(uid => uids.has(uid))
    );
    if (!append) {
      pageState.inputCandidateUids = new Set();
      pageState.inputIssues = [];
      pageState.exportFormat = NATIVE_OAUTH_FORMAT;
      pageState.selected.clear();
    }
    renderRows();
    if (issues.length && !merged.length) notify(issues[0].reason, "danger");
  }

  function parseText() {
    if (mutationBlocked("修改重登资料")) return;
    const parsed = parseReloginInput(
      elements.reloginInput?.value || "",
      "pasted-relogin",
      pageState.mode === AUTO_LOGIN_MODE ? {} : { authMode: pageState.mode }
    );
    const inputUids = pageState.inputCandidateUids;
    const retainedCandidates = pageState.candidates.filter(candidate => !inputUids.has(candidate.uid));
    const retainedIssues = pageState.issues.filter(issue => !pageState.inputIssues.includes(issue));
    const merged = mergeLoginCandidates(retainedCandidates, parsed.candidates);
    const mergedUids = new Set(merged.map(candidate => candidate.uid));
    pageState.candidates = merged;
    pageState.issues = [...retainedIssues, ...parsed.issues];
    pageState.inputCandidateUids = new Set(parsed.candidates.map(candidate => candidate.uid));
    pageState.inputIssues = [...parsed.issues];
    pageState.jobs = new Map(
      merged.map(candidate => [
        candidate.uid,
        pageState.jobs.get(candidate.uid) || { status: "queued" }
      ])
    );
    pageState.results = new Map(
      [...pageState.results.entries()].filter(([uid]) => !pageState.inputCandidateUids.has(uid) && mergedUids.has(uid))
    );
    pageState.workspaceSelections = new Map(
      [...pageState.workspaceSelections.entries()].filter(([uid]) => mergedUids.has(uid))
    );
    pageState.selected = new Set(
      [...pageState.selected].filter(uid => mergedUids.has(uid))
    );
    pageState.exportFormat = NATIVE_OAUTH_FORMAT;
    renderRows();
  }

  function scheduleParse() {
    cancelScheduledInput();
    cancelInputParse = lifecycle.timeout(() => {
      cancelInputParse = undefined;
      parseText();
    }, 220);
  }

  function flushScheduledInput() {
    if (!cancelInputParse) return;
    cancelScheduledInput();
    parseText();
  }

  async function importFiles(files) {
    if (mutationBlocked("导入重登资料")) return;
    flushScheduledInput();
    const validFiles = [...(files || [])].filter(isReloginFile);
    if (!validFiles.length) {
      notify("没有找到支持的重登文件", "danger");
      return;
    }
    const generation = ++pageState.generation;
    const candidates = [];
    const issues = [];
    for (const file of validFiles) {
      try {
        const text = await file.text();
        if (!isCurrentGeneration(generation)) return;
        const parsed = parseReloginInput(
          text,
          file.name,
          pageState.mode === AUTO_LOGIN_MODE ? {} : { authMode: pageState.mode }
        );
        candidates.push(...parsed.candidates);
        issues.push(...parsed.issues);
      } catch (error) {
        if (!isCurrentGeneration(generation)) return;
        issues.push({
          sourceName: file.name,
          path: "$",
          reason: errorMessage(error, "文件读取失败")
        });
      }
    }
    if (!isCurrentGeneration(generation)) return;
    const before = pageState.candidates.length;
    setCandidates(candidates, issues, { append: true });
    if (!isCurrentGeneration(generation)) return;
    renderInput();
    notify(
      `已读取 ${validFiles.length} 个文件，新增 ${Math.max(
        0,
        pageState.candidates.length - before
      )} 个账号，当前共 ${pageState.candidates.length} 个任务`
    );
  }

  function removeCandidate(uid) {
    if (busy()) return;
    flushScheduledInput();
    if (!pageState.candidates.some(candidate => candidate.uid === uid)) return;
    pageState.generation += 1;
    pageState.candidates = removeLoginCandidate(pageState.candidates, uid);
    pageState.jobs.delete(uid);
    pageState.results.delete(uid);
    pageState.selected.delete(uid);
    pageState.workspaceSelections.delete(uid);
    if (!pageState.candidates.length) pageState.issues = [];
    renderInput();
    renderRows();
    notify("已删除该重登账号");
  }

  function selectMode(mode) {
    if (!LOGIN_MODES[mode] || busy() || mode === pageState.mode) return;
    const inputChanged = Boolean(cancelInputParse);
    cancelScheduledInput();
    pageState.generation += 1;
    const hadResults = pageState.results.size;
    pageState.mode = mode;
    pageState.jobs = new Map(
      pageState.candidates.map(candidate => [candidate.uid, { status: "queued" }])
    );
    pageState.results.clear();
    pageState.promotionFilters = { status: "", offer: "" };
    pageState.exportFormat = NATIVE_OAUTH_FORMAT;
    pageState.selected.clear();
    if (inputChanged || elements.reloginInput?.value.trim()) {
      parseText();
      notify(`已切换为${LOGIN_MODES[mode].label}并重新识别输入`);
    } else {
      renderRows();
      notify(`已切换为${LOGIN_MODES[mode].label}${hadResults ? "，旧重登结果已清空" : ""}`);
    }
  }

  function selectAuthorizationMode(mode) {
    const next = normalizeAuthorizationMode(mode);
    if (next === pageState.authorizationMode || busy()) return;
    flushScheduledInput();
    pageState.generation += 1;
    const hadResults = pageState.results.size;
    pageState.authorizationMode = next;
    pageState.results.clear();
    pageState.promotionFilters = { status: "", offer: "" };
    pageState.selected.clear();
    pageState.jobs = new Map(
      pageState.candidates.map(candidate => [candidate.uid, { status: "queued" }])
    );
    pageState.exportFormat = next === "web" ? NATIVE_WEB_FORMAT : NATIVE_OAUTH_FORMAT;
    renderRows();
    notify(`已切换为${AUTHORIZATION_MODES[next].label}${hadResults ? "，旧重登结果已清空" : ""}`);
  }

  function generateCandidateCode(candidate) {
    if (!candidate?.mfaSecret) return "";
    try {
      return generateTotpCode({
        secret: candidate.mfaSecret,
        label: candidate.email || "2FA",
        algorithm: "SHA1",
        digits: 6,
        period: 30
      });
    } catch {
      return "";
    }
  }

  function updateCandidateCode(uid, field, value) {
    const candidate = pageState.candidates.find(item => item.uid === uid);
    if (!candidate || !["mfaCode", "emailCode"].includes(field)) return;
    // 输入阶段保留未输完的数字；就绪判断与请求序列化负责校验完整的 6 位码。
    const code = String(value || "");
    if ((candidate[field] || "") === code) return;
    candidate[field] = code;
    pageState.jobs.set(uid, { status: "queued" });
    pageState.results.delete(uid);
    pageState.selected.delete(uid);
    renderRows({ editingCodeUid: uid });
  }

  function updateChallengeInput(uid, field, value, rerender = false) {
    const job = pageState.jobs.get(uid);
    if (!job?.challenge) return;
    const challengeInput = { ...(job.challengeInput || {}) };
    if (field === "emailCode" || field === "phoneCode") {
      challengeInput[field] = String(value || "").replace(/\D/g, "").slice(0, field === "emailCode" ? 6 : 8);
    } else if (field === "phoneNumber") {
      challengeInput[field] = String(value || "").slice(0, 32);
    } else if (field === "phoneChannel") {
      challengeInput[field] = String(value || "").toLowerCase();
    } else {
      return;
    }
    pageState.jobs.set(uid, { ...job, challengeInput });
    if (rerender) renderRows();
  }

  function submitInlineChallenge(candidate) {
    const job = pageState.jobs.get(candidate.uid);
    const challenge = job?.challenge;
    const input = job?.challengeInput || {};
    if (!challenge) return;
    if (challenge.type === "email_otp") {
      const accepted = dialogs.submitEmailCode(input.emailCode);
      if (!accepted.ok) {
        pageState.jobs.set(candidate.uid, { ...job, message: accepted.message });
        renderRows();
      }
      return;
    }
    const value = challenge.type === "phone_number"
      ? {
          phone_number: normalizePhoneNumber(input.phoneNumber),
          channel: PHONE_CHANNELS.includes(input.phoneChannel) ? input.phoneChannel : "sms"
        }
      : { phone_code: normalizePhoneVerificationCode(input.phoneCode) };
    const accepted = dialogs.submitPhoneFromRow(value);
    if (!accepted.ok) {
      pageState.jobs.set(candidate.uid, {
        ...job,
        message: accepted.message
      });
      renderRows();
    }
  }

  function updateAccountFromCredential(candidate, credential, metadata = {}) {
    const workspaceId = String(
      metadata.workspaceId || credential?.workspace_id || ""
    ).trim();
    const workspaces = workspaceList(metadata.workspaces);
    const parsedCredential = workspaceId
      ? { ...credential, workspace_id: workspaceId }
      : credential;
    const parsed = parseSessionCredentials(
      JSON.stringify(parsedCredential),
      `relogin/${candidate.email}`
    );
    const record =
      parsed.records.find(
        item => item.email?.toLowerCase() === candidate.email.toLowerCase()
      ) || parsed.records[0];
    if (!record) return undefined;
    if (workspaceId) record.workspaceId = workspaceId;
    if (workspaces.length > 1) record.workspaces = workspaces;
    const existing = accounts.records().find(
      item =>
        item.email?.toLowerCase() === candidate.email.toLowerCase() ||
        (candidate.accountId && item.accountId === candidate.accountId)
    );
    if (existing) {
      record.uid = existing.uid;
      record.sourceName = existing.sourceName;
      record.sourcePath = existing.sourcePath;
      accounts.updateRecord(existing.uid, record);
    } else {
      accounts.merge([record], parsed.issues);
    }
    return record;
  }

  function updateAccountFromWebSession(candidate, result, metadata = {}) {
    // Web Session 不进入 OAuth 凭据转换器，避免为了满足旧账号模型生成
    // synthetic ID Token；完整原始对象由 result.webSession 单独保留和导出。
    return {
      uid: `web:${candidate.email}:${metadata.workspaceId || result?.workspace_id || ""}`,
      sourceName: `relogin/${candidate.email}`,
      sourcePath: "$.web_session",
      provider: "openai",
      accountType: "web-session",
      email: candidate.email,
      accountId: metadata.workspaceId || result?.workspace_id || "",
      accessToken: result?.credential?.access_token || "",
      raw: result?.web_session
    };
  }

  function hasAccessToken(value) {
    return Boolean(
      [value?.access_token, value?.accessToken]
        .some(token => typeof token === "string" && token.trim())
    );
  }

  function accessTokenValue(value) {
    return [value?.access_token, value?.accessToken]
      .find(token => typeof token === "string" && token.trim())?.trim() || "";
  }

  function webSessionForResult(result) {
    return result?.webSession || result?.web_session;
  }

  function canCopySessionResult(result) {
    const bundle = webSessionForResult(result);
    const session = bundle?.session;
    return Boolean(
      result?.authorizationMode === "web" &&
      bundle &&
      typeof bundle === "object" &&
      !Array.isArray(bundle) &&
      bundle.type === "chatgpt-web-session" &&
      session &&
      typeof session === "object" &&
      !Array.isArray(session) &&
      Object.keys(session).length &&
      hasAccessToken(result?.credential) &&
      hasAccessToken(session) &&
      hasAccessToken(bundle.credentials) &&
      accessTokenValue(bundle.credentials) === accessTokenValue(session) &&
      accessTokenValue(session) === accessTokenValue(result.credential)
    );
  }

  function canCopyAccessTokenResult(result) {
    return result?.authorizationMode === "web"
      ? canCopySessionResult(result)
      : hasAccessToken(result?.credential);
  }

  function canProbeResult(result) {
    return result?.authorizationMode !== "web" && hasAccessToken(result?.credential);
  }

  function canSelectResult(result) {
    return canProbeResult(result) || canCopySessionResult(result)
      || (result?.authorizationMode === "web" && Boolean(result?.jobId));
  }

  function authorizationCopyEntry(candidate, result) {
    if (!candidate || !result) return undefined;
    const email = result.candidate?.email || candidate.email;
    if (result.authorizationMode === "web") {
      return {
        email,
        data: webSessionForResult(result)
      };
    }
    return {
      email,
      data: result.credential
    };
  }

  async function copyAuthorization(kind) {
    if (busy()) return;
    const generation = pageState.generation;
    const candidates = selectedCandidates();
    const supported = selectedCandidates(kind === "session"
      ? canCopySessionResult : canCopyAccessTokenResult);
    try {
      if (!supported.length) {
        notify(candidates.length
          ? `所选账号没有可复制的${kind === "session" ? "Session" : "AT"}`
          : "请先勾选已生成的账号", "danger");
        return;
      }
      const entries = supported.map(candidate =>
        authorizationCopyEntry(candidate, pageState.results.get(candidate.uid))
      );
      const value = buildAuthorizationCopyText(entries, kind);
      await downloads.copyText(value);
      if (!isCurrentGeneration(generation)) return;
      const skipped = candidates.length - supported.length;
      notify(
        `已复制 ${supported.length} 个账号的${kind === "session" ? "Session" : "AT"}${
          skipped ? `，跳过 ${skipped} 个不适用账号` : ""}`
      );
    } catch (error) {
      if (!isCurrentGeneration(generation)) return;
      notify(errorMessage(error, "复制失败"), "danger");
    }
  }

  function canExportSelected() {
    const results = [...pageState.results.values()];
    return results.length > 0 && results.every(result => canExportReloginResult(result, pageState.exportFormat));
  }

  function downloadResult(result) {
    if (!result?.credential || !canExportReloginResult(result, pageState.exportFormat)) return;
    try {
      downloads.downloadJson(exportReloginResult(result, pageState.exportFormat), reloginResultFilename(result, pageState.exportFormat));
    } catch (error) {
      notify(errorMessage(error, "重登结果导出失败"), "danger");
    }
  }

  function downloadResults() {
    const results = [...pageState.results.values()];
    if (!canExportSelected()) return;
    try {
      const authorizationMode = results[0]?.authorizationMode || pageState.authorizationMode;
      downloads.downloadJson(exportReloginResults(results, pageState.exportFormat), reloginBundleFilename(pageState.exportFormat, authorizationMode));
    } catch (error) {
      notify(errorMessage(error, "重登结果导出失败"), "danger");
    }
  }

  async function showRecoveryDialog(candidate, controller, generation) {
    const deadline = Date.now() + 180000;
    const assertCurrent = () => {
      if (
        generation !== pageState.generation ||
        controller.signal.aborted ||
        !mounted
      ) {
        throw new DOMException("Aborted", "AbortError");
      }
    };
    assertCurrent();
    pageState.jobs.set(candidate.uid, {
      status: "waiting_dialog",
      message: "认证失效，等待本次重登资料窗口"
    });
    renderRows();
    const release = await challengeQueue.acquire({
      signal: controller.signal,
      deadline
    });
    try {
      assertCurrent();
      if (Date.now() >= deadline) throw createChallengeExpiredError();
      pageState.jobs.set(candidate.uid, {
        status: "reauthorizing",
        message: "认证失效，等待补充本次重登资料"
      });
      renderRows();
      return await dialogs.showRecoveryDialog({
        candidate,
        signal: controller.signal,
        deadline,
        onStatusChange: status => {
          if (status !== "reauthorizing" || !isCurrentGeneration(generation)) return;
          pageState.jobs.set(candidate.uid, {
            status: "reauthorizing",
            message: "认证失效，等待补充本次重登资料"
          });
          renderRows();
        }
      });
    } finally {
      release();
      dialogs.clearDialogOwner(candidate.uid);
    }
  }

  async function runChallenge(candidate, initial, controller, generation,
    authorizationMode = initial?.authorization_mode || pageState.authorizationMode,
    authorizationProfile = initial?.oauth_profile || initial?.authorization_profile || pageState.authorizationProfile) {
    authorizationMode = normalizeAuthorizationMode(authorizationMode);
    authorizationProfile = normalizeAuthorizationProfile(authorizationProfile);
    let response = initial;
    let completed = false;
    const challengeId = initial?.challenge?.id;
    const deadlineFor = challenge => Date.now()
      + Math.max(1, Math.min(600, Number(challenge?.expires_in) || 180)) * 1000;
    let deadline = deadlineFor(initial?.challenge);
    const assertCurrent = () => {
      if (generation !== pageState.generation || controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
    };
    const closeDialogs = () => {
      if (dialogs.ownerUid === candidate.uid) {
        dialogs.closeEmailCodeDialog(null);
        dialogs.closePhoneDialog(null);
      }
    };
    try {
      assertCurrent();
      if (!challengeId) throw Object.assign(new Error("验证响应缺少任务标识"), { code: "invalid_response" });
      pageState.challengeIds.set(candidate.uid, challengeId);
      pageState.jobs.set(candidate.uid, { status: "waiting_dialog", message: "登录需人工验证；等待验证窗口" });
      renderRows();
      const release = await challengeQueue.acquire({ signal: controller.signal, deadline });
      try {
        assertCurrent();
        dialogs.setDialogOwner(candidate.uid);
        controller.signal.addEventListener("abort", closeDialogs, { once: true });
        while (response?.status === "challenge_required") {
          assertCurrent();
          if (response.challenge?.id !== challengeId) throw Object.assign(new Error("验证任务标识发生变化"), { code: "invalid_response" });
          const seconds = Math.ceil((deadline - Date.now()) / 1000);
          if (seconds <= 0) throw createChallengeExpiredError();
          const type = String(response.challenge?.type || "").toLowerCase();
          if (!["email_otp", "phone_number", "phone_otp"].includes(type)) throw Object.assign(new Error("验证响应类型不受支持"), { code: "invalid_response" });
          if (type === "email_otp") {
            const previousInput = pageState.jobs.get(candidate.uid)?.challengeInput || {};
            pageState.jobs.set(candidate.uid, {
              status: "waiting_code",
              message: response.challenge?.message || "验证码已发送，等待输入",
              challenge: { ...response.challenge, type },
              challengeInput: { ...previousInput, emailCode: "" }
            });
            renderRows();
            const code = await dialogs.showEmailCodeDialog(candidate, {
              ...response.challenge,
              expires_in: Math.min(seconds, Number(response.challenge.expires_in) || seconds)
            });
            if (!code) throw new DOMException("Aborted", "AbortError");
            assertCurrent();
            pageState.jobs.set(candidate.uid, { status: "running", message: "正在验证邮箱验证码" });
            renderRows();
            response = await resumeEmailCode(challengeId, code, {
              signal: controller.signal,
              authorizationMode,
              authorizationProfile
            });
          } else {
            const previousInput = pageState.jobs.get(candidate.uid)?.challengeInput || {};
            pageState.jobs.set(candidate.uid, {
              status: "waiting_phone",
              message: type === "phone_number" ? "等待手机号验证" : "等待手机验证码",
              challenge: { ...response.challenge, type },
              challengeInput: {
                ...previousInput,
                phoneNumber: previousInput.phoneNumber || "",
                phoneCode: "",
                phoneChannel: String(response.challenge?.channel || previousInput.phoneChannel || "sms").toLowerCase()
              }
            });
            renderRows();
            const phone = await dialogs.showPhoneDialog(candidate, {
              ...response.challenge,
              expires_in: Math.min(seconds, Number(response.challenge.expires_in) || seconds)
            });
            if (!phone) throw new DOMException("Aborted", "AbortError");
            pageState.jobs.set(candidate.uid, { status: "running", message: "正在验证手机号" });
            renderRows();
            try {
              assertCurrent();
              response = await resumePhoneChallenge(challengeId, type, phone, {
                signal: controller.signal,
                authorizationMode,
                authorizationProfile
              });
            } finally {
              if (phone && typeof phone === "object") {
                phone.phone_number = "";
                phone.phone_code = "";
              }
            }
          }
          // 只在收到新的验证响应时续期；首次排队等待仍计入原挑战有效期。
          if (response?.status === "challenge_required") deadline = deadlineFor(response.challenge);
        }
        assertCurrent();
        completed = true;
        return response;
      } finally {
        controller.signal.removeEventListener("abort", closeDialogs);
        release();
      }
    } finally {
      // 同一账号快速取消后又立即开始下一轮时，旧 run 的 finally 不能关闭
      // 新一轮的手机号/邮箱弹窗；只清理仍由当前 controller 持有的挑战。
      if (pageState.controllers.get(candidate.uid) === controller) {
        dialogs.ownerUid === candidate.uid && closeDialogs();
        dialogs.clearDialogOwner(candidate.uid);
      }
      pageState.challengeIds.get(candidate.uid) === challengeId && pageState.challengeIds.delete(candidate.uid);
      if (!completed && challengeId) await cancelReloginChallenge(challengeId, { keepalive: true }).catch(() => {});
    }
  }

  async function runBatch(candidates) {
    if (mutationBlocked("执行重登")) return;
    const requestedUids = candidates && new Set(candidates.map(candidate => candidate.uid));
    // 提交前先收下最新文本；行内操作按 UID 重新取得本次解析后的资料。
    flushScheduledInput();
    let proxyUrl;
    try { proxyUrl = readProxy(); }
    catch (error) {
      notify(error.message, "danger");
      return;
    }
    const concurrency = readConcurrency("relogin");
    if (concurrency === null) return;
    const ready = readyCandidates().filter(candidate => !requestedUids || requestedUids.has(candidate.uid));
    if (!ready.length) {
      notify("没有资料完整的重登账号", "danger");
      return;
    }
    const mode = LOGIN_MODES[pageState.mode] || LOGIN_MODES.auto;
    const confirmed = await dialogs.showReloginConfirmation({
      count: ready.length,
      modeLabel: mode.label,
      concurrency,
    });
    if (!confirmed) return;
    const generation = ++pageState.generation;
    pageState.running = true;
    operations.setReloginActive(true);
    const controllers = new Map(ready.map(candidate => [candidate.uid, new AbortController()]));
    const releases = new Map();
    for (const [uid, controller] of controllers) {
      pageState.selected.delete(uid);
      pageState.controllers.set(uid, controller);
      releases.set(uid, operations.registerAbortController(controller));
      pageState.jobs.set(uid, { status: "batch_queued", message: "等待本批空闲名额" });
    }
    renderRows();
    let success = 0;
    let cancelled = 0;
    try {
      await runEmailQueue(
        ready,
        async candidate => {
          const controller = controllers.get(candidate.uid);
          if (!controller || generation !== pageState.generation) return;
          if (controller.signal.aborted) {
            cancelled += 1;
            return;
          }
          const input = { ...effectiveCandidate(candidate, pageState.mode), phoneBindingMode: "manual" };
          pageState.jobs.set(candidate.uid, { status: "running" });
          renderRows();
          let completed = false;
          try {
            let response = await startRelogin(input, {
              proxyUrl,
              integrations: readIntegrations(),
              authorizationMode: pageState.authorizationMode,
              ...(pageState.authorizationProfile !== "codex"
                ? { authorizationProfile: pageState.authorizationProfile }
                : {}),
              signal: controller.signal,
              rateAware: true,
              onRateWait: info => {
                if (generation !== pageState.generation || controller.signal.aborted) return;
                pageState.jobs.set(candidate.uid, { status: "rate_wait", seconds: info.seconds, message: `${info.scope === "ip" ? "同 IP" : "本页"}提交名额暂满，${info.seconds} 秒后继续` });
                renderRows();
              },
              onRateStart: () => {
                if (generation !== pageState.generation || controller.signal.aborted) return;
                pageState.jobs.set(candidate.uid, { status: "running", message: "已取得提交名额，正在重登" });
                renderRows();
              },
              onProgress: info => {
                if (generation !== pageState.generation || controller.signal.aborted) return;
                const stage = info.stage || info.phase || "";
                const status = stage === "email_otp_poll"
                  ? "mail_polling"
                  : stage === "email_otp_baseline"
                    ? "mail_baseline"
                    : "running";
                pageState.jobs.set(candidate.uid, info.status === "queued"
                  ? { status: "server_queued", position: info.position, message: info.message || `等待空闲名额 · 已等待 ${info.waitingSeconds} 秒`, stage }
                  : {
                    status,
                    stage,
                    phase: info.phase || stage,
                    message: info.message || "已开始重登",
                    mailStatus: info.mailStatus,
                    autoEmailOtp: info.autoEmailOtp,
                    mailPollAttempts: info.mailPollAttempts,
                    mailApiError: info.mailApiError,
                    mailLastCheckedAt: info.mailLastCheckedAt
                  });
                renderRows();
              }
            });
            pageState.candidates = pageState.candidates.map(item => item.uid === candidate.uid ? clearCandidateSecrets(item) : item);
            renderRows();
            if (response?.status === "challenge_required") response = await runChallenge(
              input,
              response,
              controller,
              generation,
              pageState.authorizationMode,
              pageState.authorizationProfile
            );
            if (generation !== pageState.generation || controller.signal.aborted) return;
            const authorizationProfile = normalizeAuthorizationProfile(
              response?.oauth_profile || response?.authorization_profile || pageState.authorizationProfile
            );
            const siwc = authorizationProfile === "siwc";
            if (!siwc && (
              pageState.authorizationMode === "web"
                ? !response?.web_session
                : !response?.credential
            )) {
              throw new Error(
                pageState.authorizationMode === "web"
                  ? "重登响应缺少完整 Web Session"
                  : "重登响应缺少完整 OAuth 凭据"
              );
            }
            const workspaces = workspaceList(response.workspaces);
            const workspaceId = String(response.workspace_id || "").trim();
            const authorizationMode = normalizeAuthorizationMode(
              response.authorization_mode || pageState.authorizationMode
            );
            const record = siwc ? undefined : authorizationMode === "web"
              ? updateAccountFromWebSession(candidate, response, { workspaceId, workspaces })
              : updateAccountFromCredential(candidate, response.credential, { workspaceId, workspaces });
            pageState.results.set(candidate.uid, {
              candidate: { email: input.email, accountId: input.accountId || "", authMode: missingLoginFields(input).mode },
              authorizationMode,
              authorization_mode: authorizationMode,
              resultAuthorizationMode: authorizationMode,
              authorizationProfile,
              siwcStatus: siwc ? "callback_ready" : null,
              credential: response.credential,
              webSession: response.web_session,
              web_session: response.web_session,
              record,
              jobId: response.job_id || "",
              workspaceId,
              workspaces
            });
            pageState.workspaceSelections.set(candidate.uid, workspaceId);
            pageState.candidates = pageState.candidates.map(item => item.uid === candidate.uid ? clearCandidateSecrets(item, { completed: true }) : item);
            pageState.jobs.set(candidate.uid, {
              status: "success",
              message: siwc
                ? "SIWC 回调已捕获，等待授权服务兑换 Token"
                : authorizationMode === "web"
                ? "Web Session、Cookie 与会话信息已保存"
                : "新 OAuth JSON 已返回"
            });
            success += 1;
            completed = true;
          } catch (error) {
            if (generation !== pageState.generation) return;
            if (error?.name === "AbortError") {
              cancelled += 1;
              pageState.jobs.set(candidate.uid, { status: "cancelled", message: "已取消此账号，其他账号继续" });
              return;
            }
            const failure = describeReloginFailure(error, [input.email, input.password, input.mfaSecret, input.mfaCode, input.emailCode, input.inboxUrl]);
            pageState.jobs.set(candidate.uid, { status: "error", message: failure.reason, code: failure.code, stage: failure.stage, retryable: failure.retryable, failure });
          } finally {
            for (const field of ["password", "mfaSecret", "mfaCode", "mfaLookupCode", "emailCode"]) {
              input[field] = "";
              if (completed) candidate[field] = "";
            }
            input.raw = undefined;
            if (pageState.controllers.get(candidate.uid) === controller) pageState.controllers.delete(candidate.uid);
            releases.get(candidate.uid)?.();
            releases.delete(candidate.uid);
            if (generation === pageState.generation) renderRows();
          }
        },
        {
          concurrency,
          stopped: () => generation !== pageState.generation
        }
      );
    } finally {
      for (const release of releases.values()) release();
      if (generation === pageState.generation) {
        pageState.running = false;
        operations.setReloginActive(false);
        renderRows();
        notify(`重登完成：成功 ${success}，失败 ${ready.length - success - cancelled}，取消 ${cancelled}`, success === ready.length ? "ok" : "danger");
      }
    }
  }

  async function switchWorkspace(candidate, result, workspaceId) {
    if (
      mutationBlocked("切换授权工作区") ||
      busy() ||
      !candidate ||
      (!result?.credential && !result?.webSession)
    ) return;
    const workspaces = workspaceList(result.workspaces);
    const target = workspaceForId(workspaces, workspaceId);
    if (!target) {
      notify("选择的工作区不存在", "danger");
      return;
    }
    const normalizedWorkspaceId = target.id;
    if (normalizedWorkspaceId === String(result.workspaceId || "").trim()) {
      notify("当前空间已生效，无需重复获取授权", "ok");
      return;
    }
    let proxyUrl;
    try {
      proxyUrl = readProxy();
    } catch (error) {
      notify(error.message, "danger");
      return;
    }
    const generation = ++pageState.generation;
    const controller = new AbortController();
    const release = operations.registerAbortController(controller);
    pageState.controllers.set(candidate.uid, controller);
    pageState.running = true;
    operations.setReloginActive(true);
    pageState.jobs.set(candidate.uid, {
      status: "workspace_switching",
      operation: "workspace",
      message: `正在获取${workspaceLabel(target)}授权`
    });
    renderRows();
    const switchCandidate = {
      ...result.candidate,
      uid: candidate.uid,
      email: candidate.email,
      accountId: candidate.accountId || result.candidate?.accountId || ""
    };
    try {
      let response = await switchReloginWorkspace(
        result.jobId,
        normalizedWorkspaceId,
        {
          proxyUrl,
          integrations: readIntegrations(),
          authorizationMode: result.authorizationMode || pageState.authorizationMode,
          authorizationProfile: result.authorizationProfile || pageState.authorizationProfile,
          signal: controller.signal
        }
      );
      if (response?.status === "challenge_required") {
        response = await runChallenge(
          switchCandidate,
          response,
          controller,
          generation,
          result.authorizationMode || pageState.authorizationMode,
          result.authorizationProfile || pageState.authorizationProfile
        );
      }
      if (
        generation !== pageState.generation ||
        controller.signal.aborted ||
        !mounted
      ) return;
      const authorizationMode = normalizeAuthorizationMode(
        response?.authorization_mode || result.authorizationMode || pageState.authorizationMode
      );
      if (
        authorizationMode === "web"
          ? !response?.web_session
          : !response?.credential
      ) {
        throw new Error(
          authorizationMode === "web"
            ? "重登响应缺少完整 Web Session"
            : "重登响应缺少完整 OAuth 凭据"
        );
      }
      if (String(response.workspace_id || "").trim() !== normalizedWorkspaceId) {
        throw new Error("工作区切换响应与请求目标不一致");
      }
      const nextWorkspaces = workspaceList(response.workspaces);
      const nextWorkspaceId = String(response.workspace_id).trim();
      const record = authorizationMode === "web"
        ? updateAccountFromWebSession(switchCandidate, response, {
            workspaceId: nextWorkspaceId,
            workspaces: nextWorkspaces
          })
        : updateAccountFromCredential(
            switchCandidate,
            response.credential,
            { workspaceId: nextWorkspaceId, workspaces: nextWorkspaces }
          );
      const nextResult = {
        ...result,
        authorizationMode,
        authorization_mode: authorizationMode,
        resultAuthorizationMode: authorizationMode,
        credential: response.credential,
        webSession: response.web_session || result.webSession,
        web_session: response.web_session || result.web_session || result.webSession,
        record,
        jobId: response.job_id || result.jobId,
        workspaceId: nextWorkspaceId,
        workspaces: nextWorkspaces,
        probe: undefined
      };
      pageState.results.set(candidate.uid, nextResult);
      pageState.selected.delete(candidate.uid);
      pageState.workspaceSelections.set(candidate.uid, nextWorkspaceId);
      pageState.jobs.set(candidate.uid, {
        status: "success",
        message: `已切换到${workspaceLabel(workspaceForId(nextWorkspaces, nextWorkspaceId))}，新 OAuth JSON 已返回`
      });
      renderRows();
      notify(
        `已获取${workspaceLabel(workspaceForId(nextWorkspaces, nextWorkspaceId))}授权`,
        "ok"
      );
    } catch (error) {
      if (generation !== pageState.generation || !mounted) return;
      const workspaceStillActive = pageState.results.get(candidate.uid)?.workspaceId;
      if (error?.name === "AbortError") {
        pageState.jobs.set(candidate.uid, {
          status: "workspace_cancelled",
          operation: "workspace",
          message: `已取消切换，${workspaceLabel(workspaceForId(workspaces, workspaceStillActive))}仍有效`
        });
      } else {
        const failure = describeReloginFailure(error, [
          switchCandidate.email,
          result.jobId,
          normalizedWorkspaceId,
          proxyUrl
        ]);
        pageState.jobs.set(candidate.uid, {
          status: "workspace_error",
          operation: "workspace",
          message: "工作区切换失败，原空间仍有效",
          code: failure.code,
          stage: failure.stage,
          retryable: failure.retryable,
          failure
        });
        notify(failure.reason, "danger");
      }
      renderRows();
    } finally {
      pageState.controllers.get(candidate.uid) === controller &&
        pageState.controllers.delete(candidate.uid);
      release();
      if (generation === pageState.generation) {
        pageState.running = false;
        operations.setReloginActive(false);
        renderRows();
      }
      for (const field of ["email", "accountId"]) switchCandidate[field] = "";
    }
  }

  async function runProbeRecovery(candidate, result, controller, generation, model) {
    const isCurrent = () =>
      generation === pageState.generation &&
      !controller.signal.aborted &&
      pageState.controllers.get(candidate.uid) === controller &&
      pageState.results.get(candidate.uid) === result;
    if (!isCurrent()) return undefined;
    pageState.jobs.set(candidate.uid, { status: "probing", message: "正在发送测活请求" });
    result.probe = undefined;
    renderRows();
    let recoveryResponse;
    try {
      const output = await probeWithRecovery(result.credential, {
        signal: controller.signal,
        model,
        onProgress: info => {
          if (!isCurrent()) return;
          pageState.jobs.set(candidate.uid, info.status === "queued" ? { status: "probe_queued", position: info.position, message: `等待测活名额 · 已等待 ${info.waitingSeconds} 秒` } : { status: "probing", message: "正在发送测活请求" });
          renderRows();
        },
        async getCandidate() {
          if (!isCurrent()) return null;
          if (result.candidate.authMode === EMAIL_OTP_MODE) return { ...result.candidate, uid: candidate.uid, phoneBindingMode: "manual" };
          pageState.jobs.set(candidate.uid, { status: "reauthorizing", message: "认证失效，等待补充本次重登资料" });
          renderRows();
          const recovery = await showRecoveryDialog(
            { ...result.candidate, uid: candidate.uid },
            controller,
            generation
          );
          if (!recovery) throw new DOMException("Aborted", "AbortError");
          return recovery;
        },
        async relogin(reloginCandidate) {
          if (!isCurrent()) throw new DOMException("Aborted", "AbortError");
          reloginCandidate.uid = candidate.uid;
          let response = await startRelogin(reloginCandidate, {
            proxyUrl: readProxy(),
            integrations: readIntegrations(),
            authorizationMode: result.authorizationMode || pageState.authorizationMode,
            authorizationProfile: result.authorizationProfile || pageState.authorizationProfile,
            signal: controller.signal,
            rateAware: true,
            onRateWait: info => {
              if (!isCurrent()) return;
              pageState.jobs.set(candidate.uid, { status: "rate_wait", seconds: info.seconds, message: `测活修复等待本站提交名额，${info.seconds} 秒后继续` });
              renderRows();
            },
            onRateStart: () => {
              if (!isCurrent()) return;
              pageState.jobs.set(candidate.uid, { status: "reauthorizing", message: "正在重登（最多 1 次）" });
              renderRows();
            },
            onProgress: info => {
              if (!isCurrent()) return;
              pageState.jobs.set(candidate.uid, info.status === "queued" ? { status: "server_queued", position: info.position, message: "测活修复任务正在排队" } : { status: "reauthorizing", message: "正在重登（最多 1 次）" });
              renderRows();
            }
          });
          if (response?.status === "challenge_required") response = await runChallenge(
            reloginCandidate,
            response,
            controller,
            generation,
            result.authorizationMode || pageState.authorizationMode,
            result.authorizationProfile || pageState.authorizationProfile
          );
          recoveryResponse = response;
          return response;
        },
        onCredential: credential => {
          if (!isCurrent()) return;
          const workspaceId = String(recoveryResponse?.workspace_id || "").trim();
          const workspaces = workspaceList(recoveryResponse?.workspaces);
          result.record = result.authorizationMode === "web"
            ? undefined
            : updateAccountFromCredential(result.candidate, credential, {
                workspaceId,
                workspaces
              });
          result.credential = credential;
          result.jobId = recoveryResponse?.job_id || result.jobId;
          result.workspaceId = workspaceId;
          result.workspaces = workspaces;
          pageState.workspaceSelections.set(candidate.uid, workspaceId);
        },
        onStatus: status => {
          if (!isCurrent()) return;
          pageState.jobs.set(candidate.uid, { status, message: status === "probing" ? "正在发送测活请求" : "正在重登（最多 1 次）" });
          renderRows();
        }
      });
      if (!isCurrent()) return undefined;
      result.credential = output.credential || result.credential;
      result.probe = output.probe;
      pageState.jobs.set(candidate.uid, { status: "success", message: "测活已结束" });
      renderRows();
      return output.probe;
    } catch (error) {
      if (!isCurrent()) return undefined;
      if (error?.name === "AbortError") {
        pageState.jobs.set(candidate.uid, { status: "cancelled", message: "已取消此账号测活，其他账号继续" });
        renderRows();
        return undefined;
      }
      result.probe = describeProbeFailure(error);
      pageState.jobs.set(candidate.uid, { status: "success", message: "测活已结束" });
      renderRows();
      return result.probe;
    }
  }

  async function runProbe(candidates) {
    if (mutationBlocked("执行测活") || dialogs.getRecoveryState()) return;
    const selected = candidates
      .map(candidate => ({ candidate, result: pageState.results.get(candidate.uid) }))
      .filter(item =>
        item.result?.credential &&
        item.result.authorizationMode !== "web" &&
        pageState.candidates.some(candidate => candidate.uid === item.candidate.uid));
    if (!selected.length) return;
    const model = elements.reloginProbeModel?.value || DEFAULT_PROBE_MODEL;
    if (!PROBE_MODELS.some(item => item.value === model)) return;
    const concurrency = readConcurrency("probe");
    if (concurrency === null) return;
    const confirmed = await dialogs.showProbeConfirmation({
      accountLabel:
        selected.length === 1
          ? selected[0].candidate.email
          : `${selected.length} 个已生成账号`,
      modelLabel: PROBE_MODELS.find(item => item.value === model)?.label || model,
      concurrencyLabel: concurrency > 1
        ? `并发测活 · 同时最多 ${concurrency} 个；人工验证依次处理`
        : "顺序测活 · 1 个账号"
    });
    if (!confirmed || busy()) return;
    const generation = ++pageState.generation;
    pageState.running = true;
    pageState.probing = true;
    operations.setReloginActive(true);
    const controllers = new Map(selected.map(item => [item.candidate.uid, new AbortController()]));
    const releases = new Map();
    for (const [uid, controller] of controllers) {
      pageState.controllers.set(uid, controller);
      releases.set(uid, operations.registerAbortController(controller));
      pageState.jobs.set(uid, { status: "probe_batch_queued", message: "等待本页测活名额，尚未发送请求" });
    }
    renderRows();
    let completed = 0;
    let active = 0;
    let cancelled = 0;
    try {
      await runEmailQueue(
        selected.map(item => item.candidate),
        async candidate => {
          const controller = controllers.get(candidate.uid);
          const result = pageState.results.get(candidate.uid);
          if (!controller || !result || generation !== pageState.generation) return;
          try {
            if (controller.signal.aborted) {
              cancelled += 1;
              return;
            }
            const probe = await runProbeRecovery(candidate, result, controller, generation, model);
            if (generation !== pageState.generation) return;
            if (controller.signal.aborted) cancelled += 1;
            else {
              completed += 1;
              if (probe?.status === "active") active += 1;
            }
          } finally {
            pageState.controllers.get(candidate.uid) === controller && pageState.controllers.delete(candidate.uid);
            releases.get(candidate.uid)?.();
            releases.delete(candidate.uid);
            if (generation === pageState.generation) renderRows();
          }
        },
        { concurrency, stopped: () => generation !== pageState.generation }
      );
    } finally {
      for (const release of releases.values()) release();
      if (generation === pageState.generation) {
        pageState.running = false;
        pageState.probing = false;
        operations.setReloginActive(false);
        renderRows();
        notify(`测活完成：可用 ${active}，未通过 ${completed - active}，取消 ${cancelled}`, completed === active ? "ok" : "danger");
      }
    }
  }

  async function checkPromotion(candidate) {
    if (mutationBlocked("检测账号优惠") || busy()) return;
    const result = pageState.results.get(candidate?.uid);
    if (!result || result.authorizationMode !== "web" || !result.jobId) {
      notify("只有已生成的 Web Session 才能检测优惠", "danger");
      return;
    }
    const generation = pageState.generation;
    const uid = candidate.uid;
    const controller = new AbortController();
    const release = operations.registerAbortController(controller);
    pageState.controllers.set(candidate.uid, controller);
    pageState.promotionChecking = true;
    operations.setReloginActive(true);
    const previous = promotionForResult(result);
    pageState.promotionPrevious.set(uid, previous);
    if (pageState.jobs.get(candidate.uid)?.status === "success") {
      pageState.jobs.set(candidate.uid, {
        status: "success",
        message: "正在检测当前 Web Session 的优惠和试用",
      });
    }
    result.promotion = {
      ...promotionForResult(result),
      status: "checking",
      reason: "正在查询当前账号返回的优惠和试用",
    };
    renderRows();
    try {
      const response = await consoleJson(`/api/jobs/${result.jobId}/promotions/check`, {
        method: "POST",
        signal: controller.signal,
        body: "{}",
      });
      if (!isCurrentGeneration(generation) ||
        controller.signal.aborted ||
        pageState.results.get(uid) !== result) return;
      result.promotion = response?.promotion || {
        status: "unknown",
        offers: [],
        reason: "优惠接口未返回有效结果",
      };
      pageState.jobs.set(candidate.uid, {
        status: "success",
        message: "优惠检测完成",
      });
      const status = result.promotion.status;
      notify(
        `${candidate.email} 优惠检测${["error", "expired", "unknown"].includes(status) ? "失败" : "完成"}`,
        ["error", "expired", "unknown"].includes(status) ? "danger" : "ok"
      );
    } catch (error) {
      if (!isCurrentGeneration(generation) ||
        controller.signal.aborted ||
        pageState.results.get(uid) !== result) return;
      result.promotion = {
        ...previous,
        status: "error",
        stale: Boolean(previous.checkedAt),
        reason: "优惠检测失败，请检查代理和 Web Session 后重试",
      };
      pageState.jobs.set(candidate.uid, {
        status: "success",
        message: "优惠检测失败，已保留上次结果",
      });
      notify(`${candidate.email}：优惠检测失败`, "danger");
    } finally {
      release();
      if (pageState.controllers.get(candidate.uid) === controller) {
        if (pageState.results.get(uid) === result && result.promotion?.status === "checking") {
          result.promotion = previous;
        }
        pageState.controllers.delete(candidate.uid);
        pageState.promotionPrevious.delete(uid);
      }
      if (isCurrentGeneration(generation)) {
        pageState.promotionChecking = pageState.promotionPrevious.size > 0;
        operations.setReloginActive(false);
        renderRows();
      }
    }
  }

  async function checkSelectedPromotions() {
    const selected = selectedPromotionCandidates(visibleCandidates());
    if (!selected.length || mutationBlocked("检测账号优惠") || busy()) return;
    const generation = pageState.generation;
    pageState.promotionChecking = true;
    operations.setReloginActive(true);
    const entries = selected
      .map((candidate) => ({
        candidate,
        result: pageState.results.get(candidate.uid),
      }))
      .filter(({ result }) => result?.jobId);
    const previous = new Map();
    for (const { candidate, result } of entries) {
      const old = promotionForResult(result);
      previous.set(candidate.uid, old);
      pageState.promotionPrevious.set(candidate.uid, old);
      result.promotion = {
        ...old,
        status: "checking",
        reason: "正在查询当前账号返回的优惠和试用",
      };
    }
    let succeeded = 0;
    let failed = 0;
    let unsupported = 0;
    let requestFailed = false;
    const controller = new AbortController();
    const release = operations.registerAbortController(controller);
    const controllers = entries.map(({ candidate }) => [candidate.uid, controller]);
    for (const [uid, item] of controllers) pageState.controllers.set(uid, item);
    renderRows();
    try {
      const response = await consoleJson("/api/jobs/promotions/check-batch", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ ids: entries.map(({ result }) => result.jobId) }),
      });
      if (!isCurrentGeneration(generation) || controller.signal.aborted) return;
      const resultsById = new Map(
        (Array.isArray(response?.results) ? response.results : [])
          .map((item) => [String(item?.id || ""), item])
      );
      for (const { candidate, result } of entries) {
        if (!isCurrentGeneration(generation) || pageState.results.get(candidate.uid) !== result) return;
        const item = resultsById.get(String(result.jobId));
        const promotion = item?.promotion;
        if (promotion && typeof promotion === "object") {
          result.promotion = promotion;
          if (["error", "expired", "unknown"].includes(promotion.status)) failed += 1;
          else if (promotion.status === "unsupported") unsupported += 1;
          else succeeded += 1;
        } else {
          const old = previous.get(candidate.uid) || promotionForResult(result);
          result.promotion = {
            ...old,
            status: "error",
            stale: Boolean(old.checkedAt),
            reason: "优惠检测失败，请检查代理和 Web Session 后重试",
          };
          failed += 1;
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || !isCurrentGeneration(generation)) return;
      requestFailed = true;
      for (const { candidate, result } of entries) {
        if (pageState.results.get(candidate.uid) !== result) continue;
        const old = previous.get(candidate.uid) || promotionForResult(result);
        result.promotion = {
          ...old,
          status: "error",
          stale: Boolean(old.checkedAt),
          reason: "优惠检测失败，请检查代理和 Web Session 后重试",
        };
      }
      failed = entries.length;
    } finally {
      release();
      for (const { candidate, result } of entries) {
        if (pageState.controllers.get(candidate.uid) === controller) {
          if (pageState.results.get(candidate.uid) === result && result.promotion?.status === "checking") {
            result.promotion = previous.get(candidate.uid);
          }
          pageState.controllers.delete(candidate.uid);
          pageState.promotionPrevious.delete(candidate.uid);
        }
      }
      if (isCurrentGeneration(generation)) {
        pageState.promotionChecking = false;
        operations.setReloginActive(false);
        renderRows();
        if (!controller.signal.aborted) notify(
          requestFailed
            ? `优惠检测失败：成功 ${succeeded}，失败 ${failed}，不支持 ${unsupported}`
            : `优惠检测完成：成功 ${succeeded}，失败 ${failed}，不支持 ${unsupported}`,
          failed || unsupported ? "danger" : "ok"
        );
      }
    }
  }

  function cancelAccount(uid) {
    const controller = pageState.controllers.get(uid);
    if (!controller) return;
    const promotionOperation = pageState.promotionPrevious.has(uid);
    if (promotionOperation) {
      // 一批对应一个可取消 HTTP 请求，取消其中一行也明确结束本批只读检测。
      cancelAll();
      return;
    }
    const workspaceOperation = pageState.jobs.get(uid)?.operation === "workspace";
    controller.abort();
    pageState.controllers.delete(uid);
    if (dialogs.ownerUid === uid) {
      dialogs.closeEmailCodeDialog(null);
      dialogs.closePhoneDialog(null);
      dialogs.closeRecoveryDialog(null);
      dialogs.clearDialogOwner(uid);
    }
    pageState.jobs.set(uid, workspaceOperation
      ? { status: "workspace_cancelled", operation: "workspace", message: "已取消切换，原空间仍有效" }
      : { status: "cancelled", message: "已取消此账号，其他账号继续" });
    pageState.promotionChecking = pageState.promotionPrevious.size > 0;
    renderRows();
  }

  function cancelAll() {
    pageState.generation += 1;
    cancelScheduledInput();
    for (const [uid, controller] of pageState.controllers.entries()) {
      const promotionOperation = pageState.promotionPrevious.has(uid);
      const result = pageState.results.get(uid);
      if (promotionOperation && result) {
        result.promotion = pageState.promotionPrevious.get(uid);
        pageState.promotionPrevious.delete(uid);
      }
      const workspaceOperation = pageState.jobs.get(uid)?.operation === "workspace";
      controller.abort();
      if (promotionOperation) {
        pageState.jobs.set(uid, { status: "success", message: "已取消优惠检测，原结果仍保留" });
      } else if (workspaceOperation) {
        pageState.jobs.set(uid, {
          status: "workspace_cancelled",
          operation: "workspace",
          message: "已取消切换，原空间仍有效"
        });
      } else {
        pageState.jobs.set(uid, { status: "cancelled", message: "已取消本次任务" });
      }
    }
    pageState.controllers.clear();
    dialogs.cancelAll();
    pageState.running = false;
    pageState.probing = false;
    pageState.promotionChecking = false;
    pageState.promotionPrevious.clear();
    operations.setReloginActive(false);
    renderRows();
  }

  function importCurrent() {
    if (mutationBlocked("读取当前账号")) return;
    flushScheduledInput();
    const raw = accounts.records().map(record => record.raw).filter(Boolean);
    const parsed = parseReloginInput(JSON.stringify(raw), "当前账号", pageState.mode === AUTO_LOGIN_MODE ? {} : { authMode: pageState.mode });
    setCandidates(parsed.candidates, parsed.issues, { append: true });
    renderInput();
    navigate("relogin");
  }

  function clear() {
    if (mutationBlocked("清空重登资料")) return;
    if (pageState.promotionChecking) cancelAll();
    cancelScheduledInput();
    pageState.generation += 1;
    dialogs.cancelAll();
    pageState.candidates = [];
    pageState.issues = [];
    pageState.jobs.clear();
    pageState.results.clear();
    pageState.selected.clear();
    pageState.workspaceSelections.clear();
    pageState.inputCandidateUids.clear();
    pageState.inputIssues = [];
    pageState.exportFormat = NATIVE_OAUTH_FORMAT;
    pageState.mode = AUTO_LOGIN_MODE;
    pageState.authorizationMode = "oauth";
    pageState.authorizationProfile = "codex";
    pageState.promotionChecking = false;
    pageState.promotionPrevious.clear();
    pageState.promotionFilters = { status: "", offer: "" };
    pageState.probeConcurrency = 1;
    if (elements.reloginProbeModel) {
      elements.reloginProbeModel.value = DEFAULT_PROBE_MODEL;
    }
    if (elements.reloginInput) elements.reloginInput.value = "";
    proxyInput?.clear();
    renderRows();
  }

  function bind() {
    lifecycle.listen(elements.reloginInput, "input", scheduleParse);
    lifecycle.listen(elements.reloginModePicker, "click", event => {
      const button = event.target.closest("[data-relogin-mode]");
      if (button) selectMode(button.dataset.reloginMode);
    });
    lifecycle.listen(elements.reloginModePicker, "keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const buttons = elements.reloginModeButtons || [];
      const current = buttons.findIndex(button => button.dataset.reloginMode === pageState.mode);
      const delta = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1;
      const next = buttons[(current + delta + buttons.length) % buttons.length];
      if (next) {
        selectMode(next.dataset.reloginMode);
        next.focus();
      }
    });
    lifecycle.listen(elements.reloginAuthorizationPicker, "click", event => {
      const button = event.target.closest("[data-authorization-mode]");
      if (button) selectAuthorizationMode(button.dataset.authorizationMode);
    });
    lifecycle.listen(elements.reloginAuthorizationPicker, "keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const buttons = elements.reloginAuthorizationModeButtons || [];
      const current = buttons.findIndex(
        button => button.dataset.authorizationMode === pageState.authorizationMode
      );
      const delta = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1;
      const next = buttons[(current + delta + buttons.length) % buttons.length];
      if (next) {
        selectAuthorizationMode(next.dataset.authorizationMode);
        next.focus();
      }
    });
    lifecycle.listen(elements.pickReloginFiles, "click", () => {
      if (!mutationBlocked("导入重登资料")) elements.reloginFileInput.click();
    });
    lifecycle.listen(elements.pickReloginFolder, "click", () => {
      if (!mutationBlocked("导入重登资料")) elements.reloginFolderInput.click();
    });
    lifecycle.listen(elements.reloginDropZone, "click", () => {
      if (!mutationBlocked("导入重登资料")) elements.reloginFileInput.click();
    });
    lifecycle.listen(elements.reloginFileInput, "change", event => {
      importFiles(event.target.files);
      event.target.value = "";
    });
    lifecycle.listen(elements.reloginFolderInput, "change", event => {
      importFiles(event.target.files);
      event.target.value = "";
    });
    lifecycle.listen(elements.reloginDropZone, "dragover", event => {
      if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
    });
    lifecycle.listen(elements.reloginDropZone, "drop", event => {
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      importFiles(event.dataTransfer.files);
    });
    lifecycle.listen(elements.startRelogin, "click", () => runBatch());
    lifecycle.listen(elements.stopRelogin, "click", cancelAll);
    lifecycle.listen(elements.stopProbeRelogin, "click", cancelAll);
    lifecycle.listen(elements.reloginConcurrency, "change", () => {
      if (!busy() && readConcurrency("relogin") !== null) renderRows();
    });
    lifecycle.listen(elements.reloginProbeConcurrency, "change", () => {
      if (!busy()) readConcurrency("probe");
    });
    lifecycle.listen(elements.reloginSelectAll, "change", event => {
      if (busy()) return;
      pageState.selected = event.target.checked
        ? new Set(visibleCandidates().filter(candidate =>
            canSelectResult(pageState.results.get(candidate.uid))
          ).map(candidate => candidate.uid))
        : new Set();
      renderRows();
    });
    lifecycle.listen(elements.copyReloginSession, "click", () => {
      copyAuthorization("session");
    });
    lifecycle.listen(elements.copyReloginAccessToken, "click", () => {
      copyAuthorization("at");
    });
    lifecycle.listen(elements.checkReloginPromotions, "click", () => {
      checkSelectedPromotions();
    });
    lifecycle.listen(elements.probeReloginSelected, "click", () => {
      runProbe(selectedCandidates(canProbeResult));
    });
    lifecycle.listen(elements.importCurrentRelogin, "click", importCurrent);
    lifecycle.listen(elements.clearRelogin, "click", clear);
    lifecycle.listen(elements.reloginRows, "click", event => {
      const action = event.target.closest("[data-relogin-action]");
      if (!action) return;
      const candidate = pageState.candidates.find(item => item.uid === action.dataset.uid);
      if (!candidate) return;
      const type = action.dataset.reloginAction;
      if (type === "cancel") cancelAccount(candidate.uid);
      else if (type === "run" && !busy()) runBatch([candidate]);
      else if (type === "workspace" && !busy()) {
        const result = pageState.results.get(candidate.uid);
        const workspaceId = action.dataset.workspaceId ||
          pageState.workspaceSelections.get(candidate.uid);
        switchWorkspace(candidate, result, workspaceId);
      }
      else if (type === "fill-mfa" && !busy()) {
        const code = generateCandidateCode(candidate);
        if (!code) notify("无法从当前 2FA 密钥生成验证码", "danger");
        else {
          updateCandidateCode(candidate.uid, "mfaCode", code);
          notify("已填入当前 2FA 验证码");
        }
      } else if (["submit-email-code", "submit-phone-challenge"].includes(type)) {
        submitInlineChallenge(candidate);
      } else if (type === "download") downloadResult(pageState.results.get(candidate.uid));
      else if (type === "probe" && !busy()) runProbe([candidate]);
      else if (type === "promotions" && !busy()) checkPromotion(candidate);
      else if (type === "remove") removeCandidate(candidate.uid);
    });
    lifecycle.listen(elements.reloginRows, "change", event => {
      const checkbox = event.target.closest("[data-relogin-select]");
      if (checkbox && !busy()) {
        const uid = checkbox.dataset.reloginSelect;
        const restoreFocus = documentRef.activeElement === checkbox;
        if (checkbox.checked && canSelectResult(pageState.results.get(uid))) pageState.selected.add(uid);
        else pageState.selected.delete(uid);
        renderRows();
        if (restoreFocus) {
          [...elements.reloginRows.querySelectorAll("[data-relogin-select]")]
            .find(control => control.dataset.reloginSelect === uid)?.focus({ preventScroll: true });
        }
        return;
      }
      const challengeField = event.target.closest("[data-relogin-challenge-field]");
      // 原生控件已更新显示；失焦时重建整行会吞掉紧接着的提交按钮点击。
      if (challengeField) updateChallengeInput(
        challengeField.dataset.uid,
        challengeField.dataset.reloginChallengeField,
        challengeField.value
      );
      const workspace = event.target.closest("[data-relogin-workspace]");
      if (workspace && !busy()) {
        const uid = workspace.dataset.reloginWorkspace;
        pageState.workspaceSelections.set(
          uid,
          String(workspace.value || "").trim()
        );
        renderRows();
        [...elements.reloginRows.querySelectorAll("[data-relogin-workspace]")]
          .find(control => control.dataset.reloginWorkspace === uid)?.focus();
      }
    });
    lifecycle.listen(elements.reloginRows, "input", event => {
      const field = event.target.closest("[data-relogin-code-field]");
      if (field && !busy()) {
        const value = String(field.value || "").replace(/\D/g, "").slice(0, 6);
        if (field.value !== value) field.value = value;
        updateCandidateCode(field.dataset.uid, field.dataset.reloginCodeField, value);
        return;
      }
      const challengeField = event.target.closest("[data-relogin-challenge-field]");
      if (!challengeField || challengeField.tagName !== "INPUT") return;
      const fieldName = challengeField.dataset.reloginChallengeField;
      const challengeValue = fieldName === "phoneNumber"
        ? String(challengeField.value || "").slice(0, 32)
        : String(challengeField.value || "").replace(/\D/g, "").slice(0, fieldName === "emailCode" ? 6 : 8);
      if (challengeField.value !== challengeValue) challengeField.value = challengeValue;
      updateChallengeInput(challengeField.dataset.uid, fieldName, challengeValue);
      const submit = challengeField.closest(".relogin-challenge-editor")?.querySelector("[data-relogin-action]");
      if (submit && fieldName !== "phoneNumber") {
        submit.disabled = fieldName === "emailCode"
          ? challengeValue.length !== 6
          : challengeValue.length < 4 || challengeValue.length > 8;
      }
    });
    lifecycle.listen(elements.reloginRows, "keydown", event => {
      if (event.key !== "Enter") return;
      const field = event.target.closest("[data-relogin-challenge-field]");
      if (!field) return;
      event.preventDefault();
      const candidate = pageState.candidates.find(item => item.uid === field.dataset.uid);
      if (candidate) submitInlineChallenge(candidate);
    });
    lifecycle.listen(elements.reloginExportFormat, "change", event => {
      pageState.exportFormat = event.target.value;
      renderRows();
    });
    for (const [element, key] of [
      [elements.reloginPromotionStatus, "status"],
      [elements.reloginPromotionOffer, "offer"],
    ]) {
      lifecycle.listen(element, "change", event => {
        if (busy()) return;
        const value = String(event.target.value || "");
        pageState.promotionFilters[key] = value;
        if (key === "status" && value === "none") pageState.promotionFilters.offer = "";
        if (key === "offer" && value && pageState.promotionFilters.status === "none") {
          pageState.promotionFilters.status = "eligible";
        }
        pageState.selected.clear();
        renderRows();
      });
    }
    lifecycle.listen(elements.downloadReloginResults, "click", downloadResults);
  }

  function dispose() {
    cancelScheduledInput();
    pageState.generation += 1;
    for (const controller of pageState.controllers.values()) controller.abort();
    pageState.controllers.clear();
    pageState.promotionPrevious.clear();
    pageState.promotionChecking = false;
    dialogs.dispose();
    operations.setReloginActive(false);
    lifecycle.dispose();
    mounted = false;
  }

  function readProxy() {
    const value = normalizeProxyPoolText(proxyInput?.value);
    if (!value && getAccessSnapshot()?.features?.proxyAvailable !== true) {
      throw new Error("请填写授权代理，或请管理员启用并配置默认代理池；授权不使用本机 IP");
    }
    return value;
  }

  function readConcurrency(operation) {
    const isLogin = operation === "relogin";
    const control = isLogin ? elements.reloginConcurrency : elements.reloginProbeConcurrency;
    const key = isLogin ? "concurrency" : "probeConcurrency";
    const value = parseReloginConcurrency(control.value);
    const limit = resolveConcurrencyLimit(getAccessSnapshot(), operation);
    const message = value === null
      ? "并发数必须是大于等于 1 的整数"
      : !isLogin && limit && value > limit
        ? `当前工作区并发上限为 ${limit}，请调低后重试`
        : "";
    control.setCustomValidity(message);
    if (message) {
      notify(message, "danger");
      control.reportValidity();
      return null;
    }
    const previous = pageState[key];
    pageState[key] = value;
    if (isLogin && value !== previous && !writeReloginConcurrencyPreference(value)) {
      if (!concurrencyPreferenceWarningShown) {
        concurrencyPreferenceWarningShown = true;
        notify("当前并发值已生效，但浏览器未能保存本地偏好", "warn");
      }
    }
    return isLogin ? clampReloginConcurrency(value, limit) : value;
  }

  bind();
  const unsubscribeAccess = subscribeAccess(() => {
    if (mounted && !lifecycle.disposed) renderRows();
  });
  lifecycle.addCleanup(unsubscribeAccess);
  if (proxyInput) lifecycle.addCleanup(() => proxyInput.dispose());
  mounted = true;
  renderRows();

  const api = {
    render: renderRows,
    getSummary,
    importFiles,
    importCurrent,
    runBatch,
    runProbe,
    cancelAll,
    clear,
    dispose,
    get store() {
      return {
        get: () => pageState
      };
    }
  };
  return Object.freeze(api);
}
