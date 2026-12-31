import fs from "node:fs/promises";
import { publicJob, selectionJob } from "../domain/job-view.mjs";
import { createPublishedOutputPath, createRunOutputPath, readValidatedOutput } from "../../job-output.mjs";
import { readSIWCCallbackOutput } from "./siwc-callback-output.mjs";
import { oauthWorkspaceState } from "../../oauth-workspaces.mjs";
import { normalizeAuthorizationMode } from "../../../shared/authorization-mode.mjs";
import { normalizeAuthorizationProfile } from "../../../shared/authorization-profile.mjs";
import { validateSIWCCallbackResult } from "../../../shared/siwc-contract.mjs";
import { needsPromotionRecheck, promotionForJob } from "../../../shared/promotion-contract.mjs";

const RUNTIME_KEYS = new Set([
  "child", "metadataWritePromise", "mailPollToken", "mailPollRunning", "mailPollAttempts",
  "mailPollStartedAt", "mailLastCheckedAt", "mailCandidateCounts",
  "mailSeenCandidateKeys", "smsClient", "mailClient",
  "parser", "controller", "signal", "pending", "autoRepairPromises",
]);
const CREDENTIAL_KEYS = ["password", "totpSecret", "proxyUrl", "mailApiUrl", "mailRequestBody"];

/**
 * 与数据库类型无关的加密任务快照、凭据和恢复流程。
 *
 * `scope` is deliberately required. There is no implicit legacy/global scope:
 * a missing scope is a programming error rather than a chance to leak data.
 */
