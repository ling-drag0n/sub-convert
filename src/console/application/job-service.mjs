import crypto from "node:crypto";
import path from "node:path";
import { createJobFactory } from "./job-factory.mjs";
import { createJobQueue } from "./job-queue.mjs";
import { createJobCommands } from "./job-commands.mjs";
import { createAuxiliaryJobs } from "./auxiliary-jobs.mjs";
import { createJobExecution } from "./job-execution.mjs";
import {
  beginAuthorizationAutomationAttempt, canAddPassword, canForceRelogin, canSetupTotp,
  httpError, isActive, newSmsState, normalizeProxyUrl, sanitizeJob,
} from "../domain/job-policy.mjs";
import { occupiesActiveSlot, isTerminalStatus, touchJob } from "../domain/job-state.mjs";
import { publicJob } from "../domain/job-view.mjs";
import { moduleForMode } from "../../../shared/access-contract.mjs";
import { isEmail } from "./input-parser.mjs";
import { resolveAuthorizationProxyPool } from "../../../shared/proxy-pool.mjs";
import { createIntegrationSettings } from "./integration-settings.mjs";
import { validMailUrl } from "../domain/mail-config.mjs";
import { assertJobMailIntegration } from "../domain/integration-policy.mjs";
import { normalizeAuthorizationMode } from "../../../shared/authorization-mode.mjs";
import { selectOAuthWorkspace } from "../../oauth-workspaces.mjs";
import { normalizePromotionFilters } from "../../../shared/promotion-contract.mjs";
import {
  ADMIN_JOB_BATCH_ACTIONS, MAX_ADMIN_SELECTION, normalizeAdminJobQuery,
} from "../../../shared/admin-query.mjs";

