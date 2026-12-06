import http from "node:http";
import { createAccessService } from "../access/service.mjs";
import { createNetworkAdmission } from "../access/network-admission.mjs";
import { createWebServer } from "../web-server.mjs";
import { createStudioCompat } from "../studio-compat.mjs";
import { createStudioNetwork } from "../studio-network.mjs";
import { redactSensitive } from "../redact.mjs";
import { LOGIN_TOTP_SECRET } from "../../shared/auth-contract.mjs";
import { readConsoleConfig } from "./config.mjs";
import { createJobLocks } from "./application/job-locks.mjs";
import { createJobService } from "./application/job-service.mjs";
import { createInputParser } from "./application/input-parser.mjs";
import { createJobOutcomes } from "./application/job-outcomes.mjs";
import { createMailAutomation } from "./application/mail-automation.mjs";
import { createSmsAutomation } from "./application/sms-automation.mjs";
import { createSub2ApiService } from "./application/sub2api-service.mjs";
import { createJobRepository } from "./infrastructure/job-repository.mjs";
import { createDatabaseMonitorStore } from "./infrastructure/database-monitor-store.mjs";
import { createDatabaseJobPersistence } from "./infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "./infrastructure/job-record-store.mjs";
import { createAccessStore } from "./infrastructure/access-store.mjs";
import { createDatabase, readDatabaseConfig } from "./infrastructure/database.mjs";
import { createSecretBox, loadMasterKey } from "./infrastructure/secret-box.mjs";
import { createMailboxFetch } from "./infrastructure/mailbox-fetch.mjs";
import { createProtocolRunner } from "./infrastructure/protocol-runner.mjs";
import { closeHttpServer, consoleUrls, listen } from "./infrastructure/http-server.mjs";
import { createConsoleHttpHandler } from "./http/console-handler.mjs";
import { createConsoleApi, consoleFeatures } from "./http/console-api.mjs";
import { readJson, sendJson } from "./http/responses.mjs";
import { newSmsState, normalizeProxyUrl, restoredSmsState, sanitizeJob } from "./domain/job-policy.mjs";
import { validMailUrl } from "./domain/mail-config.mjs";
import { isActiveStatus } from "./domain/job-state.mjs";
import { DirectTlsProfileCatalog } from "../tls-transport.mjs";

