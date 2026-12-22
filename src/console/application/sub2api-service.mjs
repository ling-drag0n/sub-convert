import crypto from "node:crypto";

import {
  getAutoRepairEligibility,
  isSub2ApiAccountInMonitoredGroups,
  normalizeSub2ApiConfig,
  sub2ApiAccountIdentity,
  sub2ApiAccountEmail,
} from "../domain/sub2api-config.mjs";
import { createSub2ApiClient, monitorBackendIdentity } from "../infrastructure/sub2api-client.mjs";
import { buildCodexImportRequest, parseCodexImportResult } from "../infrastructure/sub2api-import.mjs";
import { createIntegrationFetch } from "../infrastructure/integration-fetch.mjs";
import { appendJobLog, clearAutoRepairBlock, sanitizeJob } from "../domain/job-policy.mjs";
import { validateOAuthResult } from "../../oauth-result.mjs";
import { redactSensitive } from "../../redact.mjs";

/**
 * Sub2API 用例服务。
 *
 * 该服务只处理 Sub2API 的配置、上传和号池监控，不知道 HTTP 请求/响应。
 * 任务、持久化和本地授权结果分别通过窄端口注入，避免把控制台组合层重新
 * 变成万能上下文。
 */
export function createSub2ApiService({
  config = {},
  tasks,
  persistence,
  monitorStore,
  outcomes,
  runBackgroundNetwork,
  isClosing = () => false,
  fetchImpl,
  personalFetchImpl = createIntegrationFetch(),
  now = () => new Date().toISOString(),
  isEmail = defaultEmailValidator,
} = {}) {
  assertPort(tasks, "tasks", ["find", "resolve", "withLock", "relogin", "iterate"]);
  assertPort(persistence, "persistence", ["saveMetadata", "resultsCurrent"]);
  assertPort(monitorStore, "monitorStore", ["load", "save", "clear", "close"]);
  assertPort(outcomes, "outcomes", ["buildUploadPayload"]);
  if (typeof runBackgroundNetwork !== "function") {
    throw new TypeError("runBackgroundNetwork port requires a function");
  }

  const monitorIntervalMs = positiveDuration(config.monitorIntervalMs, 5 * 60_000);
  const autoRepairCooldownMs = nonNegativeDuration(config.autoRepairCooldownMs, 5 * 60_000);
  const closing = typeof isClosing === "function" ? isClosing : () => Boolean(isClosing);
  const client = createSub2ApiClient({ fetchImpl, isClosing: closing });
  const personalClient = createSub2ApiClient({ fetchImpl: personalFetchImpl, isClosing: closing });
  const clientFor = (source) => {
    if (source === "personal") return personalClient;
    if (source === "default") return client;
    throw inputError(400, "配置来源必须是 default 或 personal");
  };
  const autoRepairPromises = new Set();

  // 后台巡检的每一条远程请求独立经过准入；不要把整个巡检批次包成一个槽位。
  async function backgroundRequest(context, endpoint, options = {}) {
    assertMonitorContext(context);
    const result = await runBackgroundNetwork((signal) => {
      assertMonitorContext(context);
      return client.request(context.config, endpoint, {
        ...options,
        signal: signal ? AbortSignal.any([signal, context.signal]) : context.signal,
      });
    });
    assertMonitorContext(context);
    return result;
  }

  let monitorConfig = null;
  let monitorTimer = null;
  let monitorPromise = null;
  let configurationWrite = Promise.resolve();
  let initialized = false;
  let closed = false;
  let monitorController = new AbortController();
  const monitorState = {
    configurationId: null,
    configurationKey: null,
    running: false,
    lastCheckAt: null,
    nextCheckAt: null,
    lastError: null,
    lastResult: null,
  };

  function monitorContext() {
    return {
      config: monitorConfig,
      configurationId: monitorState.configurationId,
      signal: monitorController.signal,
    };
  }

  function assertMonitorContext(context) {
    if (closed || closing()) throw inputError(503, "服务正在关闭，已停止号池巡检");
    if (context.signal.aborted || !monitorConfig?.enabled
      || context.configurationId !== monitorState.configurationId) throw monitorConfigChanged();
  }

  async function initialize() {
    if (initialized) return status();
    initialized = true;
    try {
      const saved = await monitorStore.load();
      if (!saved) return status();
      monitorConfig = saved.enabled ? { ...normalizeSub2ApiConfig(saved.config), enabled: true } : null;
      monitorState.configurationId = saved.state?.configurationId || null;
      monitorState.configurationKey = saved.state?.configurationKey || null;
      monitorState.lastCheckAt = saved.state?.lastCheckAt || null;
      monitorState.lastError = saved.state?.lastError || null;
      monitorState.lastResult = saved.state?.lastResult && typeof saved.state.lastResult === "object"
        ? saved.state.lastResult
        : null;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        monitorState.lastError = `Sub2API 号池监控配置无法读取：${String(error?.message || error).slice(0, 180)}`;
      }
      monitorConfig = null;
    }
    return status();
  }

  function start() {
    schedule();
    return status();
  }

  async function close() {
    closed = true;
    monitorController.abort();
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    monitorState.nextCheckAt = null;
    await Promise.all([client.close(), personalClient.close()]);
    await Promise.allSettled([
      monitorPromise,
      configurationWrite,
      ...autoRepairPromises,
    ].filter(Boolean));
    await monitorStore.close();
  }

  async function optionsList(remoteConfig, signal, source, kind) {
    const path = kind === "groups" ? "/api/v1/admin/groups/all?platform=openai" : "/api/v1/admin/proxies/all";
    const payload = await clientFor(source).request(remoteConfig, path, { signal });
    const values = Array.isArray(payload) ? payload : payload?.code === 0 ? payload.data : null;
    if (!Array.isArray(values)) throw inputError(502, "Sub2API 返回的列表格式无效");
    return values.filter((item) => Number.isSafeInteger(item?.id) && item.id > 0).map((item) => ({
      id: item.id,
      name: String(item.name || `${kind === "groups" ? "号池" : "代理"} ${item.id}`),
      status: String(item.status || "active"),
      ...(kind === "proxies" && {
        protocol: String(item.protocol || ""),
        host: String(item.host || ""),
        port: Number(item.port || 0),
        ipAddress: String(item.ip_address || ""),
      }),
    }));
  }

  async function groups(remoteConfig, signal, source = "default") {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "请先完整配置 Sub2API 集成");
    return { groups: await optionsList(normalizeSub2ApiConfig(remoteConfig), signal, source, "groups") };
  }

  async function options(remoteConfig, signal, source = "default") {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "请先完整配置 Sub2API 集成");
    const normalized = normalizeSub2ApiConfig(remoteConfig);
    // 两项读取权限独立。等两条请求都收尾后再释放网络槽位。
    const [groups, proxies] = await Promise.allSettled([
      optionsList(normalized, signal, source, "groups"),
      optionsList(normalized, signal, source, "proxies"),
    ]);
    if (closed || closing()) throw inputError(503, "Sub2API 请求已因服务关闭而取消");
    signal?.throwIfAborted();
    if (groups.status === "rejected" && proxies.status === "rejected") {
      throw inputError(groups.reason.status, `号池列表：${groups.reason.message}；代理列表：${proxies.reason.message}`);
    }
    const errors = {};
    if (groups.status === "rejected") errors.groups = groups.reason.message;
    if (proxies.status === "rejected") errors.proxies = proxies.reason.message;
    return { groups: groups.value || [], proxies: proxies.value || [], ...(Object.keys(errors).length && { errors }) };
  }

  async function upload(selected, remoteConfig, signal, source = "default") {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "请先完整配置 Sub2API 集成");
    const normalized = normalizeSub2ApiConfig(remoteConfig);
    const downloadable = selected.filter((job) => job.resultSaved);
    if (downloadable.length === 0) throw inputError(409, "选中的任务里没有已完成的导入文件");

    // 首次异步读取前固定整批版本，避免读取前一项时后一项被替换。
    const entries = downloadable.map((job) => ({ job, resultOperationId: job.resultOperationId }));
    for (const entry of entries) {
      const { job } = entry;
      const { accounts } = await outcomes.buildUploadPayload([job]);
      const account = accounts?.[0];
      if (!Array.isArray(accounts) || accounts.length !== 1
        || sub2ApiAccountEmail(account, isEmail) !== String(job.email || "").trim().toLowerCase()
        || (job.workspaceId && sub2ApiAccountIdentity(account).workspaceId !== job.workspaceId)) {
        throw inputError(409, "导入文件与所选任务的账号或空间不一致，未提交本批任务");
      }
      entry.account = account;
    }
    if (!await persistence.resultsCurrent(downloadable)
      || entries.some(({ job, resultOperationId }) => job.deleted || !job.resultSaved || job.resultOperationId !== resultOperationId)) {
      throw inputError(409, "读取期间任务结果已变化，未提交本批任务");
    }
    const sensitiveValues = entries.flatMap(({ account }) => [
      account.credentials?.access_token, account.credentials?.refresh_token, account.credentials?.id_token,
    ]);
    const body = buildCodexImportRequest(entries.map((entry) => entry.account), normalized);
    const response = await clientFor(source).request(normalized, "/api/v1/admin/accounts/import/codex-session", {
      method: "POST",
      signal,
      sensitiveValues,
      headers: { "Idempotency-Key": `tosub2-upload-${crypto.randomUUID()}` },
      body: JSON.stringify(body),
    });
    const result = parseCodexImportResult(response, entries.length, [normalized.adminApiKey, ...sensitiveValues]);
    for (const item of result.items) item.jobId = entries[item.index - 1].job.id;
    if (source === "default") await saveUploadBindings(entries, result, normalized);
    return {
      selected: selected.length,
      uploaded: result.created + result.updated,
      skipped: selected.length - downloadable.length,
      groupIds: normalized.groupIds,
      result,
    };
  }

  function configure(options = {}) {
    const run = configurationWrite.then(() => applyConfiguration(options));
    configurationWrite = run.catch(() => {});
    return run;
  }

  async function applyConfiguration({ enabled, config: value } = {}) {
    if (closed || closing()) throw inputError(503, "控制台正在关闭");
    const nextConfig = enabled ? { ...normalizeSub2ApiConfig(value), enabled: true } : null;
    const key = crypto.createHash("sha256").update(JSON.stringify(nextConfig)).digest("hex");
    const sensitiveValues = [monitorConfig?.adminApiKey, nextConfig?.adminApiKey].filter(Boolean);
    const wasEnabled = monitorConfig?.enabled === true;
    const previousCheck = monitorPromise;
    // 切换期间先停旧环境；数据库写入确认前，任何入口都不应认为巡检已启用。
    monitorConfig = nextConfig ? { ...nextConfig, enabled: false } : null;
    schedule();
    monitorController.abort();
    monitorController = new AbortController();
    // 等旧轮完整收尾后再写候选，避免旧统计覆盖新的配置代次。
    await previousCheck?.catch(() => {});
    if (closed || closing()) throw inputError(503, "控制台正在关闭");
    const sameConfiguration = wasEnabled && key === monitorState.configurationKey;
    const nextState = {
      configurationId: sameConfiguration ? monitorState.configurationId : crypto.randomUUID(),
      configurationKey: key,
      lastCheckAt: sameConfiguration ? monitorState.lastCheckAt : null,
      lastResult: sameConfiguration ? monitorState.lastResult : null,
      lastError: null,
    };
    try {
      await persist(nextConfig, nextState);
    } catch (error) {
      const detail = repairError({}, error, sensitiveValues);
      monitorState.lastError = `巡检状态保存失败，巡检已暂停，请重新保存配置：${detail}`;
      throw Object.assign(new Error(monitorState.lastError, { cause: error }), {
        status: 503, code: "sub2api_monitor_config_failed",
      });
    }
    if (closed || closing()) throw inputError(503, "控制台正在关闭");
    monitorConfig = nextConfig;
    Object.assign(monitorState, nextState);
    schedule();
    return status();
  }

  async function check(trigger = "manual") {
    if (!monitorConfig?.enabled) throw inputError(409, "请先启用 Sub2API 号池监控");
    return runMonitor(trigger);
  }

  function status() {
    return {
      configured: Boolean(monitorConfig?.baseUrl && monitorConfig?.adminApiKey),
      enabled: Boolean(monitorConfig?.enabled),
      baseUrl: monitorConfig?.baseUrl || null,
      groupIds: monitorConfig?.groupIds || [],
      intervalMinutes: Math.max(1, Math.round(monitorIntervalMs / 60_000)),
      cooldownMinutes: Math.max(1, Math.round(autoRepairCooldownMs / 60_000)),
      running: monitorState.running,
      lastCheckAt: monitorState.lastCheckAt,
      nextCheckAt: monitorState.nextCheckAt,
      lastError: monitorState.lastError,
      lastResult: monitorState.lastResult,
    };
  }

  function finishSuccess(job) {
    const operationPromise = performSuccess(job);
    autoRepairPromises.add(operationPromise);
    void operationPromise.then(
      () => autoRepairPromises.delete(operationPromise),
      () => autoRepairPromises.delete(operationPromise),
    );
    return operationPromise;
  }

  async function performSuccess(job) {
    const operation = job.autoRepairOperation;
    if (!operation || closed || closing()) return 0;
    if (!isCurrentConfiguration(operation)) {
      await stopStaleWriteback(job, operation);
      return 0;
    }
    const context = monitorContext();
    let updated = 0;
    const sensitiveValues = [context.config.adminApiKey];
    try {
      assertRepairResult(job, operation, context);
      if (operation.phase === "authorizing") {
        operation.phase = "writeback";
        await persistence.saveMetadata(job);
      }
      let credentials;
      for (const target of [...operation.targets]) {
        assertRepairResult(job, operation, context);
        const binding = (job.sub2apiBindings || []).find((item) => (
          item.backend === operation.backend && item.accountId === target.accountId
          && item.workspaceId === operation.workspaceId && item.userId === operation.userId
        ));
        if (!binding) throw new Error("Sub2API 账号与授权空间的绑定已变化，请重新上传后巡检");
        const remoteAccount = await getAccount(context, target.accountId);
        assertRepairResult(job, operation, context);
        if (!remoteAccount || remoteAccount.platform !== "openai" || remoteAccount.type !== "oauth"
          || !isSub2ApiAccountInMonitoredGroups(remoteAccount, context.config.groupIds)) {
          operation.targets = operation.targets.filter((item) => item !== target);
          if (!remoteAccount) {
            job.sub2apiBindings = job.sub2apiBindings.filter((item) => item !== binding);
          }
          appendLog(job, `[monitor] Sub2API 账号 ${target.accountId} 已删除或移出巡检范围，已停止该项回写。\n`);
          await persistence.saveMetadata(job);
          continue;
        }
        const endpoint = `/api/v1/admin/accounts/${target.accountId}`;
        while (operation.targets.includes(target)) {
          assertRepairResult(job, operation, context);
          switch (target.stage) {
          case "credentials":
            if (!credentials) {
              const payload = await outcomes.buildUploadPayload([job]);
              const localAccount = payload.accounts.find((account) => {
                const identity = sub2ApiAccountIdentity(account);
                return sub2ApiAccountEmail(account, isEmail) === job.email.toLowerCase()
                  && identity.workspaceId === operation.workspaceId && identity.userId === operation.userId;
              });
              if (!localAccount) throw new Error("新授权结果与待修复账号的空间或用户身份不一致");
              const validated = validateOAuthResult(localAccount, {
                email: job.email, accountId: operation.workspaceId, requireComplete: true,
              });
              credentials = Object.fromEntries(["access_token", "refresh_token", "id_token"]
                .map((field) => [field, validated[field]]));
              sensitiveValues.push(...Object.values(credentials));
            }
            assertRepairResult(job, operation, context);
            await accountAction(context, target.accountId, endpoint, "PUT", { credentials });
            target.stage = "refresh";
            break;
          case "refresh":
            // 由远端刷新并持久化 OAuth expires_at；不是账号生命周期的顶层 expires_at。
            await accountAction(context, target.accountId, `${endpoint}/refresh`, "POST", {});
            target.stage = "recover";
            break;
          case "recover":
            await accountAction(context, target.accountId, `${endpoint}/clear-error`, "POST", {});
            target.stage = "schedule";
            break;
          case "schedule":
            await accountAction(context, target.accountId, `${endpoint}/schedulable`, "POST", { schedulable: true });
            operation.targets = operation.targets.filter((item) => item !== target);
            updated += 1;
            job.autoRepairLastSuccessAt = now();
            break;
          default:
            throw new Error("Sub2API 自动修复阶段无效，请重新上传后巡检");
          }
          // 每步确认后先保存，再执行下一步；重启绝不把本地旧 refresh_token 写回已刷新的账号。
          assertRepairResult(job, operation, context);
          touch(job);
          await persistence.saveMetadata(job);
        }
      }
      assertRepairResult(job, operation, context);
      job.autoRepairOperation = null;
      job.autoRepairLastError = null;
      clearAutoRepairBlock(job);
      appendLog(job, `[monitor] 已完成 Sub2API ${updated} 条指定账号的凭据更新、刷新和恢复调度。\n`);
      touch(job);
      await persistence.saveMetadata(job);
      return updated;
    } catch (error) {
      if (closed || closing()) return updated;
      if (error?.code === "monitor_config_changed" || context.signal.aborted) {
        await stopStaleWriteback(job, operation);
        return updated;
      }
      if (error?.code === "repair_operation_changed") {
        await discardOperation(job, operation, "巡检配置或任务操作已变化，已停止旧授权结果的自动回写");
        return updated;
      }
      job.autoRepairLastAttemptAt = now();
      job.autoRepairLastError = repairError(job, error, sensitiveValues);
      appendLog(job, `[monitor] Sub2API 更新未完成：${job.autoRepairLastError}。下次巡检从已保存阶段继续，不重复登录。\n`);
      touch(job);
      await persistence.saveMetadata(job);
      return updated;
    }
  }

  function isCurrentConfiguration(operation) {
    return monitorConfig?.enabled && operation.configurationId === monitorState.configurationId
      && operation.backend === monitorBackendIdentity(monitorConfig);
  }

  function assertRepairResult(job, operation, context) {
    assertMonitorContext(context);
    if (job.deleted || job.autoRepairOperation !== operation
      || operation.jobOperationId !== job.operationId
      || job.resultOperationId !== operation.jobOperationId
      || job.status !== "completed" || !job.resultSaved) {
      throw Object.assign(new Error("授权结果不属于当前自动修复操作"), { code: "repair_operation_changed" });
    }
  }

  async function accountAction(context, accountId, endpoint, method, body) {
    const payload = await backgroundRequest(context, endpoint, { method, body: JSON.stringify(body) });
    if (payload?.code !== 0 || payload.data?.id !== accountId) {
      throw new Error(`Sub2API 账号 ${accountId} 的操作响应无效，请核对远端实际状态`);
    }
  }

  async function discardOperation(job, operation, message) {
    if (job.autoRepairOperation !== operation) return;
    job.autoRepairOperation = null;
    job.autoRepairLastError = null;
    appendLog(job, `[monitor] ${message}。\n`);
    touch(job);
    await persistence.saveMetadata(job);
  }

  async function stopStaleWriteback(job, operation) {
    if (job.autoRepairOperation !== operation) return;
    if (hasAcceptedCredentials(operation)
      && operation.jobOperationId === job.operationId && job.resultOperationId === job.operationId) {
      // 已清错的账号可能已不在 error 列表中，保留后续阶段供新一轮重新验权，不能直接丢掉。
      job.autoRepairLastError = "巡检配置已变化，后续恢复阶段已暂停；下一轮按当前配置重新核对";
      appendLog(job, `[monitor] ${job.autoRepairLastError}。\n`);
      touch(job);
      await persistence.saveMetadata(job);
    } else {
      await discardOperation(job, operation, "巡检配置已变化，已停止旧授权结果的自动回写");
    }
  }

  async function saveUploadBindings(entries, result, remoteConfig) {
    const backend = monitorBackendIdentity(remoteConfig);
    const accepted = result.items.filter((item) => item.action === "created" || item.action === "updated");
    const counts = new Map();
    for (const { account_id } of accepted) counts.set(account_id, (counts.get(account_id) || 0) + 1);
    for (const item of accepted) {
      const { job, account, resultOperationId } = entries[item.index - 1];
      const identity = sub2ApiAccountIdentity(account);
      const warn = (message) => result.warnings.push({ index: item.index, source: "binding", message });
      if (counts.get(item.account_id) > 1) {
        warn("多个任务对应同一远端账号，未建立后台巡检绑定");
        continue;
      }
      if (!identity.workspaceId || !identity.userId) {
        warn("缺少明确的账号空间身份，未建立后台巡检绑定");
        continue;
      }
      try {
        await tasks.withLock(job.email, async () => {
          const [current] = await tasks.resolve([job.id]);
          if (current.id !== job.id || current.scope !== job.scope || current.email !== job.email
            || !current.resultSaved || current.resultOperationId !== resultOperationId
            || (current.workspaceId && current.workspaceId !== identity.workspaceId)) {
            warn("本地任务结果已变化，未建立后台巡检绑定");
            return;
          }
          const sub2apiBindings = [
            ...(current.sub2apiBindings || []).filter((binding) => (
              binding.backend !== backend || binding.accountId !== item.account_id
            )),
            { backend, accountId: item.account_id, ...identity },
          ];
          await persistence.saveMetadata({ ...current, sub2apiBindings });
          current.sub2apiBindings = sub2apiBindings;
        });
      } catch {
        // 远端写入已确认。本地保存的错误既不能覆盖回执，也不能向页面透传数据库信息。
        warn("远端已导入，本地巡检绑定保存未确认，请检查本地存储");
      }
    }
  }

  async function finishFailure(job) {
    if (!job.autoRepairOperation) return;
    const operation = job.autoRepairOperation;
    if (!isCurrentConfiguration(operation)) {
      await discardOperation(job, operation, "巡检配置已变化，已结束旧自动授权");
      return;
    }
    job.autoRepairOperation = null;
    job.autoRepairLastAttemptAt = now();
    job.autoRepairLastError = repairError(job,
      job.autoRepairBlockedReason || job.lastError || "自动重新登录并授权未完成",
      [monitorConfig.adminApiKey]);
    if (job.autoRepairBlocked) {
      appendLog(job, "[monitor] 自动授权确认账号已永久不可用，已停止后续巡检。\n");
    } else if (job.verificationFailure) {
      appendLog(job, "[monitor] 登录验证未完成，已暂停此任务的自动授权。请在官方登录页检查验证提示。\n");
    } else {
      appendLog(job, `[monitor] 本次自动授权未完成，${Math.max(1, Math.round(autoRepairCooldownMs / 60_000))} 分钟内不会重复启动。\n`);
    }
    touch(job);
    await persistence.saveMetadata(job);
  }

  function schedule() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    monitorState.nextCheckAt = null;
    if (closed || !monitorConfig?.enabled || closing()) return;
    monitorState.nextCheckAt = new Date(Date.now() + monitorIntervalMs).toISOString();
    monitorTimer = setInterval(() => {
      monitorState.nextCheckAt = new Date(Date.now() + monitorIntervalMs).toISOString();
      void runMonitor("scheduled").catch(() => {});
    }, monitorIntervalMs);
    monitorTimer.unref?.();
  }

  async function runMonitor(trigger) {
    if (closed || closing()) throw inputError(503, "服务正在关闭，已停止号池巡检");
    if (monitorPromise) return monitorPromise;
    const context = monitorContext();
    monitorPromise = (async () => {
      monitorState.running = true;
      monitorState.lastError = null;
      const summary = {
        trigger,
        checked: 0,
        matched: 0,
        started: 0,
        updated: 0,
        unbound: 0,
        deferred: 0,
        ineligible: 0,
        blocked: 0,
        busy: 0,
        cooldown: 0,
        outsideGroups: 0,
      };
      try {
        const bindings = await resumeAndIndexBindings(context, summary);
        const remoteAccounts = await listErrorAccounts(context);
        assertMonitorContext(context);
        summary.checked = remoteAccounts.length;
        const grouped = new Map();
        for (const account of remoteAccounts) {
          if (!isSub2ApiAccountInMonitoredGroups(account, context.config.groupIds)) {
            summary.outsideGroups += 1;
            continue;
          }
          const binding = bindings.get(Number(account.id));
          if (!binding) { summary.unbound += 1; continue; }
          if (!grouped.has(binding.jobId)) grouped.set(binding.jobId, []);
          grouped.get(binding.jobId).push(binding);
        }
        for (const targets of grouped.values()) {
          const { email, jobId } = targets[0];
          assertMonitorContext(context);
          await tasks.withLock(email, async () => {
            assertMonitorContext(context);
            const job = await tasks.find(email);
            if (!job || job.id !== jobId) { summary.unbound += targets.length; return; }
            const accounts = targets.filter((target) => (job.sub2apiBindings || []).some((binding) => (
              binding.backend === target.backend && binding.accountId === target.accountId
              && binding.workspaceId === target.workspaceId && binding.userId === target.userId
            )));
            summary.unbound += targets.length - accounts.length;
            if (!accounts.length) return;
            summary.matched += accounts.length;
            if (job.autoRepairBlocked) {
              summary.blocked += accounts.length;
              return;
            }
            if (isActiveJob(job) || job.autoRepairOperation) {
              summary.busy += accounts.length;
              return;
            }
            const eligibility = getAutoRepairEligibility(job);
            if (!eligibility.eligible
              || !(job.workspaces || []).some((item) => item.id === accounts[0].workspaceId)) {
              summary.ineligible += accounts.length;
              return;
            }
            if (isCoolingDown(job)) {
              summary.cooldown += accounts.length;
              return;
            }
            const selected = accounts.filter((item) => item.workspaceId === accounts[0].workspaceId
              && item.userId === accounts[0].userId);
            summary.deferred += accounts.length - selected.length;
            const operation = createAutoRepairOperation(context, selected);
            try {
              await tasks.relogin(job, { workspaceId: operation.workspaceId }, { autoRepair: operation });
            } catch (error) {
              job.autoRepairLastAttemptAt = now();
              job.autoRepairLastError = repairError(job, error, [context.config.adminApiKey]);
              summary.ineligible += selected.length;
              await persistence.saveMetadata(job);
              return;
            }
            assertMonitorContext(context);
            appendLog(job, `[monitor] 已为指定空间 ${operation.workspaceId} 的 ${selected.length} 条异常账号启动自动授权。\n`);
            await persistence.saveMetadata(job);
            summary.started += selected.length;
          });
        }
        assertMonitorContext(context);
        monitorState.lastCheckAt = now();
        monitorState.lastResult = summary;
        await persist();
        return summary;
      } catch (error) {
        if (context.signal.aborted || error?.code === "monitor_config_changed") {
          return { ...summary, stale: true };
        }
        monitorState.lastCheckAt = now();
        monitorState.lastError = repairError({}, error, [context.config.adminApiKey]);
        await persist().catch(() => {});
        throw error;
      } finally {
        monitorState.running = false;
      }
    })().finally(() => {
      monitorPromise = null;
    });
    return monitorPromise;
  }

  async function resumeAndIndexBindings(context, summary) {
    const backend = monitorBackendIdentity(context.config);
    const index = new Map();
    for await (const candidate of listJobs()) {
      assertMonitorContext(context);
      if (!candidate.autoRepairOperation && !candidate.sub2apiBindings?.length) continue;
      await tasks.withLock(candidate.email, async () => {
        assertMonitorContext(context);
        const job = await tasks.find(candidate.email);
        if (!job || job.id !== candidate.id) return;
        const operation = job.autoRepairOperation;
        if (operation) {
          if (!isCurrentConfiguration(operation) && operation.backend === backend
            && hasAcceptedCredentials(operation) && operation.jobOperationId === job.operationId
            && job.resultOperationId === job.operationId) {
            // 新轮次只能接管远端已收到凭据后的步骤，绝不重放旧配置下尚未提交的 Token。
            operation.targets = operation.targets.filter((target) => target.stage !== "credentials");
            operation.configurationId = context.configurationId;
            appendLog(job, "[monitor] 使用当前配置重新核对已写入凭据的账号，并续传后续阶段；不重复写入旧令牌。\n");
            await persistence.saveMetadata(job);
          }
          if (!isCurrentConfiguration(operation) || operation.jobOperationId !== job.operationId) {
            await discardOperation(job, operation, "旧巡检操作已失效，下一轮按当前绑定重新匹配");
          } else if (!isActiveJob(job)) {
            if (job.resultSaved && job.status === "completed"
              && job.resultOperationId === operation.jobOperationId) {
              if (!isCoolingDown(job)) {
                summary.updated += await finishSuccess(job);
              }
            } else {
              job.lastError ||= "服务重启或授权中断，本次自动修复没有生成新授权结果";
              await finishFailure(job);
            }
          }
        }
        assertMonitorContext(context);
        for (const binding of job.sub2apiBindings || []) {
          if (binding.backend !== backend || !binding.workspaceId || !binding.userId) continue;
          const existing = index.get(binding.accountId);
          // 不同本地任务声称拥有同一远端 ID 时，不猜测归属。
          index.set(binding.accountId, existing === null || existing && existing.jobId !== job.id
            ? null : { ...binding, email: job.email, jobId: job.id });
        }
      });
    }
    return index;
  }

  async function getAccount(context, accountId) {
    try {
      const payload = await backgroundRequest(context, `/api/v1/admin/accounts/${accountId}`);
      const account = payload?.data;
      if (payload?.code !== 0 || account?.id !== accountId) {
        throw new Error(`Sub2API 账号 ${accountId} 返回数据不完整`);
      }
      return account;
    } catch (error) {
      if (error?.remoteStatus === 404) return null;
      throw error;
    }
  }

  async function listErrorAccounts(context) {
    const accounts = new Map();
    let page = 1;
    let pages = 1;
    do {
      const query = new URLSearchParams({
        page: String(page),
        page_size: "100",
        platform: "openai",
        type: "oauth",
        status: "error",
      });
      const payload = await backgroundRequest(context, `/api/v1/admin/accounts?${query}`);
      const data = payload?.data;
      if (payload?.code !== 0 || !Array.isArray(data?.items)
        || !Number.isSafeInteger(data.total) || data.total < 0
        || data.page !== page || !Number.isSafeInteger(data.page_size)
        || data.page_size < 1 || data.page_size > 100 || data.items.length > data.page_size) {
        throw new Error("Sub2API 异常账号分页响应无效");
      }
      for (const account of data.items.filter((account) => (
        account
        && account.platform === "openai" && account.type === "oauth"
        && account.status === "error"
        && Number.isSafeInteger(account.id) && account.id > 0
      ))) accounts.set(account.id, account);
      pages = Math.max(1, Math.ceil(data.total / data.page_size));
      page += 1;
    } while (page <= pages);
    return [...accounts.values()];
  }

  async function persist(value = monitorConfig, state = monitorState) {
    const payload = {
      version: 1,
      enabled: Boolean(value?.enabled),
      config: value,
      state: {
        configurationId: state.configurationId,
        configurationKey: state.configurationKey,
        lastCheckAt: state.lastCheckAt,
        lastError: state.lastError,
        lastResult: state.lastResult,
      },
      updatedAt: now(),
    };
    await monitorStore.save(payload);
  }

  async function* listJobs() {
    yield* tasks.iterate();
  }

  function isCoolingDown(job) {
    if (!job?.autoRepairLastAttemptAt || autoRepairCooldownMs <= 0) return false;
    return Date.now() - new Date(job.autoRepairLastAttemptAt).getTime() < autoRepairCooldownMs;
  }

  return Object.freeze({
    initialize,
    start,
    close,
    groups,
    options,
    upload,
    configure,
    status,
    check,
    finishSuccess,
    finishFailure,
  });

  function createAutoRepairOperation(context, accounts) {
    return {
      id: crypto.randomUUID(),
      configurationId: context.configurationId,
      backend: monitorBackendIdentity(context.config),
      workspaceId: accounts[0].workspaceId,
      userId: accounts[0].userId,
      phase: "authorizing",
      targets: [...new Set(accounts.map((account) => account.accountId))]
        .map((accountId) => ({ accountId, stage: "credentials" })),
      startedAt: now(),
    };
  }

  function appendLog(job, text) {
    appendJobLog(job, text);
  }

  function touch(job) {
    job.updatedAt = now();
  }

}

function assertPort(value, name, methods) {
  if (!value || methods.some((method) => typeof value[method] !== "function")) {
    throw new TypeError(`${name} port requires ${methods.join(", ")}`);
  }
}

function positiveDuration(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1_000 ? number : fallback;
}

function nonNegativeDuration(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function isActiveJob(job) {
  return !["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job?.status);
}

function defaultEmailValidator(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));
}

function inputError(status, message) {
  return Object.assign(new Error(message), { status });
}

function repairError(job, error, sensitiveValues) {
  return sanitizeJob(job, redactSensitive(String(error?.message || error), { sensitiveValues })).slice(0, 500);
}

function hasAcceptedCredentials(operation) {
  return operation.phase === "writeback" && Array.isArray(operation.targets)
    && operation.targets.some((target) => ["refresh", "recover", "schedule"].includes(target.stage));
}

function monitorConfigChanged() {
  return Object.assign(new Error("Sub2API 监控配置已变化，已停止旧配置下的回写"), {
    code: "monitor_config_changed",
  });
}
