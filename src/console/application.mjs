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
import { createIntegrationSettings } from "./application/integration-settings.mjs";
import { createJobOutcomes } from "./application/job-outcomes.mjs";
import { createMailAutomation } from "./application/mail-automation.mjs";
import { createSmsAutomation } from "./application/sms-automation.mjs";
import { createSub2ApiService } from "./application/sub2api-service.mjs";
import { createProxyPoolProbe } from "./application/proxy-pool-probe.mjs";
import { createJobRepository } from "./infrastructure/job-repository.mjs";
import { createDatabaseMonitorStore } from "./infrastructure/database-monitor-store.mjs";
import { createDatabaseJobPersistence } from "./infrastructure/database-job-persistence.mjs";
import { createJobRecordStore } from "./infrastructure/job-record-store.mjs";
import { createAccessStore } from "./infrastructure/access-store.mjs";
import { createDatabase, readDatabaseConfig } from "./infrastructure/database.mjs";
import { createSecretBox, loadMasterKey } from "./infrastructure/secret-box.mjs";
import { createIntegrationFetch } from "./infrastructure/integration-fetch.mjs";
import { createProtocolRunner } from "./infrastructure/protocol-runner.mjs";
import { createProtocolCapacity } from "./infrastructure/protocol-capacity.mjs";
import { closeHttpServer, consoleUrls, listen } from "./infrastructure/http-server.mjs";
import { createConsoleHttpHandler } from "./http/console-handler.mjs";
import { createConsoleApi, consoleFeatures } from "./http/console-api.mjs";
import { readJson, sendJson } from "./http/responses.mjs";
import { newSmsState, normalizeProxyUrl, restoredSmsState, sanitizeJob } from "./domain/job-policy.mjs";
import { validMailUrl } from "./domain/mail-config.mjs";
import { isActiveStatus } from "./domain/job-state.mjs";
import { DirectTlsProfileCatalog } from "../tls-transport.mjs";
import { createPromotionService } from "./application/promotion-service.mjs";
import { createPromotionClient } from "./infrastructure/promotion-client.mjs";