// 工作区边界在应用用例内执行；HTTP、Studio 与后台巡检不各维护一套过滤逻辑。
export function createJobService({
  jobs, locks, config, repository, persistence, input, mail, sms, runner, access,
  fingerprints, networkCount = () => 0, isClosing, onSuccess, onFailure,
  getProtocolCapacity,
  integrations = createIntegrationSettings({ getSettings: () => access.getSettings() }),
}) {
  if (!fingerprints || typeof fingerprints.select !== "function") {
    throw new TypeError("job service requires fingerprint profile selector");
  }
  let paused = true;
  let sweepTimer;
  let sweepFlight;
  let closePromise;
  const pending = new Set();
  const queueReservations = new Map();
  const withLock = (email, operation) => {
    const promise = locks.run(email, operation);
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const enqueue = (job, mode, prompt) => queue.enqueue(job, mode, prompt);
  const schedule = () => queue.schedule();
  const auxiliary = createAuxiliaryJobs({
    persistence,
    input,
    mail,
    sms,
    enqueue,
    resetRun: (job, options) => commands.resetRun(job, options),
  });
  const commands = createJobCommands({
    persistence, input, mail, sms, auxiliary, enqueue, withLock,
    assertAuthorization: (job) => access.checkScope(job.scope, "authorization"),
    stopExecution: (job) => execution.stop(job),
  });
  const execution = createJobExecution({
    config, persistence, mail, sms, auxiliary, runner, withLock, enqueue, schedule,
    commands,
    selectFingerprintProfile: (options = {}) => fingerprints.select(options),
    getProxyPool: (job) => resolveAuthorizationProxyPool(job.proxyUrl, access.getSettings().integrations),
    onSuccess, onFailure, isClosing,
    assertRunAllowed: (job, mode) => {
      assertJobMailIntegration(job);
      return access.checkScope(job.scope, moduleForMode(mode));
    },
  });
  const queue = createJobQueue({
    jobs, getLimits: () => access.getSettings().limits, networkCount, getProtocolCapacity,
    checkScope: (scope, module) => access.checkScope(scope, module),
    isActive, occupiesActiveSlot, saveJobMetadata: persistence.saveMetadata,
    prepareAndLaunchJob: execution.prepare,
    shouldPause: () => paused || isClosing(),
  });
  const factory = createJobFactory({
    jobs, outputRoot: config.outputRoot, jobRepository: repository,
    fileNames: {
      loginCheckpoint: "login-checkpoint.json", totpSetupResult: "totp-setup-result.json",
      passwordAddResult: "password-add-result.json",
    },
    normalizeLoginCredentials: input.normalizeLoginCredentials,
    persistNewJob: persistence.insert,
    removePersistedJob: async (job) => persistence.remove([job.id], job.scope),
    newSmsState, beginAuthorizationAutomationAttempt,
    scheduleQueuedJobs: schedule, isClosing,
  });

  function assertOpen() {
    if (isClosing()) throw httpError(503, "控制台正在关闭");
  }
  function scopeOf(principal, global = false) {
    if (!principal?.scope) throw httpError(401, "请先验证工作区身份");
    if (global) {
      access.requireAdmin(principal);
      return "*";
    }
    return principal.scope;
  }
  function assertOwn(job, principal) {
    scopeOf(principal);
    if (!job || job.deleted || job.pendingCreation
      || (job.scope !== principal.scope && principal.kind !== "admin")) {
      throw httpError(404, "任务不存在");
    }
    return job;
  }
  async function get(id, principal) {
    const scope = scopeOf(principal);
    const cached = jobs.get(String(id));
    return assertOwn(cached || await persistence.get(String(id), principal.kind === "admin" ? "*" : scope), principal);
  }
  async function find(email, principal) {
    const scope = scopeOf(principal);
    const key = String(email || "").toLowerCase();
    const cached = [...jobs.values()].find((job) => !job.deleted && !job.pendingCreation
      && job.scope === scope && job.email.toLowerCase() === key);
    return cached || await persistence.find(key, scope);
  }
  async function resolve(ids, principal) {
    scopeOf(principal);
    if (!Array.isArray(ids) || !ids.length) throw httpError(400, "请至少选择一条任务");
    const unique = [...new Set(ids.map(String))];
    if (unique.length > 500) throw httpError(400, "一次最多操作 500 条任务");
    return mapBounded(unique, (id) => get(id, principal));
  }
  async function resolveForUpload(ids, principal) {
    const selected = await resolve(ids, principal);
    // 管理员可以在后台查看其他工作区，但对外发送只允许使用当前工作区的结果。
    if (selected.some((job) => job.scope !== principal.scope)) throw httpError(404, "任务不存在");
    return selected;
  }
  function present(job) {
    const position = job.status !== "queued" ? 0 : [...jobs.values()]
      .filter((item) => item.status === "queued" && item.scope === job.scope && !item.deleted && !item.pendingCreation)
      .sort((left, right) => String(left.queuedAt || left.createdAt).localeCompare(String(right.queuedAt || right.createdAt)))
      .findIndex((item) => item.id === job.id) + 1;
    return publicJob(job, position);
  }
  async function query(page, emails, principal, global = false, options = {}) {
    assertOpen();
    const result = await persistence.query(
      scopeOf(principal, global), page, emails ? normalizeEmails(emails) : null, options,
    );
    return { ...result, jobs: result.jobs.map((job) => jobs.has(job.id) ? present(jobs.get(job.id)) : job) };
  }
  function queryWorkspace({ page, emails, search = "", sortBy, sortDir, ...filters }, principal) {
    if (typeof search !== "string" || search.length > 254 || search.includes("\0")) {
      throw httpError(400, "邮箱搜索格式错误");
    }
    // 工作区查询只接收展示参数，作用域始终从当前身份获取。
    const filter = Array.isArray(emails) && !emails.length ? null : emails;
    return query(page, filter, principal, false, {
      search: search.trim().toLowerCase(), sortBy, sortDir, includePromotionOptions: true,
      ...normalizePromotionFilters(filters),
    });
  }
  function queryAdmin(input, principal) {
    access.requireAdmin(principal);
    const options = normalizeAdminJobQuery(input);
    return query(options.page, options.email ? [options.email] : null, principal, true, options);
  }
  function selection(cursor, emails, principal, global = false, options = {}) {
    assertOpen();
    return persistence.selection(scopeOf(principal, global), cursor, emails ? normalizeEmails(emails) : null,
      normalizePromotionFilters(options));
  }
  function checkCapacity(principal) {
    const { limits } = access.getSettings();
    const queued = [...jobs.values()].filter((job) => !job.deleted && !job.pendingCreation && job.status === "queued");
    const own = queued.filter((job) => job.scope === principal.scope).length;
    const ownLimit = principal.kind === "guest" ? limits.guestQueue : limits.keyQueue;
    const reserved = [...queueReservations.values()].reduce((sum, value) => sum + value, 0);
    if (queued.length + reserved >= limits.queue || own + (queueReservations.get(principal.scope) || 0) >= ownLimit) {
      throw Object.assign(httpError(429, "任务队列已满，请稍后重试"), { retryAfter: 2 });
    }
  }
  async function reserveQueue(principal, operation) {
    checkCapacity(principal);
    queueReservations.set(principal.scope, (queueReservations.get(principal.scope) || 0) + 1);
    try { return await operation(); }
    finally {
      const remaining = queueReservations.get(principal.scope) - 1;
      if (remaining) queueReservations.set(principal.scope, remaining);
      else queueReservations.delete(principal.scope);
    }
  }
  async function create(body, principal, selectedMail) {
    assertOpen();
    access.require(principal, "authorization");
    const mailIntegration = selectedMail || integrations.mail(body.integrations?.mail, principal);
    const email = String(body.email || "").trim().toLowerCase();
    const hasAuthorizationMode = Object.hasOwn(body, "authorizationMode")
      || Object.hasOwn(body, "authorization_mode");
    const requestedAuthorizationMode = hasAuthorizationMode
      ? normalizeAuthorizationMode(body.authorizationMode ?? body.authorization_mode)
      : null;
    const authorizationMode = requestedAuthorizationMode || "oauth";
    if (!isEmail(email)) throw httpError(400, "请输入有效邮箱");
    await access.assertFingerprintConfiguration();
    const hasCredentials = ["password", "mailApiUrl", "mailRequestBody", "totpSecret"].some((key) => Object.hasOwn(body, key));
    const hasMailSelection = body.integrations?.mail !== undefined;
    const credentials = body;
    const hasProxy = Object.hasOwn(body, "proxyUrl");
    const proxy = hasProxy ? normalizeProxyUrl(body.proxyUrl) : null;
    resolveAuthorizationProxyPool(proxy, access.getSettings().integrations);
    return withLock(email, async () => {
      assertOpen();
      await access.checkScope(principal.scope, "authorization");
      const existing = await find(email, principal);
      if (existing) {
        const existingMode = normalizeAuthorizationMode(existing.authorizationMode);
        const effectiveMode = requestedAuthorizationMode || existingMode;
        if ((isActive(existing.status) || execution.hasRun(existing))
          && requestedAuthorizationMode && existingMode !== effectiveMode) {
          throw httpError(409, "任务执行期间不能切换授权方式，请等待结束或先取消");
        }
        jobs.set(existing.id, existing);
        const modeChanged = existingMode !== effectiveMode;
        if (hasCredentials || hasMailSelection) await commands.updateCredentials(existing,
          hasCredentials ? credentials : { preserveExistingCredentials: true }, {
            proxyUrl: proxy, hasProxyUpdate: hasProxy, mailIntegration,
          });
        else if (hasProxy) await commands.updateProxy(existing, proxy);
        if (modeChanged) {
          await reserveQueue(principal, async () => {
            switchAuthorizationMode(existing, effectiveMode);
            await commands.relogin(existing);
          });
        }
        return {
          job: present(existing), created: false,
          updated: hasCredentials || hasProxy || hasMailSelection || modeChanged,
        };
      }
      return withLock("$queue-admission", async () => {
        assertOpen();
        return reserveQueue(principal, async () => ({
          job: present(await factory.create(email, credentials, proxy, principal, mailIntegration, {
            authorizationMode,
            requestedWorkspaceId: body.requestedWorkspaceId,
          })), created: true, updated: false,
        }));
      });
    });
  }
  async function createBatch(body, principal) {
    access.require(principal, "authorization");
    const mailIntegration = integrations.mail(body.integrations?.mail, principal);
    const entries = input.parseBatchEntries(body.text, mailIntegration.config);
    const results = await mapBounded(entries, (entry) => create({
      ...entry, integrations: body.integrations,
      ...(Object.hasOwn(body, "authorizationMode")
        ? { authorizationMode: body.authorizationMode }
        : Object.hasOwn(body, "authorization_mode")
          ? { authorization_mode: body.authorization_mode }
          : {}),
      ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
    }, principal, mailIntegration));
    return {
      jobs: results.map(({ job }) => job),
      created: results.filter((item) => item.created).length,
      updated: results.filter((item) => !item.created).length,
    };
  }
  async function update(job, patch, principal) {
    access.requireAdmin(principal);
    assertOpen();
    const credentialFields = ["password", "totpSecret", "mailApiUrl", "mailRequestBody"];
    const fields = Object.keys(patch);
    if (!fields.length || fields.some((field) => ![...credentialFields, "proxyUrl"].includes(field))) {
      throw httpError(400, "只允许修改密码、2FA、收码资料和代理");
    }
    if (fields.some((field) => patch[field] !== null && typeof patch[field] !== "string")) {
      throw httpError(400, "任务配置必须是文本，清除时请传 null");
    }
    if (Buffer.byteLength(patch.mailRequestBody || "") > 64 * 1024) {
      throw httpError(400, "邮件请求体不能超过 64 KB");
    }
    if (patch.mailApiUrl && !validMailUrl(patch.mailApiUrl)) {
      throw httpError(400, "收码接口必须是有效的 HTTP 或 HTTPS 地址");
    }
    return withLock(job.email, async () => {
      assertOpen();
      job = await get(job.id, principal);
      if (!isTerminalStatus(job.status) || execution.hasRun(job)) {
        throw httpError(409, "请先取消正在执行或排队的任务，再修改配置");
      }
      jobs.set(job.id, job);
      const hasProxyUpdate = Object.hasOwn(patch, "proxyUrl");
      const proxyUrl = hasProxyUpdate ? normalizeProxyUrl(patch.proxyUrl) : job.proxyUrl;
      if (fields.some((field) => credentialFields.includes(field))) {
        const credentials = Object.fromEntries(credentialFields.map((field) => [
          field, Object.hasOwn(patch, field) ? patch[field] || "" : job[field],
        ]));
        // 显式清除收码地址时同时解除该任务的默认 URL，避免归一化又把它填回。
        const mailIntegration = Object.hasOwn(patch, "mailApiUrl") && !patch.mailApiUrl?.trim()
          ? integrations.mail({ source: "personal", config: {} }, principal)
          : job.mailIntegration;
        await commands.updateCredentials(job, credentials, { hasProxyUpdate, proxyUrl, mailIntegration });
      } else {
        await commands.updateProxy(job, proxyUrl);
      }
      return present(job);
    });
  }
  async function clearLogs(job, principal) {
    access.requireAdmin(principal);
    assertOpen();
    return withLock(job.email, async () => {
      assertOpen();
      job = await get(job.id, principal);
      jobs.set(job.id, job);
      const previousLogs = job.logs || "";
      job.logs = "";
      touchJob(job);
      try {
        await persistence.saveMetadata(job);
      } catch (error) {
        // 运行中的新输出继续追加；保存失败时只恢复被清掉的旧内容。
        job.logs = `${previousLogs}${job.logs || ""}`.slice(-80_000);
        throw error;
      }
      return { id: job.id, logs: job.logs };
    });
  }
  const actionModule = (job, action) => action === "cancel" ? null
    : action === "regenerate" ? "token_refresh"
    : ["setup-2fa", "add-password"].includes(action) ? "account_setup"
    : action === "sms-number" ? "sms"
    : action === "input" ? moduleForMode(job.runMode || job.queuedMode) : "authorization";
  function requestCancellation(job) {
    if (job.deleted || job.pendingCreation || (!isActive(job.status) && !execution.hasRun(job))) return null;
    return commands.requestCancel(job);
  }
  async function operate(job, action, body = {}, principal, expectedOperationId = null) {
    assertOpen();
    assertOwn(job, principal);
    const current = jobs.get(job.id) || job;
    if (expectedOperationId && current.operationId !== expectedOperationId) return null;
    // 取消先使正在 await 的收尾失效，再等待邮箱锁；不让迟到结果抢先提交。
    const cancellation = action === "cancel" ? requestCancellation(current) : null;
    return withLock(job.email, async () => {
      assertOpen();
      // 路由读到的历史快照不具有写入权；持锁后重新取得当前任务。
      job = await get(job.id, principal);
      if (expectedOperationId && job.operationId !== expectedOperationId) return null;
      const module = actionModule(job, action);
      if (module) {
        access.require(principal, module);
        await access.checkScope(principal.scope, module);
      }
      const dispatch = async () => {
        jobs.set(job.id, job);
        const options = {
          ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
          ...(Object.hasOwn(body, "workspaceId") ? { workspaceId: body.workspaceId } : {}),
          ...(Object.hasOwn(body, "authorizationMode")
            ? { authorizationMode: body.authorizationMode }
            : Object.hasOwn(body, "authorization_mode")
              ? { authorizationMode: body.authorization_mode }
              : {}),
        };
        if (["retry", "regenerate", "relogin", "setup-2fa", "add-password"].includes(action)) {
          const proxy = Object.hasOwn(options, "proxyUrl") ? normalizeProxyUrl(options.proxyUrl) : job.proxyUrl;
          const continuesCheckpoint = proxy === job.proxyUrl
            && job.environmentAttemptId && job.environmentProfileId
            && (action === "retry"
              ? job.status === "resume_available" || job.securityCheckRequired
              : ["setup-2fa", "add-password"].includes(action)
                && !job.resultSaved && job.loginCheckpointAvailable);
          resolveAuthorizationProxyPool(
            continuesCheckpoint ? job.environmentProxyTemplate : proxy,
            continuesCheckpoint ? {} : access.getSettings().integrations,
          );
          if (body.integrations?.mail !== undefined) {
            const selectedMail = integrations.mail(body.integrations.mail, principal);
            if (!continuesCheckpoint) options.mailIntegration = selectedMail;
          }
          assertJobMailIntegration(job, options.mailIntegration);
        }
        switch (action) {
        case "retry": await commands.retry(job, options); break;
        case "regenerate": await commands.regenerate(job, options); break;
        case "relogin": {
          if (Object.hasOwn(options, "workspaceId")) {
            validateWorkspaceSelection(job, options.workspaceId);
          }
          if (Object.hasOwn(options, "authorizationMode")) {
            const nextMode = normalizeAuthorizationMode(options.authorizationMode);
            if (nextMode !== normalizeAuthorizationMode(job.authorizationMode)) {
              switchAuthorizationMode(job, nextMode);
            }
          }
          await commands.relogin(job, options);
          break;
        }
        case "setup-2fa": await auxiliary.startTotp(job, options); break;
        case "add-password": await auxiliary.startPassword(job, options); break;
        case "input": await commands.submitLocked(job, body); break;
        case "cancel": await commands.cancel(job, cancellation); break;
        case "sms-number": {
          const profile = integrations.sms(body.integrations?.sms, principal);
          await sms.acquire(job, profile.providerId, profile.config, { source: profile.source });
          break;
        }
        default: throw httpError(400, "不支持的任务操作");
        }
      };
      if (["retry", "regenerate", "relogin", "setup-2fa", "add-password"].includes(action) && isTerminalStatus(job.status)) {
        const owner = principal.kind === "admin" && job.scope !== principal.scope
          ? await access.checkScope(job.scope, module)
          : principal;
        await reserveQueue(owner, dispatch);
      } else await dispatch();
      schedule();
      return job;
    });
  }
  async function bulk(action, ids, body, principal) {
    const selected = await resolve(ids, principal);
    if (action === "reauthorize" && selected.some((job) => !canForceRelogin(job))) {
      throw httpError(409, "选中任务仍在进行中，请先取消");
    }
    const eligible = selected.filter((job) => action === "relogin" ? canForceRelogin(job)
      : action === "setup-2fa" ? canSetupTotp(job) : action === "add-password" ? canAddPassword(job) : true);
    if (!eligible.length) throw httpError(409, "选中的账号当前都没有可执行的操作");
    for (const job of eligible) {
      const operation = action === "reauthorize" ? job.status === "completed" ? "regenerate" : "retry" : action;
      access.require(principal, actionModule(job, operation));
    }
    const operated = await mapBounded(eligible, (job) => operate(job,
      action === "reauthorize" ? job.status === "completed" ? "regenerate" : "retry" : action, body, principal));
    return { jobs: operated.map(present), started: operated.length, skipped: selected.length - eligible.length };
  }
  async function manageBatch(action, ids, principal) {
    access.requireAdmin(principal);
    assertOpen();
    if (!ADMIN_JOB_BATCH_ACTIONS.includes(action)) throw httpError(400, "批量操作类型无效");
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ADMIN_SELECTION
      || ids.some((id) => typeof id !== "string" || !id.trim())) {
      throw httpError(400, `请选择 1–${MAX_ADMIN_SELECTION} 条任务`);
    }
    const unique = [...new Set(ids.map((id) => id.trim()))];
    // 每项沿用单条命令的权限、邮箱锁和队列；一项失败不掩盖其它项的真实结果。
    const results = await mapBounded(unique, async (id) => {
      let job;
      try {
        job = await get(id, principal);
        if (action === "delete") await remove([id], principal);
        else if (action === "clear-logs") await clearLogs(job, principal);
        else {
          if (action === "cancel" && isTerminalStatus(job.status)) {
            throw httpError(409, "任务已经结束，无需取消");
          }
          await operate(job, action, {}, principal);
        }
        return { id, ok: true };
      } catch (error) {
        return {
          id, ok: false, status: error.status || 500,
          error: sanitizeJob(job || {}, error.message || "操作失败"),
        };
      }
    });
    const succeeded = results.filter((item) => item.ok).length;
    return { action, succeeded, failed: results.length - succeeded, results };
  }
  async function cancelMatching(predicate) {
    const selected = [...jobs.values()]
      .filter((job) => !job.deleted && !job.pendingCreation && predicate(job))
      .map((job) => ({ job, cancellation: requestCancellation(job) }))
      .filter(({ cancellation }) => cancellation);
    await mapBounded(selected, ({ job, cancellation }) =>
      withLock(job.email, () => commands.cancel(job, cancellation)));
    return selected.length;
  }
  async function cancelAll(principal) {
    access.requireAdmin(principal);
    const wasPaused = paused;
    paused = true;
    try { return await cancelMatching(() => true); }
    finally { paused = wasPaused; schedule(); }
  }
  async function remove(ids, principal) {
    assertOpen();
    const selected = await resolve(ids, principal);
    selected.forEach((job) => requestCancellation(jobs.get(job.id) || job));
    await mapBounded(selected, (job) => withLock(job.email, async () => {
      assertOpen();
      job = await get(job.id, principal);
      // 历史任务也保留同一删除标记，直到数据库和私有目录均完成清理。
      jobs.set(job.id, job);
      mail.stop(job); sms.stop(job);
      job.deleted = true;
      job.runId = crypto.randomUUID(); job.queueRunId = null;
      await execution.stop(job);
      job.child = null;
      await job.metadataWritePromise?.catch(() => {});
      // 先删除权威记录，文件清理失败也不会从未知目录复活。
      await persistence.remove([job.id], job.scope);
      sms.release(job, "idle");
      await repository.removeJobDirectory(job.id);
      jobs.delete(job.id);
    }));
    schedule();
    return selected.length;
  }
  async function accountSetupResult(job, principal) {
    assertOwn(job, principal);
    access.require(principal, "account_setup");
    const result = job.accountSetupResult?.operationId === job.operationId ? job.accountSetupResult : {};
    return {
      operationId: job.operationId, status: job.status,
      ...(result.password ? { password: result.password } : {}),
      ...(result.totpSecret ? { totpSecret: result.totpSecret } : {}),
      ...(job.status === "totp_setup_otp" ? { totpSecret: job.totpSetupSecret, otpauthUri: job.totpSetupUri } : {}),
    };
  }
  async function reconcile() {
    if (sweepFlight) return sweepFlight;
    sweepFlight = (async () => {
      for (const job of [...jobs.values()]) {
        if (job.pendingCreation || job.deleted) continue;
        if (isActive(job.status) || execution.hasRun(job)) {
          if (job.smsClient) {
            try { await access.checkScope(job.scope, "sms"); }
            catch {
              sms.stop(job);
              sms.release(job, "idle");
              await persistence.saveMetadata(job);
            }
          }
          try { await access.checkScope(job.scope, moduleForMode(job.runMode || job.queuedMode)); }
          catch {
            const cancellation = requestCancellation(job);
            if (cancellation) await withLock(job.email, () => commands.cancel(job, cancellation));
          }
        } else if (!job.child) {
          await job.metadataWritePromise?.catch(() => {});
          if (!job.child && isTerminalStatus(job.status) && jobs.get(job.id) === job) jobs.delete(job.id);
        }
      }
      schedule();
    })().finally(() => { sweepFlight = null; });
    return sweepFlight;
  }
  function forPrincipal(principal) {
    scopeOf(principal);
    return {
      get: (id) => get(id, principal), find: (email) => find(email, principal),
      resolveForUpload: (ids) => resolveForUpload(ids, principal), present,
      query: (options) => queryWorkspace(options, principal),
      queryAdmin: (options) => queryAdmin(options, principal),
      selection: (cursor, emails, global, filters) => selection(cursor, emails, principal, global, filters),
      create: (body) => create(body, principal), createBatch: (body) => createBatch(body, principal),
      update: (job, patch) => update(job, patch, principal),
      clearLogs: (job) => clearLogs(job, principal),
      operate: (job, action, body, expectedOperationId) =>
        operate(job, action, body, principal, expectedOperationId),
      bulk: (action, ids, body) => bulk(action, ids, body, principal),
      manageBatch: (action, ids) => manageBatch(action, ids, principal),
      remove: (ids) => remove(ids, principal), cancelAll: () => cancelAll(principal),
      accountSetupResult: (job) => accountSetupResult(job, principal),
      schedule,
    };
  }
  return {
    forPrincipal, get, find, resolve, present, create, withLock, reconcile,
    cancelScope: (scope) => cancelMatching((job) => job.scope === scope),
    countActive: (scope) => [...jobs.values()].filter((job) => (!scope || job.scope === scope) && (occupiesActiveSlot(job) || job.child)).length,
    startStudio: (email, credentials, principal, options = {}) => withLock(email, async () => {
      assertOpen();
      access.require(principal, "authorization");
      await access.assertFingerprintConfiguration();
      await access.checkScope(principal.scope, "authorization");
      const proxy = normalizeProxyUrl(options.proxyUrl);
      const hasAuthorizationMode = Object.hasOwn(options, "authorizationMode")
        || Object.hasOwn(options, "authorization_mode");
      const requestedAuthorizationMode = hasAuthorizationMode
        ? normalizeAuthorizationMode(options.authorizationMode ?? options.authorization_mode)
        : null;
      const authorizationMode = requestedAuthorizationMode || "oauth";
      const requestedWorkspaceId = String(options.requestedWorkspaceId || "").trim();
      const mailIntegration = integrations.mail(options.integrations?.mail, principal);
      resolveAuthorizationProxyPool(proxy, access.getSettings().integrations);
      const existing = await find(email, principal);
      if (existing) {
        if (!isTerminalStatus(existing.status)) {
          throw Object.assign(httpError(409, "同一邮箱已有任务正在进行"), {
            code: "external_busy",
            retryable: true,
          });
        }
        const existingMode = normalizeAuthorizationMode(existing.authorizationMode);
        const effectiveMode = requestedAuthorizationMode || existingMode;
        const modeChanged = existingMode !== effectiveMode;
        await reserveQueue(principal, async () => {
          jobs.set(existing.id, existing);
          if (modeChanged) switchAuthorizationMode(existing, effectiveMode);
          if (requestedWorkspaceId) existing.requestedWorkspaceId = requestedWorkspaceId;
          await commands.updateCredentials(existing, credentials, { hasProxyUpdate: true, proxyUrl: proxy, mailIntegration });
          await commands.relogin(existing);
        });
        return existing;
      }
      return withLock("$queue-admission", async () => {
        return reserveQueue(principal, () =>
          factory.create(email, credentials, proxy, principal, mailIntegration, {
            authorizationMode,
            ...(requestedWorkspaceId ? { requestedWorkspaceId } : {}),
          }));
      });
    }),
    startWorkspace: async (jobId, workspaceId, principal, options = {}) => {
      assertOpen();
      access.require(principal, "authorization");
      await access.assertFingerprintConfiguration();
      await access.checkScope(principal.scope, "authorization");
      const requestedWorkspaceId = String(workspaceId || "").trim();
      if (!requestedWorkspaceId) throw httpError(400, "workspace_id 不能为空");
      let job = await get(jobId, principal);
      const requestedAuthorizationMode = Object.hasOwn(options, "authorizationMode")
        || Object.hasOwn(options, "authorization_mode")
        ? normalizeAuthorizationMode(options.authorizationMode ?? options.authorization_mode)
        : null;
      const proxy = Object.hasOwn(options, "proxyUrl") ? normalizeProxyUrl(options.proxyUrl) : job.proxyUrl;
      resolveAuthorizationProxyPool(proxy, access.getSettings().integrations);
      const mailIntegration = options.integrations?.mail !== undefined
        ? integrations.mail(options.integrations.mail, principal) : undefined;
      assertJobMailIntegration(job, mailIntegration);
      return withLock(job.email, async () => {
        assertOpen();
        job = await get(job.id, principal);
        if (!isTerminalStatus(job.status)) {
          throw Object.assign(httpError(409, "同一邮箱已有任务正在进行"), {
            code: "external_busy",
            retryable: true,
          });
        }
        validateWorkspaceSelection(job, requestedWorkspaceId);
        return reserveQueue(principal, async () => {
          jobs.set(job.id, job);
          if (requestedAuthorizationMode
            && requestedAuthorizationMode !== normalizeAuthorizationMode(job.authorizationMode)) {
            switchAuthorizationMode(job, requestedAuthorizationMode);
          }
          await commands.relogin(job, {
            ...(Object.hasOwn(options, "proxyUrl") ? { proxyUrl: options.proxyUrl } : {}),
            ...(mailIntegration ? { mailIntegration } : {}),
            workspaceId: requestedWorkspaceId,
          });
          return job;
        });
      });
    },
    relogin: async (job, options, principal, context) => {
      assertOwn(job, principal); access.require(principal, "authorization");
      const requestedAuthorizationMode = Object.hasOwn(options || {}, "authorizationMode")
        || Object.hasOwn(options || {}, "authorization_mode")
        ? normalizeAuthorizationMode(options.authorizationMode ?? options.authorization_mode)
        : null;
      assertJobMailIntegration(job, options?.mailIntegration);
      resolveAuthorizationProxyPool(
        Object.hasOwn(options || {}, "proxyUrl") ? options.proxyUrl : job.proxyUrl,
        access.getSettings().integrations,
      );
      return reserveQueue(principal, async () => {
        jobs.set(job.id, job);
        if (Object.hasOwn(options || {}, "workspaceId")) {
          validateWorkspaceSelection(job, options.workspaceId);
        }
        if (requestedAuthorizationMode
          && requestedAuthorizationMode !== normalizeAuthorizationMode(job.authorizationMode)) {
          switchAuthorizationMode(job, requestedAuthorizationMode);
        }
        return commands.relogin(job, options, context);
      });
    },
    submitLocked: (job, body, principal) => {
      assertOwn(job, principal); access.require(principal, moduleForMode(job.runMode)); return commands.submitLocked(job, body);
    },
    submitMail: commands.submitMail,
    submitAutomationLocked: async (job, body, options) => {
      if (job.deleted || !jobs.has(job.id)) throw httpError(404, "任务不存在");
      await access.checkScope(job.scope, moduleForMode(job.runMode));
      if (options?.source === "sms-provider") await access.checkScope(job.scope, "sms");
      return commands.submitLocked(job, body, options);
    },
    cancelStudio: async (job, principal, operationId) => {
      const current = await operate(job, "cancel", {}, principal, operationId);
      return current ? current.status : "superseded";
    },
    start() {
      if (sweepTimer) return;
      paused = false; schedule();
      sweepTimer = setInterval(() => { void reconcile().catch(() => {}); }, 1_000);
      sweepTimer.unref();
    },
    schedule,
    pause() { paused = true; },
    close() {
      if (closePromise) return closePromise;
      paused = true;
      clearInterval(sweepTimer);
      closePromise = (async () => {
        await sweepFlight?.catch(() => {});
        // 已接受的创建事务先结束，再取消；防止关机后才提交的新排队任务漏过清理。
        while (pending.size) await Promise.allSettled([...pending]);
        // 已退出且只待确认元数据的授权不按“用户取消”处理；保留登记的 run
        // 与不可变结果，下一次启动恢复。显式取消/撤权仍走正常取消路径。
        try { await cancelMatching((job) => !(job.status === "finalizing"
          && job.runOutputSaved && job.runId && !job.child
          && ["full", "refresh"].includes(job.runMode))); }
        finally {
          await Promise.all([execution.close(), mail.close(), sms.close(), queue.close()]);
          while (pending.size) await Promise.allSettled([...pending]);
        }
      })();
      return closePromise;
    },
  };
  function switchAuthorizationMode(job, authorizationMode) {
    const nextMode = normalizeAuthorizationMode(authorizationMode);
    const currentMode = normalizeAuthorizationMode(job.authorizationMode);
    if (currentMode === nextMode) return false;
    if (isActive(job.status)) throw httpError(409, "任务执行期间不能切换授权方式");
    if (job.resultSaved) {
      job.resultAuthorizationMode ||= currentMode;
      job.resultOutputPath ||= job.outputPath;
    }
    job.authorizationMode = nextMode;
    job.outputPath = path.join(path.dirname(job.outputPath), nextMode === "web"
      ? "chatgpt-web-session.json"
      : "sub2api-import-oauth.json");
    return true;
  }
}

function validateWorkspaceSelection(job, value) {
  const workspaceId = String(value || "").trim();
  if (!workspaceId) throw httpError(400, "workspaceId 不能为空");
  return selectOAuthWorkspace(job.workspaces, workspaceId);
}

async function mapBounded(items, operation, concurrency = 4) {
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await operation(items[index], index);
    }
  }));
  return results;
}
function normalizeEmails(value) {
  if (!Array.isArray(value) || !value.length || value.length > 500) throw httpError(400, "筛选邮箱数量必须为 1–500");
  return [...new Set(value.map((item, index) => {
    const email = String(item || "").trim().toLowerCase();
    if (!isEmail(email)) throw httpError(400, `第 ${index + 1} 个筛选邮箱格式错误`);
    return email;
  }))];
}
