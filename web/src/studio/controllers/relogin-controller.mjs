import {
  createChallengeExpiredError,
  createChallengeQueue,
  normalizeReloginConcurrency,
  runEmailQueue
} from "../lib/concurrency.mjs";
import { errorMessage } from "../lib/input-text.mjs";
import {
  formatLocalDate,
  parseSessionCredentials
} from "../domain/credentials.mjs";
import { generateTotpCode } from "../domain/totp.mjs";
import {
  EMAIL_OTP_MODE,
  PASSWORD_MFA_MODE,
  clearCandidateSecrets,
  isReloginFile,
  mergeLoginCandidates,
  missingLoginFields,
  normalizeVerificationCode,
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
  startRelogin
} from "../api/relogin.mjs";
import {
  NATIVE_OAUTH_FORMAT,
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

const AUTO_LOGIN_MODE = "auto";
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
  const windowRef = documentRef?.defaultView || globalThis;
  const challengeQueue = createChallengeQueue();
  const pageState = {
    candidates: [],
    issues: [],
    jobs: new Map(),
    results: new Map(),
    mode: AUTO_LOGIN_MODE,
    concurrency: 1,
    probeConcurrency: 1,
    exportFormat: NATIVE_OAUTH_FORMAT,
    generation: 0,
    running: false,
    probing: false,
    controllers: new Map(),
    probeSelected: new Set(),
    inputCandidateUids: new Set(),
    inputIssues: [],
    challengeIds: new Map()
  };
  let mounted = false;
  let cancelInputParse;

  const busy = () =>
    pageState.running || pageState.probing || operations.isBusy();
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
          inbox_url: emailMode ? inboxUrl : undefined,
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
    onLogoutAction: (action, uid) => {
      if (action === "security") openSecuritySettings();
      if (action === "help") openLogoutHelp();
      if (uid && action === "cancel") cancelAccount(uid);
    }
  });

  function candidateHasModeConflict(candidate) {
    return (
      Boolean(candidate?.password || candidate?.mfaSecret || candidate?.mfaCode) &&
      Boolean(candidate?.inboxUrl || candidate?.emailCode)
    );
  }

  function effectiveCandidate(candidate, mode = pageState.mode) {
    if (!candidate || mode === AUTO_LOGIN_MODE) return candidate;
    const next = { ...candidate, authMode: mode };
    if (mode === EMAIL_OTP_MODE) {
      next.password = "";
      next.mfaSecret = "";
      next.mfaCode = "";
    } else {
      next.inboxUrl = "";
      next.emailCode = "";
    }
    return next;
  }

  function candidateReadiness(candidate, mode = pageState.mode) {
    if (mode === AUTO_LOGIN_MODE && candidateHasModeConflict(candidate)) {
      return {
        ready: false,
        missing: ["登录方式冲突"],
        mode: "conflict",
        modeLabel: "模式冲突"
      };
    }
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
    const conflicts =
      pageState.mode === AUTO_LOGIN_MODE
        ? pageState.candidates.filter(candidateHasModeConflict).length +
          modeIssues
        : 0;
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

  function renderRows() {
    const candidates = pageState.candidates;
    onSummaryChange(getSummary());
    const operationBusy = busy();
    const resultCandidates = candidates.filter(candidate =>
      pageState.results.get(candidate.uid)?.credential
    );
    const resultUids = new Set(resultCandidates.map(candidate => candidate.uid));
    pageState.probeSelected = new Set(
      [...pageState.probeSelected].filter(uid => resultUids.has(uid))
    );
    const selectedCount = pageState.probeSelected.size;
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
        "probing",
        "reauthorizing",
        "waiting_code",
        "waiting_phone",
        "waiting_dialog"
      ].includes(item?.status)
    ).length;
    const probeQueued = [...pageState.jobs.values()].filter(
      item => item?.status === "probe_batch_queued"
    ).length;

    const heading =
      pageState.running || pageState.probing
        ? active
          ? `${pageState.probing ? "测活" : "重登"}进行中 ${active} 个`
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
          job.status === "error"
            ? job.failure || describeReloginFailure(job)
            : undefined;
        const statusLabel =
          job.status === "running"
            ? "重登中"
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
                                        : "已生成"
                                    : job.status === "error"
                                      ? failure?.label || "重登失败"
                                      : readiness.ready
                                        ? "待处理"
                                        : `缺少 ${readiness.missing.join("、")}`;
        const tone =
          job.status === "success"
            ? result?.probe?.status === "failed"
              ? "warn"
              : "ok"
            : job.status === "error"
              ? "danger"
              : ["probe_queued", "running", "probing", "reauthorizing", "waiting_code", "waiting_phone"].includes(job.status) || readiness.ready
                ? "warn"
                : "muted";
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
          result: result?.credential ? true : undefined,
          selected: pageState.probeSelected.has(candidate.uid),
          mfaCode: candidate.mfaCode || "",
          mfaSecret: candidate.mfaSecret || "",
          inboxUrl: candidate.inboxUrl || "",
          isEmailMode: readiness.mode === EMAIL_OTP_MODE,
          operationBusy,
          canCancel: pageState.controllers.has(candidate.uid),
          canExport: Boolean(result && canExportReloginResult(result, pageState.exportFormat)),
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
        : `已选择 ${selectedCount}/${resultCandidates.length} 个已生成账号；仅在点击并确认后测活。`,
      rows,
      mode: pageState.mode,
      ...getModeModel(),
      ...exportModel,
      candidateCount: candidates.length,
      running: pageState.running || pageState.probing,
      probing: pageState.probing,
      probeDisabled: operationBusy || !selectedCount,
      startDisabled: operationBusy || !readyCount,
      controlsDisabled: operationBusy,
      concurrency: pageState.concurrency,
      probeConcurrency: pageState.probeConcurrency,
      selectAllDisabled: operationBusy || !resultCandidates.length,
      selectAllChecked: Boolean(resultCandidates.length && selectedCount === resultCandidates.length),
      selectAllIndeterminate: selectedCount > 0 && selectedCount < resultCandidates.length,
      selectedCount,
      startLabel: pageState.probing
        ? "测活中"
        : pageState.running
          ? queued ? "排队中" : "重登中"
          : "开始重登"
    });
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
    if (!append) {
      pageState.inputCandidateUids = new Set();
      pageState.inputIssues = [];
      pageState.exportFormat = NATIVE_OAUTH_FORMAT;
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

  async function importFiles(files) {
    if (mutationBlocked("导入重登资料")) return;
    cancelScheduledInput();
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
    if (!pageState.candidates.some(candidate => candidate.uid === uid)) return;
    cancelScheduledInput();
    pageState.generation += 1;
    pageState.candidates = removeLoginCandidate(pageState.candidates, uid);
    pageState.jobs.delete(uid);
    pageState.results.delete(uid);
    pageState.probeSelected.delete(uid);
    if (!pageState.candidates.length) pageState.issues = [];
    renderInput();
    renderRows();
    notify("已删除该重登账号");
  }

  function selectMode(mode) {
    if (!LOGIN_MODES[mode] || busy() || mode === pageState.mode) return;
    cancelScheduledInput();
    pageState.generation += 1;
    const hadResults = pageState.results.size;
    pageState.mode = mode;
    pageState.jobs = new Map(
      pageState.candidates.map(candidate => [candidate.uid, { status: "queued" }])
    );
    pageState.results.clear();
    pageState.exportFormat = NATIVE_OAUTH_FORMAT;
    if (elements.reloginInput?.value.trim()) {
      parseText();
      notify(`已切换为${LOGIN_MODES[mode].label}并重新识别输入`);
    } else {
      renderRows();
      notify(`已切换为${LOGIN_MODES[mode].label}${hadResults ? "，旧重登结果已清空" : ""}`);
    }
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

  function updateCandidateCode(uid, field, value, rerender = false) {
    const candidate = pageState.candidates.find(item => item.uid === uid);
    if (!candidate || !["mfaCode", "emailCode"].includes(field)) return;
    candidate[field] = normalizeVerificationCode(value);
    pageState.jobs.set(uid, { status: "queued" });
    pageState.results.delete(uid);
    if (rerender) renderRows();
  }

  function updateAccountFromCredential(candidate, credential) {
    const parsed = parseSessionCredentials(
      JSON.stringify(credential),
      `relogin/${candidate.email}`
    );
    const record =
      parsed.records.find(
        item => item.email?.toLowerCase() === candidate.email.toLowerCase()
      ) || parsed.records[0];
    if (!record) return undefined;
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
      downloads.downloadJson(exportReloginResults(results, pageState.exportFormat), reloginBundleFilename(pageState.exportFormat));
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

  async function runChallenge(candidate, initial, controller, generation) {
    let response = initial;
    let completed = false;
    const challengeId = initial?.challenge?.id;
    const duration = Math.max(1, Math.min(600, Number(initial?.challenge?.expires_in) || 180));
    const deadline = Date.now() + duration * 1000;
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
            pageState.jobs.set(candidate.uid, { status: "waiting_code", message: "验证码已发送，等待输入" });
            renderRows();
            const code = await dialogs.showEmailCodeDialog(candidate, {
              ...response.challenge,
              expires_in: Math.min(seconds, Number(response.challenge.expires_in) || seconds)
            });
            if (!code) throw new DOMException("Aborted", "AbortError");
            assertCurrent();
            pageState.jobs.set(candidate.uid, { status: "running", message: "正在验证邮箱验证码" });
            renderRows();
            response = await resumeEmailCode(challengeId, code, { signal: controller.signal });
          } else {
            pageState.jobs.set(candidate.uid, { status: "waiting_phone", message: "等待手机号验证" });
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
              response = await resumePhoneChallenge(challengeId, type, phone, { signal: controller.signal });
            } finally {
              if (phone && typeof phone === "object") {
                phone.phone_number = "";
                phone.phone_code = "";
              }
            }
          }
        }
        assertCurrent();
        completed = true;
        return response;
      } finally {
        controller.signal.removeEventListener("abort", closeDialogs);
        release();
      }
    } finally {
      dialogs.ownerUid === candidate.uid && closeDialogs();
      dialogs.clearDialogOwner(candidate.uid);
      pageState.challengeIds.get(candidate.uid) === challengeId && pageState.challengeIds.delete(candidate.uid);
      if (!completed && challengeId) await cancelReloginChallenge(challengeId, { keepalive: true }).catch(() => {});
    }
  }

  async function runBatch(candidates) {
    if (mutationBlocked("执行重登")) return;
    const ready = candidates.filter(candidate => candidateReadiness(candidate, pageState.mode).ready);
    if (!ready.length) {
      notify("没有资料完整的重登账号", "danger");
      return;
    }
    const mode = LOGIN_MODES[pageState.mode] || LOGIN_MODES.auto;
    const confirmed = await dialogs.showReloginConfirmation({
      count: ready.length,
      modeLabel: mode.label,
      concurrency: normalizeReloginConcurrency(pageState.concurrency)
    });
    if (!confirmed) return;
    const generation = ++pageState.generation;
    pageState.running = true;
    operations.setReloginActive(true);
    const controllers = new Map(ready.map(candidate => [candidate.uid, new AbortController()]));
    const releases = new Map();
    for (const [uid, controller] of controllers) {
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
                pageState.jobs.set(candidate.uid, info.status === "queued" ? { status: "server_queued", position: info.position, message: `等待空闲名额 · 已等待 ${info.waitingSeconds} 秒` } : { status: "running", message: "已开始重登" });
                renderRows();
              }
            });
            pageState.candidates = pageState.candidates.map(item => item.uid === candidate.uid ? clearCandidateSecrets(item) : item);
            renderRows();
            if (response?.status === "challenge_required") response = await runChallenge(input, response, controller, generation);
            if (generation !== pageState.generation || controller.signal.aborted) return;
            if (!response?.credential) throw new Error("重登响应缺少完整 OAuth 凭据");
            const record = updateAccountFromCredential(candidate, response.credential);
            pageState.results.set(candidate.uid, {
              candidate: { email: input.email, accountId: input.accountId || "", authMode: missingLoginFields(input).mode },
              credential: response.credential,
              record
            });
            pageState.probeSelected.add(candidate.uid);
            pageState.candidates = pageState.candidates.map(item => item.uid === candidate.uid ? clearCandidateSecrets(item, { completed: true }) : item);
            pageState.jobs.set(candidate.uid, { status: "success", message: "新 OAuth JSON 已返回" });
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
            for (const field of ["password", "mfaSecret", "mfaCode", "mfaLookupCode", "emailCode", "inboxUrl"]) {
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
          concurrency: normalizeReloginConcurrency(pageState.concurrency),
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
          if (response?.status === "challenge_required") response = await runChallenge(reloginCandidate, response, controller, generation);
          return response;
        },
        onCredential: credential => {
          if (!isCurrent()) return;
          result.record = updateAccountFromCredential(result.candidate, credential);
          result.credential = credential;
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
      .filter(item => item.result?.credential && pageState.candidates.some(candidate => candidate.uid === item.candidate.uid));
    if (!selected.length) return;
    const model = elements.reloginProbeModel?.value || DEFAULT_PROBE_MODEL;
    if (!PROBE_MODELS.some(item => item.value === model)) return;
    const concurrency = normalizeReloginConcurrency(pageState.probeConcurrency);
    const confirmed = await dialogs.showProbeConfirmation({
      accountLabel:
        selected.length === 1
          ? selected[0].candidate.email
          : `${selected.length} 个已生成账号`,
      modelLabel: PROBE_MODELS.find(item => item.value === model)?.label || model,
      concurrencyLabel:
        concurrency === 2
          ? "并发测活 · 同时最多 2 个；人工验证依次处理"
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

  function cancelAccount(uid) {
    const controller = pageState.controllers.get(uid);
    if (!controller) return;
    controller.abort();
    pageState.controllers.delete(uid);
    if (dialogs.ownerUid === uid) {
      dialogs.closeEmailCodeDialog(null);
      dialogs.closePhoneDialog(null);
      dialogs.closeRecoveryDialog(null);
      dialogs.clearDialogOwner(uid);
    }
    pageState.jobs.set(uid, { status: "cancelled", message: "已取消此账号，其他账号继续" });
    renderRows();
  }

  function cancelAll() {
    pageState.generation += 1;
    cancelScheduledInput();
    for (const controller of pageState.controllers.values()) controller.abort();
    pageState.controllers.clear();
    dialogs.cancelAll();
    pageState.running = false;
    pageState.probing = false;
    operations.setReloginActive(false);
    renderRows();
  }

  function importCurrent() {
    if (mutationBlocked("读取当前账号")) return;
    const raw = accounts.records().map(record => record.raw).filter(Boolean);
    const parsed = parseReloginInput(JSON.stringify(raw), "当前账号", pageState.mode === AUTO_LOGIN_MODE ? {} : { authMode: pageState.mode });
    setCandidates(parsed.candidates, parsed.issues, { append: true });
    renderInput();
    navigate("relogin");
  }

  function openSecuritySettings() {
    if (!windowRef.open?.("https://chatgpt.com/#settings/Security", "_blank", "noopener,noreferrer")) {
      notify("浏览器拦截了新标签页，请允许弹窗后重试", "danger");
      return;
    }
    notify("已打开官方远端会话管理");
  }

  function openLogoutHelp() {
    if (!windowRef.open?.("https://help.openai.com/en/articles/9243857-how-do-i-log-out-of-all-of-my-devices", "_blank", "noopener,noreferrer")) {
      notify("浏览器拦截了新标签页，请允许弹窗后重试", "danger");
      return;
    }
    notify("已打开 OpenAI 官方会话退出说明");
  }

  function clear() {
    if (mutationBlocked("清空重登资料")) return;
    cancelScheduledInput();
    pageState.generation += 1;
    dialogs.cancelAll();
    pageState.candidates = [];
    pageState.issues = [];
    pageState.jobs.clear();
    pageState.results.clear();
    pageState.probeSelected.clear();
    pageState.inputCandidateUids.clear();
    pageState.inputIssues = [];
    pageState.exportFormat = NATIVE_OAUTH_FORMAT;
    pageState.mode = AUTO_LOGIN_MODE;
    pageState.concurrency = 1;
    pageState.probeConcurrency = 1;
    if (elements.reloginProbeModel) {
      elements.reloginProbeModel.value = DEFAULT_PROBE_MODEL;
    }
    if (elements.reloginInput) elements.reloginInput.value = "";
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
    lifecycle.listen(elements.startRelogin, "click", () => {
      cancelScheduledInput();
      runBatch(readyCandidates());
    });
    lifecycle.listen(elements.stopRelogin, "click", cancelAll);
    lifecycle.listen(elements.stopProbeRelogin, "click", cancelAll);
    lifecycle.listen(elements.reloginConcurrency, "change", event => {
      if (!busy()) {
        pageState.concurrency = normalizeReloginConcurrency(event.target.value);
        renderRows();
      }
    });
    lifecycle.listen(elements.reloginProbeConcurrency, "change", event => {
      if (!busy()) {
        pageState.probeConcurrency = normalizeReloginConcurrency(event.target.value);
        renderRows();
      }
    });
    lifecycle.listen(elements.reloginProbeSelectAll, "change", event => {
      if (busy()) return;
      pageState.probeSelected = event.target.checked
        ? new Set(pageState.candidates.filter(candidate => pageState.results.get(candidate.uid)?.credential).map(candidate => candidate.uid))
        : new Set();
      renderRows();
    });
    lifecycle.listen(elements.probeReloginSelected, "click", () => {
      runProbe(pageState.candidates.filter(candidate => pageState.probeSelected.has(candidate.uid)));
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
      else if (type === "fill-mfa" && !busy()) {
        const code = generateCandidateCode(candidate);
        if (!code) notify("无法从当前 2FA 密钥生成验证码", "danger");
        else {
          updateCandidateCode(candidate.uid, "mfaCode", code, true);
          notify("已填入当前 2FA 验证码");
        }
      } else if (type === "download") downloadResult(pageState.results.get(candidate.uid));
      else if (type === "probe" && !busy()) runProbe([candidate]);
      else if (
        type === "open-security-settings" &&
        pageState.results.has(candidate.uid)
      ) {
        dialogs.showLogoutDialog(candidate);
      }
      else if (type === "remove") removeCandidate(candidate.uid);
    });
    lifecycle.listen(elements.reloginRows, "change", event => {
      const checkbox = event.target.closest("[data-probe-select]");
      if (checkbox && !busy()) {
        if (checkbox.checked) pageState.probeSelected.add(checkbox.dataset.probeSelect);
        else pageState.probeSelected.delete(checkbox.dataset.probeSelect);
        renderRows();
        return;
      }
      const field = event.target.closest("[data-relogin-code-field]");
      if (field && !busy()) updateCandidateCode(field.dataset.uid, field.dataset.reloginCodeField, field.value, true);
    });
    lifecycle.listen(elements.reloginRows, "input", event => {
      const field = event.target.closest("[data-relogin-code-field]");
      if (!field || busy()) return;
      const value = String(field.value || "").replace(/\D/g, "").slice(0, 6);
      if (field.value !== value) field.value = value;
      updateCandidateCode(field.dataset.uid, field.dataset.reloginCodeField, value);
    });
    lifecycle.listen(elements.reloginExportFormat, "change", event => {
      pageState.exportFormat = event.target.value;
      renderRows();
    });
    lifecycle.listen(elements.downloadReloginResults, "click", downloadResults);
  }

  function dispose() {
    cancelScheduledInput();
    pageState.generation += 1;
    for (const controller of pageState.controllers.values()) controller.abort();
    pageState.controllers.clear();
    dialogs.dispose();
    operations.setReloginActive(false);
    lifecycle.dispose();
    mounted = false;
  }

  bind();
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