export function createDatabaseJobPersistence({
  jobs,
  repository,
  recordStore,
  secrets,
  input = {},
  diagnostics = {},
} = {}) {
  if (!(jobs instanceof Map)) throw new TypeError("database job persistence requires jobs map");
  if (!recordStore || typeof recordStore.saveMetadata !== "function"
    || typeof recordStore.insert !== "function") {
    throw new TypeError("database job persistence requires recordStore");
  }
  const records = recordStore;
  if (!secrets || typeof secrets.seal !== "function" || typeof secrets.open !== "function") {
    throw new TypeError("database job persistence requires a secret box");
  }
  const normalizeTotpSecret = input.normalizeTotpSecret || ((value) => String(value || "").trim());
  const normalizeProxyUrl = input.normalizeProxyUrl || ((value) => value ? String(value).trim() : null);
  const sanitizeJob = diagnostics.sanitizeJob || ((_job, value) => value);
  const pendingWrites = new Set();

  function requireScope(scope) {
    const value = typeof scope === "string" ? scope.trim() : String(scope?.scope || "").trim();
    if (!value || value.length > 200) throw new TypeError("job scope is required");
    return value;
  }

  function normalizeEmail(email) {
    const value = String(email || "").trim().toLowerCase();
    if (!value) throw new TypeError("job email is required");
    return value;
  }

  function credentialsAad(scope, email) {
    // 密码/TOTP 属于同一登录账号，继续共享现有账号层密文；OAuth 注册、
    // 输出和事务按 job/profile 隔离。仅改 AAD 而不改表键会破坏另一任务。
    return `credential:${scope}:${normalizeEmail(email)}`;
  }

  async function saveMetadata(job, explicitScope) {
    if (!job || job.deleted) return;
    const scope = requireScope(explicitScope || job.scope);
    job.scope = scope;
    return queueMetadataWrite(job, async () => {
      if (job.deleted) return;
      const result = await records.saveMetadata(metadataRecord(job, scope));
      assertMetadataSaved(result);
      return result;
    });
  }

  function metadataRecord(job, scope) {
    const payload = jobSnapshot(job);
    const view = publicView(job, sanitizeJob);
    const selection = selectionView(job);
    const sealed = secrets.seal(payload, `job:${scope}:${job.id}`);
    return {
      id: job.id,
      scope,
      email: normalizeEmail(job.email),
      status: job.status,
      createdAt: job.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      payload: JSON.stringify(sealed),
      view,
      selection,
    };
  }

  function assertMetadataSaved(result) {
    if (result.rowCount === 0) {
      throw Object.assign(new Error("任务不存在"), { status: 404, code: "ERR_JOB_NOT_FOUND" });
    }
  }

  function queueMetadataWrite(job, operation) {
    const previous = job.metadataWritePromise || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    let tracked;
    tracked = next.then(
      () => { pendingWrites.delete(tracked); },
      () => { pendingWrites.delete(tracked); },
    );
    pendingWrites.add(tracked);
    job.metadataWritePromise = next;
    return next;
  }

  async function insert(job, credentials = {}, explicitScope) {
    if (!job || job.deleted) throw new TypeError("job is required");
    const scope = requireScope(explicitScope || job.scope);
    job.scope = scope;
    job.authorizationProfile = normalizeAuthorizationProfile(job.authorizationProfile);
    const payload = secrets.seal(jobSnapshot(job), `job:${scope}:${job.id}`);
    const view = publicView(job, sanitizeJob);
    const selection = selectionView(job);
    const email = normalizeEmail(job.email);
    const credentialValue = {
      password: typeof credentials.password === "string" ? credentials.password : "",
      totpSecret: credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "",
      proxyUrl: credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : null,
      mailApiUrl: typeof credentials.mailApiUrl === "string" ? credentials.mailApiUrl : "",
      mailRequestBody: typeof credentials.mailRequestBody === "string" ? credentials.mailRequestBody : "",
      operationId: typeof credentials.operationId === "string" ? credentials.operationId : null,
    };
    if (job.authorizationProfile === "siwc") {
      // SIWC 的密码/TOTP 与同邮箱登录资料共享；代理和取件地址仍由 SIWC
      // 任务快照保存，凭据表不接受调用方把这些共享字段改写掉。
      const shared = await loadCredentials(email, scope);
      for (const key of ["proxyUrl", "mailApiUrl", "mailRequestBody", "operationId"]) {
        credentialValue[key] = shared[key];
      }
    }
    const sealedCredentials = secrets.seal(
      credentialValue,
      credentialsAad(scope, email),
    );
    await records.insert({
      id: job.id,
      scope,
      email,
      status: job.status,
      createdAt: job.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      payload: JSON.stringify(payload),
      view,
      selection,
      credentials: credentialValue.password || credentialValue.totpSecret || credentialValue.proxyUrl
        || credentialValue.mailApiUrl || credentialValue.mailRequestBody
        ? { sealed: JSON.stringify(sealedCredentials) } : null,
    });
    return job;
  }

  async function loadCredentials(email, scope, authorizationProfile) {
    const normalizedScope = requireScope(scope);
    const normalizedEmail = normalizeEmail(email);
    normalizeAuthorizationProfile(authorizationProfile);
    const sealedValue = await records.loadCredentials(normalizedScope, normalizedEmail);
    if (!sealedValue) return {
      password: "", totpSecret: "", proxyUrl: null, mailApiUrl: "", mailRequestBody: "", operationId: null,
    };
    const sealed = parseJson(sealedValue);
    const value = secrets.open(sealed, credentialsAad(normalizedScope, normalizedEmail));
    return {
      password: typeof value?.password === "string" ? value.password : "",
      totpSecret: value?.totpSecret ? normalizeTotpSecret(value.totpSecret) : "",
      proxyUrl: value?.proxyUrl ? normalizeProxyUrl(value.proxyUrl) : null,
      mailApiUrl: typeof value?.mailApiUrl === "string" ? value.mailApiUrl : "",
      mailRequestBody: typeof value?.mailRequestBody === "string" ? value.mailRequestBody : "",
      operationId: typeof value?.operationId === "string" ? value.operationId : null,
    };
  }

  async function saveCredentials(email, credentials = {}, scope, authorizationProfile) {
    const normalizedScope = requireScope(scope);
    const normalizedEmail = normalizeEmail(email);
    const profile = normalizeAuthorizationProfile(authorizationProfile ?? credentials.authorizationProfile ?? credentials.authorization_profile);
    const value = {
      password: typeof credentials.password === "string" ? credentials.password : "",
      totpSecret: credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "",
      proxyUrl: credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : null,
      mailApiUrl: typeof credentials.mailApiUrl === "string" ? credentials.mailApiUrl : "",
      mailRequestBody: typeof credentials.mailRequestBody === "string" ? credentials.mailRequestBody : "",
      operationId: typeof credentials.operationId === "string" ? credentials.operationId : null,
    };
    if (profile === "siwc") {
      // SIWC 任务只更新同邮箱共享的密码/TOTP；代理、取件地址和请求体
      // 继续由任务快照负责，避免重登资料覆盖另一个登录配置。
      const shared = await loadCredentials(normalizedEmail, normalizedScope);
      for (const key of ["proxyUrl", "mailApiUrl", "mailRequestBody", "operationId"]) {
        value[key] = shared[key];
      }
    }
    if (!value.password && !value.totpSecret && !value.proxyUrl && !value.mailApiUrl && !value.mailRequestBody) {
      await deleteCredentials(normalizedEmail, normalizedScope);
      return true;
    }
    const sealed = secrets.seal(value, credentialsAad(normalizedScope, normalizedEmail));
    await records.saveCredentials(normalizedScope, normalizedEmail, JSON.stringify(sealed));
    return true;
  }

  async function deleteCredentials(email, scope, authorizationProfile) {
    const normalizedScope = requireScope(scope);
    const normalizedEmail = normalizeEmail(email);
    normalizeAuthorizationProfile(authorizationProfile);
    await records.deleteCredentials(normalizedScope, normalizedEmail);
  }

  async function get(id, scope) {
    const normalizedScope = requireScope(scope);
    const local = jobs.get(String(id));
    if (normalizedScope !== "*" && local && !local.deleted && local.scope === normalizedScope) return local;
    const row = await records.get(String(id), normalizedScope);
    return row ? hydrateRecord(row) : null;
  }

  // 历史任务可能是独立副本。一次读取同一工作区的快照，不读取凭据表，也不跨网络持有事务。
  async function resultsCurrent(selected) {
    const scope = requireScope(selected[0].scope);
    if (scope === "*" || selected.some((job) => job.scope !== scope)) return false;
    const expected = new Map(selected.map((job) => [job.id, job]));
    const rows = await records.snapshots(scope, [...expected.keys()]);
    if (rows.length !== selected.length) return false;
    return rows.every((row) => {
      const job = expected.get(row.id);
      const matches = (current) => !current.deleted && current.resultSaved
        && current.scope === scope && current.email === job.email
        && current.resultOperationId === job.resultOperationId && current.outputPath === job.outputPath
        && (current.resultAuthorizationMode ?? null) === (job.resultAuthorizationMode ?? null)
        && (current.resultOutputPath ?? null) === (job.resultOutputPath ?? null)
        && (current.workspaceId ?? null) === (job.workspaceId ?? null);
      const active = jobs.get(row.id);
      return matches(hydrate(row)) && (!active || matches(active));
    });
  }

  async function find(email, scope, authorizationProfile = "codex") {
    const normalizedScope = requireScope(scope);
    const normalizedEmail = normalizeEmail(email);
    const normalizedProfile = normalizeAuthorizationProfile(authorizationProfile);
    const local = [...jobs.values()].find((job) => !job.deleted && job.scope === normalizedScope
      && normalizeEmail(job.email) === normalizedEmail
      && normalizeAuthorizationProfile(job.authorizationProfile) === normalizedProfile);
    if (local) return local;
    const rows = typeof records.findCandidates === "function"
      ? await records.findCandidates(normalizedScope, normalizedEmail)
      : typeof records.find === "function" ? [await records.find(normalizedScope, normalizedEmail)] : [];
    for (const row of rows.filter(Boolean)) {
      // 先按加密快照确认 profile，结果和事务从不借用另一授权任务。
      const job = hydrate(row);
      if (normalizeAuthorizationProfile(job?.authorizationProfile) !== normalizedProfile) continue;
      const credentials = await loadCredentials(job.email, job.scope, normalizedProfile);
      applyCredentials(job, credentials);
      return job;
    }
    return null;
  }

  async function query(scope, requestedPage = 1, emails = null, options = {}) {
    const normalizedScope = requireScope(scope);
    const normalizedEmails = Array.isArray(emails) && emails.length
      ? [...new Set(emails.map(normalizeEmail))]
      : null;
    const result = await records.query(normalizedScope, requestedPage, normalizedEmails, options);
    return {
      jobs: result.rows.map(viewJob),
      pagination: result.pagination,
      filter: {
        active: Boolean(normalizedEmails || options.search || options.status
          || options.scopeType || options.scope || options.createdFrom || options.createdTo
          || options.promotionStatus || options.promotionOffer),
        requested: normalizedEmails?.length || 0,
        matched: result.pagination.total,
      },
      stats: result.stats,
      promotionOptions: result.promotionOptions,
    };
  }

  async function selection(scope, cursor = null, emails = null, options = {}) {
    const normalizedScope = requireScope(scope);
    const normalizedEmails = Array.isArray(emails) && emails.length
      ? [...new Set(emails.map(normalizeEmail))]
      : null;
    const rows = await records.selection(normalizedScope, cursor, normalizedEmails, options);
    return {
      selection: rows.rows.map((row) => selectionView(viewJob(row))),
      nextCursor: rows.nextCursor,
    };
  }

  function scanIds(scope, afterId = "") {
    return records.scanIds(requireScope(scope), afterId);
  }

  async function remove(ids, scope) {
    const normalizedScope = requireScope(scope);
    const unique = [...new Set((ids || []).map(String))];
    if (!unique.length) return 0;
    return records.remove(unique, normalizedScope);
  }

  async function restore() {
    const rows = await records.restore();
    for (const row of rows) {
      const { job, credentials } = await hydrateRecordWithCredentials(row);
      if (!job) continue;
      // 短信订单只属于当前进程的运行态。服务重启后不恢复外部订单，也不
      // 写入“待人工处理”队列；任务按普通中断失败/恢复，下一轮重新取号。
      const smsInterrupted = Boolean(job.smsOrderId || job.smsClient
        || ["requesting", "number_acquired", "waiting_sms", "submitting"].includes(job.smsStatus));
      if (smsInterrupted) clearSmsRuntime(job);
      if (job.authorizationProfile === "siwc") {
        let callback = job.siwcCallbackOperationId === job.operationId ? job.siwcCallbackResult : null;
        // Only recover the exact output registered for this run; never read or
        // remove an arbitrary path copied into a stale snapshot.
        const candidatePath = job.runId && job.outputPath && job.runOutputPath === createRunOutputPath(job.outputPath, job.runId)
          ? job.runOutputPath : null;
        if (!callback && candidatePath) {
          try {
            callback = await readSIWCCallbackOutput(candidatePath, job.siwcSession);
          } catch {}
        }
        try {
          callback = validateSIWCCallbackResult(callback, job.siwcSession);
          job.siwcCallbackResult = callback;
          job.siwcCallbackOperationId = job.operationId;
          job.siwcStatus = "callback_ready";
          job.status = "completed";
          job.prompt = "SIWC 回调已恢复，等待授权服务兑换验证";
          job.lastError = null;
        } catch {
          job.siwcCallbackResult = null;
          job.siwcStatus = "interaction_required";
          job.status = "failed";
          job.prompt = "SIWC 授权因服务重启中断，请从授权服务重新开始";
          job.lastError = "SIWC_INTERACTION_REQUIRED";
        }
        Object.assign(job, { resultSaved: false, pendingCreation: false, runId: null, runMode: null,
          runOutputPath: null, environmentAttemptId: null, environmentProfileId: null, environmentProxyTemplate: null });
        await saveMetadata(job, row.scope);
        if (candidatePath) await fs.rm(candidatePath, { force: true }).catch(() => {});
        continue;
      }
      const recovery = await recoverAuxiliaryResult(job, credentials);
      const publishedRecovered = await recoverPublishedOutput(job);
      const persistedResultVerified = await verifyPersistedResult(job);
      job.pendingCreation = false;
      let shouldSave = recovery.changed || publishedRecovered || smsInterrupted;
      if (job.resultSaved && !publishedRecovered && !persistedResultVerified) {
        // 结果文件已丢失或不再匹配任务身份时，不能继续暴露为可下载结果。
        job.resultSaved = false;
        job.resultOperationId = null;
        job.resultAuthorizationMode = null;
        job.resultOutputPath = null;
        shouldSave = true;
      }
      if (job.status !== "queued") {
        const checkpoint = Boolean(job.loginCheckpointAvailable);
        const recoveredSetup = job.accountSetupResult?.operationId
          && String(job.accountSetupResult.operationId) === String(job.operationId);
        if (job.resultSaved) {
          job.status = "completed";
          if (!recoveredSetup) {
            job.prompt = "服务重启后已保留已完成结果";
            job.lastError = null;
          }
        } else if (checkpoint || recoveredSetup) {
          job.status = "resume_available";
          if (!recoveredSetup) {
            job.prompt = "服务重启后已保留登录检查点，可以继续流程";
            job.lastError = "服务重启中断了上一次运行";
          }
        } else {
          job.status = "failed";
          job.prompt = "服务重启后任务已停止，可以重新授权";
          job.lastError = "服务重启中断了上一次运行";
        }
        if (job.status === "completed" || job.status === "failed") {
          job.environmentAttemptId = null;
          job.environmentProfileId = null;
          job.environmentProxyTemplate = null;
        }
        job.runMode = null;
        job.runId = null;
        shouldSave = true;
      }
      if (shouldSave) {
        await saveMetadata(job, row.scope);
        await Promise.all(recovery.removable.map((filePath) => removePrivateResult(filePath)));
      }
      if (job.status === "queued") jobs.set(job.id, job);
    }
    return rows.length;
  }

  async function sync() {
    return restore();
  }

  async function close() {
    while (pendingWrites.size) await Promise.allSettled([...pendingWrites]);
  }

  function hydrate(row) {
    try {
      const scope = String(row.scope || "");
      const payload = secrets.open(parseJson(row.payload), `job:${scope}:${row.id}`);
      const job = revive(payload);
      job.scope = scope;
      job.id = String(row.id);
      job.email = String(row.email || job.email || "").trim();
      job.requestedWorkspaceId = typeof job.requestedWorkspaceId === "string"
        && job.requestedWorkspaceId.trim() ? job.requestedWorkspaceId.trim() : null;
      job.workspaceId = typeof job.workspaceId === "string" && job.workspaceId.trim()
        ? job.workspaceId.trim() : null;
      try {
        job.authorizationMode = normalizeAuthorizationMode(job.authorizationMode);
      } catch {
        job.authorizationMode = "oauth";
      }
      // 仅历史缺省字段回退 Codex；未知/损坏值不改变协议后继续执行。
      job.authorizationProfile = normalizeAuthorizationProfile(job.authorizationProfile);
      try {
        job.resultAuthorizationMode = job.resultAuthorizationMode
          ? normalizeAuthorizationMode(job.resultAuthorizationMode)
          : null;
      } catch {
        job.resultAuthorizationMode = null;
      }
      job.resultOutputPath = typeof job.resultOutputPath === "string" && job.resultOutputPath.trim()
        ? job.resultOutputPath : null;
      Object.assign(job, oauthWorkspaceState({ extra: { workspaces: job.workspaces } }, {
        account_id: job.workspaceId,
      }));
      job.sub2apiBindings = Array.isArray(job.sub2apiBindings) ? job.sub2apiBindings : [];
      job.pendingCreation = false;
      return job;
    } catch (error) {
      const failure = new Error(`任务 ${String(row?.id || "")} 的加密快照无法读取`);
      failure.code = "ERR_JOB_SNAPSHOT";
      failure.cause = error;
      failure.jobId = String(row?.id || "");
      throw failure;
    }
  }

  async function hydrateRecord(row) {
    return (await hydrateRecordWithCredentials(row)).job;
  }

  async function hydrateRecordWithCredentials(row) {
    const job = hydrate(row);
    if (!job) return { job: null, credentials: {} };
    const credentials = await loadCredentials(job.email, job.scope, job.authorizationProfile);
    applyCredentials(job, credentials);
    return { job, credentials };
  }

  function applyCredentials(job, credentials = {}) {
    // 凭据表是唯一来源；空值也必须覆盖，避免清空后从旧任务快照复活。
    job.password = credentials.password || "";
    job.totpSecret = credentials.totpSecret || "";
    if (normalizeAuthorizationProfile(job.authorizationProfile) === "siwc") {
      // SIWC 的代理和收码资料属于当前任务，保存在加密任务快照，不从
      // 同邮箱共享凭据表覆盖。旧版本快照缺字段时才回退共享值。
      if (!Object.hasOwn(job, "proxyUrl")) job.proxyUrl = credentials.proxyUrl || null;
      if (!Object.hasOwn(job, "mailApiUrl")) job.mailApiUrl = credentials.mailApiUrl || "";
      if (!Object.hasOwn(job, "mailRequestBody")) job.mailRequestBody = credentials.mailRequestBody || "";
      job.credentialOperationId = undefined;
      job.hasPasswordCredential = Boolean(job.password);
      job.hasTotpCredential = Boolean(job.totpSecret);
      job.autoEmailOtp = Boolean(job.mailApiUrl);
      job.loginMode = job.password ? "password" : "email_otp";
      if (job.totpSecret) job.totpKnownEnabled = true;
      return;
    }
    job.proxyUrl = credentials.proxyUrl || null;
    job.mailApiUrl = credentials.mailApiUrl || "";
    job.mailRequestBody = credentials.mailRequestBody || "";
    job.credentialOperationId = credentials.operationId || null;
    job.hasPasswordCredential = Boolean(job.password);
    job.hasTotpCredential = Boolean(job.totpSecret);
    job.autoEmailOtp = Boolean(job.mailApiUrl);
    job.loginMode = job.password ? "password" : "email_otp";
    if (job.totpSecret) job.totpKnownEnabled = true;
  }

  async function recoverPublishedOutput(job) {
    if (!job.runId || !job.runOutputPath || !["full", "refresh"].includes(job.runMode)) return false;
    const candidate = createPublishedOutputPath(job.outputPath, job.runId);
    let published;
    try {
      published = await readValidatedOutput(candidate, job.email, {
        requireComplete: true,
        accountId: job.requestedWorkspaceId || "",
        authorizationMode: job.authorizationMode,
      });
    }
    catch { return false; }
    Object.assign(job, oauthWorkspaceState(published.account, published.credentials));
    job.outputPath = candidate;
    job.resultAuthorizationMode = job.authorizationMode || "oauth";
    job.resultOutputPath = null;
    job.resultSaved = true;
    job.resultOperationId = job.operationId;
    job.runOutputSaved = true;
    job.loginCheckpointAvailable = false;
    job.completedAt ||= new Date().toISOString();
    return true;
  }

  async function verifyPersistedResult(job) {
    if (!job.resultSaved) return false;
    const authorizationMode = job.resultAuthorizationMode || job.authorizationMode || "oauth";
    const outputPath = job.resultOutputPath || job.outputPath;
    // 旧版本快照没有保存输出路径，保留其 resultSaved 标记，兼容历史任务的展示与迁移。
    if (!outputPath) return true;
    try {
      await readValidatedOutput(outputPath, job.email, {
        requireComplete: true,
        accountId: job.workspaceId || "",
        authorizationMode,
      });
      return true;
    } catch {
      return false;
    }
  }

  async function recoverAuxiliaryResult(job, existingCredentials = {}) {
    if (!repository?.readJson) return { changed: false, removable: [] };
    const credentials = { ...existingCredentials };
    const candidates = [
      { path: job.totpResultPath, kind: "totp" },
      { path: job.passwordAddResultPath, kind: "password" },
    ].filter((item) => item.path);
    let changed = false;
    const removable = [];
    let setupResult = job.accountSetupResult?.operationId === job.operationId
      ? { ...job.accountSetupResult }
      : null;
    for (const candidate of candidates) {
      let result;
      try {
        result = await repository.readJson(candidate.path, null);
      } catch {
        continue;
      }
      if (!result
        || result.version !== 1
        || String(result.email || "").toLowerCase() !== String(job.email || "").toLowerCase()
        || String(result.scope || "") !== String(job.scope || "")
        || String(result.operation_id || "") !== String(job.operationId || "")) continue;
      if (candidate.kind === "totp" && result.activation_succeeded === true && result.secret) {
        const secret = normalizeTotpSecret(result.secret);
        if (!secret) continue;
        job.totpSecret = secret;
        job.hasTotpCredential = true;
        job.totpKnownEnabled = true;
        credentials.totpSecret = secret;
        credentials.operationId = job.operationId;
        await saveCredentials(job.email, {
          ...credentials,
        }, job.scope);
        job.accountSetupResult = {
          ...(setupResult || {}),
          operationId: job.operationId,
          totpSecret: secret,
        };
        setupResult = job.accountSetupResult;
        job.totpSetupError = null;
        job.prompt = "已恢复成功激活的 2FA 密钥，可以继续未完成的 Codex 授权";
        changed = true;
        removable.push(candidate.path);
      }
      if (candidate.kind === "password" && typeof result.password === "string"
        && result.password.length >= 12
        && typeof job.pendingNewPassword === "string"
        && job.pendingNewPassword.length >= 12
        && result.password === job.pendingNewPassword) {
        job.password = result.password;
        job.hasPasswordCredential = true;
        job.loginMode = "password";
        job.passwordAddedAt = result.added_at || job.passwordAddedAt || null;
        credentials.password = result.password;
        credentials.operationId = job.operationId;
        await saveCredentials(job.email, {
          ...credentials,
        }, job.scope);
        job.accountSetupResult = {
          ...(setupResult || {}),
          operationId: job.operationId,
          password: result.password,
        };
        setupResult = job.accountSetupResult;
        job.passwordAddError = null;
        job.prompt = "已恢复成功添加的新密码，可以继续未完成的 Codex 授权";
        changed = true;
        removable.push(candidate.path);
      }
    }
    return { changed, removable };
  }

  async function removePrivateResult(filePath) {
    if (!filePath) return;
    if (typeof repository?.removeFile === "function") {
      await repository.removeFile(filePath);
      return;
    }
    await fs.rm(filePath, { force: true });
  }

  return Object.freeze({
    saveMetadata,
    insert, loadCredentials, saveCredentials, deleteCredentials,
    get, resultsCurrent, find, query, selection, scanIds, remove, restore, sync, close,
    serialize: jobSnapshot,
    hydrate, hydrateRecord,
  });
}

