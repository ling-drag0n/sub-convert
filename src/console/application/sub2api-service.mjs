import crypto from "node:crypto";

import {
  getAutoRepairEligibility,
  isSub2ApiAccountInMonitoredGroups,
  monitorBackendIdentity,
  normalizeSub2ApiConfig,
  sub2ApiAccountEmail,
} from "../domain/sub2api-config.mjs";
import { createSub2ApiClient } from "../infrastructure/sub2api-client.mjs";
import { appendJobLog, clearAutoRepairBlock } from "../domain/job-policy.mjs";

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
  now = () => new Date().toISOString(),
  isEmail = defaultEmailValidator,
} = {}) {
  assertPort(tasks, "tasks", ["find", "resolve", "withLock", "relogin"]);
  assertPort(persistence, "persistence", ["saveMetadata"]);
  assertPort(monitorStore, "monitorStore", ["load", "save", "clear", "close"]);
  assertPort(outcomes, "outcomes", ["buildUploadPayload"]);
  if (typeof runBackgroundNetwork !== "function") {
    throw new TypeError("runBackgroundNetwork port requires a function");
  }

  const monitorIntervalMs = positiveDuration(config.monitorIntervalMs, 5 * 60_000);
  const autoRepairCooldownMs = nonNegativeDuration(config.autoRepairCooldownMs, 5 * 60_000);
  const closing = typeof isClosing === "function" ? isClosing : () => Boolean(isClosing);
  const client = createSub2ApiClient({ fetchImpl, isClosing: closing });
  const autoRepairPromises = new Set();

  // 后台巡检的每一条远程请求独立经过准入；不要把整个巡检批次包成一个槽位。
  function backgroundRequest(remoteConfig, endpoint, options = {}) {
    return runBackgroundNetwork((signal) => client.request(remoteConfig, endpoint, {
      ...options,
      signal,
    }));
  }

  let monitorConfig = null;
  let monitorTimer = null;
  let monitorPromise = null;
  let initialized = false;
  let closed = false;
  const monitorState = {
    running: false,
    lastCheckAt: null,
    nextCheckAt: null,
    lastError: null,
    lastResult: null,
  };

  async function initialize() {
    if (initialized) return status();
    initialized = true;
    try {
      const saved = await monitorStore.load();
      if (!saved) return status();
      const normalized = normalizeSub2ApiConfig(saved.config);
      monitorConfig = { ...normalized, enabled: saved.enabled === true };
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
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    monitorState.nextCheckAt = null;
    await client.close();
    await Promise.allSettled([
      monitorPromise,
      ...autoRepairPromises,
    ].filter(Boolean));
    await monitorStore.close();
  }

  async function groups(remoteConfig, signal) {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "管理员尚未完整配置 Sub2API 集成");
    const payload = await client.request(normalizeSub2ApiConfig(remoteConfig), "/api/v1/admin/groups/all?platform=openai", { signal });
    const values = asArray(payload);
    return {
      groups: values
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({
          id: Number(group.id),
          name: String(group.name || `号池 ${group.id}`),
          status: String(group.status || "active"),
        })),
    };
  }

  async function options(remoteConfig, signal) {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "管理员尚未完整配置 Sub2API 集成");
    const normalized = normalizeSub2ApiConfig(remoteConfig);
    const [groupPayload, proxyPayload] = await Promise.all([
      client.request(normalized, "/api/v1/admin/groups/all?platform=openai", { signal }),
      client.request(normalized, "/api/v1/admin/proxies/all", { signal }),
    ]);
    return {
      groups: asArray(groupPayload)
        .filter((group) => group && Number.isInteger(Number(group.id)))
        .map((group) => ({
          id: Number(group.id),
          name: String(group.name || `号池 ${group.id}`),
          status: String(group.status || "active"),
        })),
      proxies: asArray(proxyPayload)
        .filter((proxy) => proxy && Number.isInteger(Number(proxy.id)))
        .map((proxy) => ({
          id: Number(proxy.id),
          name: String(proxy.name || `代理 ${proxy.id}`),
          protocol: String(proxy.protocol || ""),
          host: String(proxy.host || ""),
          port: Number(proxy.port || 0),
          ipAddress: String(proxy.ip_address || ""),
          status: String(proxy.status || "active"),
        })),
    };
  }

  async function upload(ids, remoteConfig, selectedJobs, signal) {
    if (!remoteConfig?.baseUrl || !remoteConfig?.adminApiKey) throw inputError(409, "管理员尚未完整配置 Sub2API 集成");
    const normalized = normalizeSub2ApiConfig(remoteConfig);
    const selected = selectedJobs || await resolveJobs(ids);
    const downloadable = selected.filter((job) => job.resultSaved);
    if (downloadable.length === 0) throw inputError(409, "选中的任务里没有已完成的导入文件");

    const payload = await outcomes.buildUploadPayload(downloadable);
    const accounts = payload.accounts.map((account) => {
      const { proxy_key: _proxyKey, ...accountData } = account;
      const credentials = { ...(account.credentials || {}) };
      const extra = {
        ...(account.extra && typeof account.extra === "object" ? account.extra : {}),
        codex_fingerprint_mode: normalized.codexFingerprintMode,
      };
      if (normalized.modelWhitelist.length) {
        credentials.model_mapping = Object.fromEntries(
          normalized.modelWhitelist.map((model) => [model, model]),
        );
      }
      return {
        ...accountData,
        credentials,
        extra,
        status: "active",
        schedulable: true,
        group_ids: normalized.groupIds.length ? normalized.groupIds : (account.group_ids || []),
        ...(normalized.proxyId ? { proxy_id: normalized.proxyId } : {}),
        ...(normalized.concurrency !== null ? { concurrency: normalized.concurrency } : {}),
        ...(normalized.loadFactor !== null ? { load_factor: normalized.loadFactor } : {}),
        ...(normalized.priority !== null ? { priority: normalized.priority } : {}),
      };
    });
    const result = await client.request(normalized, "/api/v1/admin/accounts/batch", {
      method: "POST",
      signal,
      headers: { "Idempotency-Key": `tosub2-upload-${crypto.randomUUID()}` },
      body: JSON.stringify({ accounts }),
    });
    return {
      selected: selected.length,
      uploaded: downloadable.length,
      skipped: selected.length - downloadable.length,
      groupIds: normalized.groupIds,
      result,
    };
  }

  async function configure({ enabled, config: value } = {}) {
    if (closed || closing()) throw inputError(503, "控制台正在关闭");
    monitorConfig = enabled ? { ...normalizeSub2ApiConfig(value), enabled: true } : null;
    monitorState.lastError = null;
    await persist();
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
    if (!operation) return false;
    job.autoRepairPendingAccountIds = [...new Set(operation.accountIds)];
    job.autoRepairPendingBackend = operation.backend;
    try {
      const payload = await outcomes.buildUploadPayload([job]);
      const localAccount = payload.accounts.find((account) => (
        sub2ApiAccountEmail(account, isEmail) === String(job.email || "").toLowerCase()
      )) || payload.accounts[0];
      if (!localAccount?.credentials) throw new Error("新授权文件中没有可更新的账号凭据");

      const pendingIds = new Set(job.autoRepairPendingAccountIds);
      for (const remoteAccount of operation.accounts) {
        const accountId = Number(remoteAccount.id);
        if (!Number.isSafeInteger(accountId) || accountId <= 0) continue;
        const credentials = {
          ...(remoteAccount.credentials && typeof remoteAccount.credentials === "object"
            ? remoteAccount.credentials
            : {}),
          ...localAccount.credentials,
        };
        const extra = {
          ...(remoteAccount.extra && typeof remoteAccount.extra === "object" ? remoteAccount.extra : {}),
          codex_fingerprint_mode: operation.config.codexFingerprintMode,
        };
        await backgroundRequest(operation.config, `/api/v1/admin/accounts/${accountId}`, {
          method: "PUT",
          body: JSON.stringify({ credentials, extra }),
        });
        await backgroundRequest(operation.config, `/api/v1/admin/accounts/${accountId}/clear-error`, {
          method: "POST",
          body: "{}",
        });
        await backgroundRequest(operation.config, `/api/v1/admin/accounts/${accountId}/schedulable`, {
          method: "POST",
          body: JSON.stringify({ schedulable: true }),
        });
        pendingIds.delete(accountId);
        job.autoRepairPendingAccountIds = [...pendingIds];
      }

      job.autoRepairLastSuccessAt = now();
      job.autoRepairLastError = null;
      job.autoRepairPendingAccountIds = [];
      job.autoRepairPendingBackend = null;
      job.autoRepairOperation = null;
      clearAutoRepairBlock(job);
      appendLog(job, `[monitor] 已用新授权覆盖更新 Sub2API 中的 ${operation.accountIds.length} 条账号记录。\n`);
      touch(job);
      await persistence.saveMetadata(job);
      return true;
    } catch (error) {
      job.autoRepairLastAttemptAt = now();
      job.autoRepairLastError = String(error?.message || error).slice(0, 500);
      job.autoRepairOperation = null;
      appendLog(job, `[monitor] 新授权已生成，但更新 Sub2API 失败：${job.autoRepairLastError}。下次巡检会优先重传，不会重复登录。\n`);
      touch(job);
      await persistence.saveMetadata(job);
      return false;
    }
  }

  async function finishFailure(job) {
    if (!job.autoRepairOperation) return;
    const operation = job.autoRepairOperation;
    job.autoRepairOperation = null;
    job.autoRepairLastAttemptAt = now();
    job.autoRepairLastError = job.autoRepairBlockedReason || job.lastError || "自动重新登录并授权未完成";
    appendLog(job, job.autoRepairBlocked
      ? "[monitor] 自动授权确认账号已永久不可用，已停止后续巡检。\n"
      : `[monitor] 本次自动授权未完成，${Math.max(1, Math.round(autoRepairCooldownMs / 60_000))} 分钟内不会重复启动。\n`);
    if (!job.autoRepairBlocked) {
      job.autoRepairPendingAccountIds = [];
      job.autoRepairPendingBackend = operation.backend;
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
    const snapshot = { ...monitorConfig, groupIds: [...monitorConfig.groupIds] };
    monitorPromise = (async () => {
      monitorState.running = true;
      monitorState.lastError = null;
      const summary = {
        trigger,
        checked: 0,
        matched: 0,
        started: 0,
        updated: 0,
        missingTask: 0,
        ineligible: 0,
        blocked: 0,
        busy: 0,
        cooldown: 0,
        outsideGroups: 0,
        missingEmail: 0,
      };
      try {
        await retryPendingUploads(snapshot, summary);
        if (closing()) throw inputError(503, "服务正在关闭，已停止号池巡检");
        const remoteAccounts = await listErrorAccounts(snapshot);
        summary.checked = remoteAccounts.length;
        const grouped = groupAccounts(remoteAccounts, snapshot.groupIds, summary);
        for (const [email, accounts] of grouped) {
          await tasks.withLock(email, async () => {
            const job = await tasks.find(email);
            if (!job) {
              summary.missingTask += accounts.length;
              return;
            }
            summary.matched += accounts.length;
            if (job.autoRepairBlocked) {
              summary.blocked += accounts.length;
              return;
            }
            if (isActiveJob(job) || job.autoRepairOperation) {
              summary.busy += accounts.length;
              return;
            }
            if (isCoolingDown(job)) {
              summary.cooldown += accounts.length;
              return;
            }
            const eligibility = getAutoRepairEligibility(job);
            if (!eligibility.eligible) {
              summary.ineligible += accounts.length;
              return;
            }
            const operation = createAutoRepairOperation(snapshot, accounts);
            await tasks.relogin(job, {}, { autoRepair: operation });
            appendLog(job, `[monitor] Sub2API 号池发现 ${accounts.length} 条异常记录，已自动加入重新登录并授权队列。\n`);
            await persistence.saveMetadata(job);
            summary.started += accounts.length;
          });
        }
        monitorState.lastCheckAt = now();
        monitorState.lastResult = summary;
        await persist();
        return summary;
      } catch (error) {
        monitorState.lastCheckAt = now();
        monitorState.lastError = String(error?.message || error).slice(0, 500);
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

  async function retryPendingUploads(remoteConfig, summary) {
    const backend = monitorBackendIdentity(remoteConfig);
    for await (const candidate of listJobs()) {
      await tasks.withLock(candidate.email, async () => {
        const job = await tasks.find(candidate.email);
        const pendingIds = [...new Set(job?.autoRepairPendingAccountIds || [])]
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0);
        if (
          !job
          || pendingIds.length === 0
          || job.autoRepairPendingBackend !== backend
          || !job.resultSaved
          || job.status !== "completed"
          || job.autoRepairOperation
          || isCoolingDown(job)
        ) return;

        const accounts = [];
        const missingIds = [];
        try {
          for (const accountId of pendingIds) {
            const account = await getAccount(remoteConfig, accountId);
            if (account) accounts.push(account);
            else missingIds.push(accountId);
          }
        } catch (error) {
          job.autoRepairLastAttemptAt = now();
          job.autoRepairLastError = String(error?.message || error).slice(0, 500);
          appendLog(job, `[monitor] 读取待重传的 Sub2API 账号失败：${job.autoRepairLastError}。\n`);
          touch(job);
          await persistence.saveMetadata(job);
          return;
        }

        if (missingIds.length) {
          const missing = new Set(missingIds);
          job.autoRepairPendingAccountIds = pendingIds.filter((id) => !missing.has(id));
          appendLog(job, `[monitor] ${missingIds.length} 条待重传账号已从 Sub2API 删除，已停止重试。\n`);
        }
        if (!accounts.length) {
          job.autoRepairPendingBackend = null;
          job.autoRepairLastError = null;
          touch(job);
          await persistence.saveMetadata(job);
          return;
        }
        job.autoRepairOperation = createAutoRepairOperation(remoteConfig, accounts);
        job.autoRepairLastAttemptAt = now();
        appendLog(job, `[monitor] 正在重传 ${accounts.length} 条上次未完成的 Sub2API 更新，不重复登录。\n`);
        if (await finishSuccess(job)) summary.updated += accounts.length;
      });
    }
  }

  async function getAccount(remoteConfig, accountId) {
    try {
      const payload = await backgroundRequest(remoteConfig, `/api/v1/admin/accounts/${accountId}`);
      const account = payload?.data && typeof payload.data === "object" ? payload.data : payload;
      if (!account || Number(account.id) !== Number(accountId)) {
        throw new Error(`Sub2API 账号 ${accountId} 返回数据不完整`);
      }
      return account;
    } catch (error) {
      if (error?.remoteStatus === 404) return null;
      throw error;
    }
  }

  async function listErrorAccounts(remoteConfig) {
    const accounts = [];
    let page = 1;
    let pages = 1;
    do {
      const query = new URLSearchParams({
        page: String(page),
        page_size: "100",
        platform: "openai",
        status: "error",
      });
      const payload = await backgroundRequest(remoteConfig, `/api/v1/admin/accounts?${query}`);
      const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
      const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
      accounts.push(...items.filter((account) => (
        account
        && String(account.platform || "openai") === "openai"
        && String(account.status || "error") === "error"
      )));
      const reportedPages = Number(data?.pages);
      pages = Number.isSafeInteger(reportedPages) && reportedPages > 0
        ? reportedPages
        : items.length >= 100 ? page + 1 : page;
      page += 1;
    } while (page <= pages && page <= 1_000);
    return accounts;
  }

  async function persist() {
    if (!monitorConfig) {
      await monitorStore.clear();
      return;
    }
    const payload = {
      version: 1,
      enabled: Boolean(monitorConfig.enabled),
      config: monitorConfig,
      state: {
        lastCheckAt: monitorState.lastCheckAt,
        lastError: monitorState.lastError,
        lastResult: monitorState.lastResult,
      },
      updatedAt: now(),
    };
    await monitorStore.save(payload);
  }

  async function resolveJobs(ids) {
    const jobs = await tasks.resolve(ids);
    if (!Array.isArray(jobs) || jobs.length === 0) throw inputError(400, "请选择至少一个任务");
    return jobs;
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

  function createAutoRepairOperation(remoteConfig, accounts) {
    const validAccounts = accounts.filter((account) => {
      const id = Number(account?.id);
      return Number.isSafeInteger(id) && id > 0;
    });
    return {
      accountIds: validAccounts.map((account) => Number(account.id)),
      accounts: validAccounts,
      backend: monitorBackendIdentity(remoteConfig),
      config: remoteConfig,
      startedAt: now(),
    };
  }

  function groupAccounts(accounts, groupIds, summary) {
    const grouped = new Map();
    for (const account of accounts) {
      if (!isSub2ApiAccountInMonitoredGroups(account, groupIds)) {
        summary.outsideGroups += 1;
        continue;
      }
      const email = sub2ApiAccountEmail(account, isEmail);
      if (!email) {
        summary.missingEmail += 1;
        continue;
      }
      if (!grouped.has(email)) grouped.set(email, []);
      grouped.get(email).push(account);
    }
    return grouped;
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

function asArray(payload) {
  return Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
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