// 每个实例拥有独立状态与资源；创建时不监听端口、不运行任务、不启动计时器。
export async function createConsoleApplication(options = {}) {
  const env = options.env || process.env;
  const config = readConsoleConfig(options, env);
  const jobs = new Map();
  const locks = createJobLocks();
  const repository = createJobRepository({ outputRoot: config.outputRoot });
  const secrets = options.secretBox || createSecretBox(await loadMasterKey({ env, key: options.masterKey }));
  const tlsProfileCatalog = options.fingerprintCatalog || new DirectTlsProfileCatalog();
  const protocolCapacity = options.protocolCapacity || createProtocolCapacity({ env });
  let backendUnavailable = false;
  let admission;
  const database = options.database || createDatabase({
    ...readDatabaseConfig(options, env),
    onUnavailable: () => {
      if (backendUnavailable || closing) return;
      backendUnavailable = true;
      tasks.pause();
      // 不在出错查询里等待会再次写库的收尾，避免故障清理递归死锁。
      void Promise.allSettled([admission?.close(), sub2api.close(), studio?.close(), tasks.close(), proxyProbe.close(), promotions.close(), protocolCapacity.close()]);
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
    select: (options = {}) => access.selectFingerprintProfile({
      random: options.fingerprintRandom || Math.random,
      excludeProfile: options.excludeProfile || null,
    }),
  });
  const integrations = createIntegrationSettings({ getSettings: () => access.getSettings() });
  const proxyProbe = options.proxyProbe || createProxyPoolProbe({
    getProfiles: () => tlsProfileCatalog.list(),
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
  let capacityLogSignature = "";
  const isClosing = () => closing || lifecycle === "closed";
  const mail = createMailAutomation({
    submitCode: (...args) => tasks.submitMail(...args),
    fetchForRequest: ({ source, configured, url }) => options.integrationFetchImpl || createIntegrationFetch({
      trustedUrl: configured && source === "default" ? url : "",
    }),
  });
  const input = createInputParser({
    validateMailApiUrl: validMailUrl, loginTotpSecret: LOGIN_TOTP_SECRET,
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
    personalFetchImpl: options.integrationFetchImpl,
    pollIntervalMs: config.smsPollIntervalMs, timeoutMs: config.smsPollTimeoutMs,
  });
  const tasks = createJobService({
    jobs, locks, config, repository, persistence, input, mail, sms, isClosing, access, fingerprints, integrations,
    networkCount: (scope) => admission?.count(scope) || 0,
    getProtocolCapacity: (options) => protocolCapacity.snapshot({ ...options, includeResources: false }),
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
      let afterId = "";
      let rows;
      do {
        rows = await persistence.scanIds(monitorPrincipal.scope, afterId);
        for (const row of rows) {
          try { yield await tasks.get(row.id, monitorPrincipal); }
          catch (error) { if (error.status !== 404) throw error; }
        }
        afterId = rows.at(-1)?.id || afterId;
      } while (rows.length === 200);
    },
  };
  const sub2api = createSub2ApiService({
    config, tasks: monitorTasks, persistence, outcomes, isClosing,
    fetchImpl: options.fetchImpl,
    personalFetchImpl: options.integrationFetchImpl,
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
  const promotions = createPromotionService({
    tasks, outcomes, persistence, access, admission, fingerprints,
    client: options.promotionClient || createPromotionClient(),
  });
  let reconcileTimer;
  let appliedMonitorConfig;
  let monitorConfigApply = Promise.resolve();
  async function applyMonitorConfig() {
    const run = monitorConfigApply.then(async () => {
      const settings = access.getSettings();
      const value = settings.integrations.sub2api;
      const enabled = value?.monitorEnabled === true && settings.policies.sub2api_upload !== "off";
      const serialized = JSON.stringify({ enabled, config: value });
      if (serialized !== appliedMonitorConfig) {
        appliedMonitorConfig = undefined;
        await sub2api.configure({ enabled, config: value });
        appliedMonitorConfig = serialized;
      }
    });
    monitorConfigApply = run.catch(() => {});
    return run;
  }
  const unsubscribe = access.subscribe(async (reason) => {
    if (reason?.scope && (reason.rotate || reason.revoked)) {
      admission.cancelScope(reason.scope);
      // cancelScope 同步失效运行代次，然后才等待锁内清理。
      await tasks.cancelScope(reason.scope);
    }
    try {
      await applyMonitorConfig();
    } finally {
      await Promise.all([tasks.reconcile(), admission.reconcile()]);
    }
  });

  function dispose() {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      tasks.pause();
      clearInterval(reconcileTimer);
      unsubscribe();
      const httpClosed = closeHttpServer(server);
      const results = await Promise.allSettled([
        sub2api.close(), mail.close(), sms.close(), studio?.close(), admission.close(), proxyProbe.close(), promotions.close(), protocolCapacity.close(),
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
        // 启动只校验，不隐式迁移；旧库缺少 profile 唯一约束时不开放服务。
        await database.start({ expectedSchemaVersion: 3 });
        await access.initialize();
        web = await createWebServer({ root: config.webRoot, production: config.production, hmrPort: config.hmrPort });
        if (isClosing()) throw lifecycleError();
        studio = createStudioCompat({
          readJson, sendJson, withEmailJobLock: tasks.withLock, access,
          startStudio: tasks.startStudio,
          startWorkspace: tasks.startWorkspace,
          submitJobInput: tasks.submitLocked, cancelJob: tasks.cancelStudio,
           publicJob: tasks.present, network, mail, sanitize: redactSensitive,
        });
        const api = createConsoleApi({
          access, tasks, sms, sub2api, outcomes, studio, admission, proxyProbe,
          integrations, promotions,
        });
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
        try {
          await applyMonitorConfig();
        } catch (error) {
          if (error.code !== "sub2api_monitor_config_failed") throw error;
          // 巡检状态写入失败只暂停巡检，保留管理入口供修复存储后重新保存配置。
          if (options.logStartup !== false) console.error(`[monitor] ${error.message}`);
        }
        await persistence.restore();
        await promotions.recover();
        if (isClosing()) throw lifecycleError();
        address = await listen(server, config.port, config.host);
        if (isClosing()) throw lifecycleError();
        await protocolCapacity.start(() => {
          tasks.schedule();
          const state = protocolCapacity.snapshot({
            configuredLimit: access.getSettings().limits.protocol, active: tasks.countActive(),
          });
          const signature = `${state.configuredLimit}:${state.limit}:${state.reason}`;
          if (options.logStartup !== false && signature !== capacityLogSignature) {
            console.log(`[capacity] protocol configured=${state.configuredLimit} effective=${state.limit} reason=${state.reason}`);
            capacityLogSignature = signature;
          }
        });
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
        protocolCapacity: protocolCapacity.snapshot({
          configuredLimit: access.getSettings().limits.protocol, active: tasks.countActive(),
        }),
      };
    },
  };
}

function lifecycleError() {
  return Object.assign(new Error("Console application cannot be started after close()"), { code: "ERR_CONSOLE_LIFECYCLE" });
}