function clearSmsRuntime(job) {
  Object.assign(job, {
    smsProviderId: null, smsProviderName: null, smsServiceLabel: null,
    smsRoute: null, smsCountry: null, smsActualCost: null, smsActivationTime: null,
    smsCanGetAnotherSms: null, smsActivationOperator: null,
    smsOrderId: null, smsNumber: null, smsClient: null, smsPollToken: null,
    smsStatus: "idle", smsError: null, smsLastSubmittedCode: null,
  });
}

function jobSnapshot(job) {
  const snapshot = toJsonSafe(job);
  snapshot.authorizationProfile = normalizeAuthorizationProfile(snapshot.authorizationProfile);
  // 当前操作的 pendingNewPassword / totpSetupSecret 仍是必要恢复材料。
  // SIWC 不把密码/TOTP 写入任务快照，但必须保留该任务自己的代理和收码
  // 地址，否则服务重启或再次重授权时只能退回手动邮箱验证码。
  const siwcRuntimeKeys = snapshot.authorizationProfile === "siwc"
    ? new Set(["proxyUrl", "mailApiUrl", "mailRequestBody"])
    : new Set();
  for (const key of CREDENTIAL_KEYS) {
    if (siwcRuntimeKeys.has(key)) continue;
    delete snapshot[key];
  }
  return snapshot;
}