// 每个实例拥有独立状态与资源；创建时不监听端口、不运行任务、不启动计时器。
export async function createConsoleApplication(options = {}) {
  const env = options.env || process.env;
  const config = readConsoleConfig(options, env);
  const jobs = new Map();
  const locks = createJobLocks();
  const repository = createJobRepository({ outputRoot: config.outputRoot });
  const secrets = options.secretBox || createSecretBox(await loadMasterKey({ env, key: options.masterKey }));
  const tlsProfileCatalog = options.fingerprintCatalog || new DirectTlsProfileCatalog();
  let backendUnavailable = false;
  let admission;
  const database = options.database || createDatabase({
    ...readDatabaseConfig(options, env),
    onUnavailable: () => {
      if (backendUnavailable || closing) return;
      backendUnavailable = true;
      tasks.pause();
      // 不在出错查询里等待会再次写库的收尾，避免故障清理递归死锁。
      void Promise.allSettled([admission?.close(), sub2api.close(), studio?.close(), tasks.close()]);
    },
  });
  const accessStore = createAccessStore({ database });
  const access = createAccessService({
    store: accessStore,
    secrets,
    env,
    features: consoleFeatures(),
    fingerprintProfiles: () => tlsProfileCatalog.list(),
  });
  const fingerprints = Object.freeze({
    select: () => access.selectFingerprintProfile({
      random: options.fingerprintRandom || Math.random,
    }),
  });
  let lifecycle = "created";
  let closing = false;
  let startPromise;
  let closePromise;
  let disposePromise;
  let server = null;
  let web = null;
  let handle = null;
  let studio = null;
  let address = null;
  const isClosing = () => closing || lifecycle === "closed";
  const mail = createMailAutomation({
    submitCode: (...args) => tasks.submitMail(...args),
    fetchForJob: (_job, configured) => createMailboxFetch({
      trustedUrl: configured ? access.getSettings().integrations.mail?.url : "",
    }),
  });
  const input = createInputParser({
    getMailRequestConfig: mail.getConfig, validateMailApiUrl: validMailUrl, loginTotpSecret: LOGIN_TOTP_SECRET,
  });
  const persistence = createDatabaseJobPersistence({
    jobs, outputRoot: config.outputRoot, repository,
    recordStore: createJobRecordStore({ database }), secrets,
    input: { normalizeTotpSecret: input.normalizeTotpSecret, normalizeProxyUrl },
    sms: { newState: newSmsState, restoredState: restoredSmsState },
    diagnostics: { sanitizeJob },
  });
  const sms = createSmsAutomation({
    persistence, withLock: locks.run,
    submitInputLocked: (...args) => tasks.submitAutomationLocked(...args),
    providerOptions: config.smsProviderOptions,
    pollIntervalMs: config.smsPollIntervalMs, timeoutMs: config.smsPollTimeoutMs,
  });
  const tasks = createJobService({
    jobs, locks, config, repository, persistence, input, mail, sms, isClosing, access, fingerprints,
    networkCount: (scope) => admission?.count(scope) || 0,
    runner: createProtocolRunner({
      spawnImpl: options.spawnImpl,
      terminateImpl: options.terminateProtocolProcess,
    }),
    onSuccess: (job) => sub2api.finishSuccess(job),
    onFailure: (job) => sub2api.finishFailure(job),
  });
  const outcomes = createJobOutcomes({ resolve: tasks.resolve, persistence });
  const monitorPrincipal = { kind: "admin", id: "admin", scope: "admin:admin" };
  const monitorTasks = {
    find: (email) => tasks.find(email, monitorPrincipal),
    resolve: (ids) => tasks.resolve(ids, monitorPrincipal),
    withLock: tasks.withLock,
    relogin: (job, body, context) => tasks.relogin(job, body, monitorPrincipal, context),
    async *iterate() {
      for (let page = 1, pages = 1; page <= pages; page += 1) {
        const result = await persistence.query(monitorPrincipal.scope, page);
        pages = result.pagination.totalPages;
        for (const job of result.jobs) yield await tasks.get(job.id, monitorPrincipal);
      }
    },
  };
  const sub2api = createSub2ApiService({
    config, tasks: monitorTasks, persistence, outcomes, isClosing,
    fetchImpl: options.fetchImpl,
    runBackgroundNetwork: async (operation) => admission.run({
      principal: await access.checkScope(monitorPrincipal.scope, "sub2api_upload"),
      module: "sub2api_upload", operation,
    }),
    monitorStore: createDatabaseMonitorStore({
      database, secrets, getConfig: () => access.getSettings().integrations.sub2api,
    }),
  });
  admission = createNetworkAdmission({
    maxConcurrency: () => access.getSettings().limits.network,
    countProtocol: (scope) => tasks.countActive(scope),
    checkScope: (scope, module) => access.checkScope(scope, module),
  });
  const network = createStudioNetwork({
    env, access, admission, fetchImpl: options.fetchImpl,
    loadMfaSecret: async (email, principal) => (await persistence.loadCredentials(email, principal.scope)).totpSecret || null,
  });
  let reconcileTimer;
  let appliedMailConfig;
  let appliedMonitorConfig;
  function applyMailConfig() {
    const value = access.getSettings().integrations.mail || {};
    const serialized = JSON.stringify(value);
    if (serialized !== appliedMailConfig) {
      mail.configure(value);
      appliedMailConfig = serialized;
    }
  }
  async function applyMonitorConfig() {
    const settings = access.getSettings();
    const value = settings.integrations.sub2api;
    const enabled = value?.monitorEnabled === true && settings.policies.sub2api_upload !== "off";
    const serialized = JSON.stringify({ enabled, config: value });
    if (serialized !== appliedMonitorConfig) {
      await sub2api.configure({ enabled, config: value });
      appliedMonitorConfig = serialized;
    }
  }
  const unsubscribe = access.subscribe(async (reason) => {
    if (reason?.scope && (reason.rotate || reason.revoked)) {
      admission.cancelScope(reason.scope);
      // cancelScope 同步失效运行代次，然后才等待锁内清理。
      await tasks.cancelScope(reason.scope);
    }
    applyMailConfig();
    await applyMonitorConfig();
    await Promise.all([tasks.reconcile(), admission.reconcile()]);
  });

  function dispose() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      tasks.pause();
      clearInterval(reconcileTimer);
      unsubscribe();
      const httpClosed = closeHttpServer(server);
      const results = await Promise.allSettled([
        sub2api.close(), mail.close(), sms.close(), studio?.close(), admission.close(),
      ]);
      results.push(...await Promise.allSettled([tasks.close()]));
      results.push(...await Promise.allSettled([persistence.close(), web?.close(), httpClosed]));
      results.push(...await Promise.allSettled([access.close(), database.close()]));
      locks.clear();
      server = null;
      web = null;
      handle = null;
      studio = null;
      address = null;
      const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "控制台资源清理失败");
    })();
    return disposePromise;
  }

  function start() {
    if (isClosing()) return Promise.reject(lifecycleError());
    if (lifecycle === "started") return Promise.resolve(address);
    if (startPromise) return startPromise;
    lifecycle = "starting";
    startPromise = (async () => {
      try {
        await database.start();
        await access.initialize();
        applyMailConfig();
        web = await createWebServer({ root: config.webRoot, production: config.production, hmrPort: config.hmrPort });
        if (isClosing()) throw lifecycleError();
        studio = createStudioCompat({
          readJson, sendJson, withEmailJobLock: tasks.withLock, access,
          startStudio: tasks.startStudio,
          submitJobInput: tasks.submitLocked, cancelJob: tasks.cancelStudio,
          publicJob: tasks.present, network, sanitize: redactSensitive,
        });
        const api = createConsoleApi({ access, tasks, sms, sub2api, outcomes, studio, admission });
        handle = createConsoleHttpHandler({
          web, host: config.host, port: config.port, sendJson,
          handleApi: (req, res, url) => {
            if (url.pathname === "/api/health/live") return sendJson(res, 200, { status: "alive" });
            if (url.pathname === "/api/health/ready") {
              return sendJson(res, database.healthy && !backendUnavailable && !closing ? 200 : 503, {
                status: database.healthy && !backendUnavailable && !closing ? "ready" : "unavailable",
              });
            }
            return closing || backendUnavailable
              ? sendJson(res, 503, { error: "后台服务暂不可用，本地工具仍可使用" }) : api(req, res, url);
          },
        });
        server = http.createServer(handle);
        await repository.ensureRoot();
        await sub2api.initialize();
        await applyMonitorConfig();
        await persistence.restore();
        if (isClosing()) throw lifecycleError();
        address = await listen(server, config.port, config.host);
        if (isClosing()) throw lifecycleError();
        lifecycle = "started";
        tasks.start();
        sub2api.start();
        reconcileTimer = setInterval(() => { void admission.reconcile().catch(() => {}); }, 1_000);
        reconcileTimer.unref();
        if (options.logStartup !== false) {
          for (const url of consoleUrls(config.host, address.port)) console.log(`[ok] Sub Convert workspace: ${url}`);
          console.log(`[info] Output directory: ${config.outputRoot}`);
        }
        return address;
      } catch (error) {
        closing = true;
        await dispose().catch((cleanupError) => { error.cause ||= cleanupError; });
        lifecycle = "closed";
        throw error;
      }
    })();
    return startPromise;
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    lifecycle = "closing";
    closePromise = (async () => {
      await startPromise?.catch(() => {});
      try { await dispose(); }
      finally { lifecycle = "closed"; }
    })();
    return closePromise;
  }

  return {
    config, start, close,
    get server() { return server; },
    get handle() { return handle; },
    getState() {
      return {
        lifecycle, started: lifecycle === "started", shuttingDown: closing,
        jobCount: jobs.size, activeJobCount: [...jobs.values()].filter((job) => isActiveStatus(job.status)).length,
        backendReady: database.healthy && !backendUnavailable, networkActive: admission.activeCount(),
        database: database.metrics(),
      };
    },
  };
}

function lifecycleError() {
  return Object.assign(new Error("Console application cannot be started after close()"), { code: "ERR_CONSOLE_LIFECYCLE" });
}