function publicView(job, sanitizeJob) {
  const view = publicJob(job, 0);
  return {
    ...view,
    id: String(job.id),
    email: String(job.email || ""),
    authorizationProfile: normalizeAuthorizationProfile(job.authorizationProfile),
    status: String(job.status || ""),
    lastError: sanitizeJob(job, job.lastError) || null,
    resultSaved: Boolean(job.resultSaved),
    queuedAt: job.queuedAt || null,
    hasPassword: Boolean(job.password || job.hasPasswordCredential),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
    hasPasswordCredential: Boolean(job.password || job.hasPasswordCredential),
    hasTotpCredential: Boolean(job.totpSecret || job.hasTotpCredential),
    totpKnownEnabled: Boolean(job.totpKnownEnabled || job.totpSecret || job.hasTotpCredential),
    loginCheckpointAvailable: Boolean(job.loginCheckpointAvailable),
    loginMode: job.loginMode || ((job.mailApiUrl || job.autoEmailOtp || job.mailIntegration?.config?.url)
      ? "email_otp" : "manual"),
    autoEmailOtp: Boolean(job.mailApiUrl || job.autoEmailOtp || job.mailIntegration?.config?.url),
    mailStatus: job.mailStatus || null,
    mailApiError: sanitizeJob(job, job.mailApiError) || null,
    currentPhone: job.currentPhone || null,
    phoneError: sanitizeJob(job, job.phoneError) || null,
    totpSetupError: sanitizeJob(job, job.totpSetupError) || null,
    passwordAddError: sanitizeJob(job, job.passwordAddError) || null,
    passwordAddedAt: job.passwordAddedAt || null,
    smsProviderId: job.smsProviderId || null,
    smsProviderName: job.smsProviderName || null,
    smsServiceLabel: job.smsServiceLabel || null,
    smsCountry: job.smsCountry || null,
    smsActualCost: job.smsActualCost || null,
    smsCanGetAnotherSms: job.smsCanGetAnotherSms == null ? null : Boolean(job.smsCanGetAnotherSms),
    smsStatus: job.smsStatus || null,
    smsError: sanitizeJob(job, job.smsError) || null,
    lastAuthAutomated: Boolean(job.lastAuthAutomated),
    lastAuthAutomationReason: job.lastAuthAutomationReason || null,
    lastAuthAutomatedAt: job.lastAuthAutomatedAt || null,
    lastAuthRequirements: job.lastAuthRequirements
      && typeof job.lastAuthRequirements === "object"
      ? { ...job.lastAuthRequirements }
      : null,
    attempt: Number(job.attempt || 1),
  };
}

function viewJob(row) {
  const view = row.view && typeof row.view === "object" ? row.view : {};
  return {
    ...view,
    ...(needsPromotionRecheck(view.promotion)
      ? { promotion: promotionForJob(view) } : {}),
    id: String(row.id),
    scope: String(row.scope || view.scope || ""),
    email: String(row.email || view.email || ""),
    authorizationProfile: normalizeAuthorizationProfile(view.authorizationProfile),
    status: String(row.status || view.status || ""),
    createdAt: view.createdAt || row.created_at || null,
    updatedAt: view.updatedAt || row.updated_at || null,
  };
}

function selectionView(job) {
  return {
    ...selectionJob(job),
    authorizationProfile: normalizeAuthorizationProfile(job.authorizationProfile),
    completedAt: job.completedAt || null,
    updatedAt: job.updatedAt || null,
  };
}

function toJsonSafe(value, seen = new WeakSet(), key = "") {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "function" || RUNTIME_KEYS.has(key)) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __buffer: Buffer.from(value).toString("base64") };
  if (value instanceof Set) return [...value].map((item) => toJsonSafe(item, seen, ""));
  if (value instanceof Map) return [...value.entries()].map(([k, item]) => [k, toJsonSafe(item, seen, "")]);
  if (typeof value !== "object") return null;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => toJsonSafe(item, seen, "")).filter((item) => item !== undefined);
  const result = {};
  for (const [name, item] of Object.entries(value)) {
    const safe = toJsonSafe(item, seen, name);
    if (safe !== undefined) result[name] = safe;
  }
  seen.delete(value);
  return result;
}

function revive(value, topLevel = true) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => revive(item, false));
  if (value.__buffer) return Buffer.from(value.__buffer, "base64");
  const result = {};
  for (const [key, item] of Object.entries(value)) result[key] = revive(item, false);
  if (topLevel) {
    result.mailSeenCandidateKeys = new Set(result.mailSeenCandidateKeys || []);
    result.mailCandidateCounts = new Map(result.mailCandidateCounts || []);
    result.child = null;
    result.metadataWritePromise = null;
    result.mailPollToken = null;
    result.mailPollRunning = false;
  }
  return result;
}

function parseJson(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}
