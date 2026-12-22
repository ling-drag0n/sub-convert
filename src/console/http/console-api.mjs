import { publicSmsProviderDefinitions } from "../../sms-providers.mjs";
import { readJson, sendDownload, sendJson } from "./responses.mjs";
import { createIntegrationSettings } from "../application/integration-settings.mjs";
import { createPromotionApi } from "./promotion-api.mjs";

export function consoleFeatures() {
  return {
    retry: true, regenerate: true, phoneContext: true, batchDownload: true, bulkActions: true,
    pagination: true, uniqueEmail: true, smsProviders: publicSmsProviderDefinitions(),
    queue: true, sourceExport: true, cancelAll: true, sub2apiUpload: true, sub2apiMonitor: true,
    tlsFingerprint: true, totpSetup: true, passwordAdd: true, forceRelogin: true, promotions: true,
  };
}

// 路由只做 HTTP 合同转换，任务状态与外部集成由应用服务处理。
export function createConsoleApi({
  access, tasks: taskService, sms, sub2api, outcomes, studio, admission, proxyProbe, promotions,
  integrations = createIntegrationSettings({ getSettings: () => access.getSettings() }),
}) {
  const handlePromotions = promotions ? createPromotionApi({ promotions }) : null;
  return async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    if (await access.handle(req, res, url)) return;
    if (route === "POST /api/v1/relogin"
      && Object.hasOwn(req.headers || {}, "x-authorization-service-key")) {
      const machinePrincipal = await access.authenticateMachine(req);
      if (!machinePrincipal) {
        throw Object.assign(new Error("机器 Key 无效或缺失"), {
          status: 401, code: "machine_key_invalid",
        });
      }
      access.require(machinePrincipal, "authorization");
      await studio.handle(req, res, url, machinePrincipal);
      return;
    }
    const principal = await access.authenticate(req);
    if (route === "GET /api/v1/studio/capabilities") {
      await studio.handle(req, res, url, principal);
      return;
    }
    if (!principal) throw Object.assign(new Error("请验证 Key 或创建访客会话"), { status: 401 });
    if (!["GET", "HEAD"].includes(req.method)) access.assertWrite(req, principal);
    if (await studio.handle(req, res, url, principal)) return;
    if (await handlePromotions?.(req, res, url, principal)) return;
    const tasks = taskService.forPrincipal(principal);
    switch (route) {
      case "POST /api/admin/proxy-pool/check": {
        access.requireAdmin(principal);
        const body = await readJson(req);
        if (Object.hasOwn(body, "text") && typeof body.text !== "string") {
          throw Object.assign(new Error("代理池 text 必须是多行文本"), { status: 400 });
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        req.once("aborted", abort);
        res.once("close", abort);
        try {
          const result = await proxyProbe.check(
            Object.hasOwn(body, "text") ? body.text : access.getSettings().integrations.proxyUrl,
            { signal: controller.signal },
          );
          if (!res.destroyed) sendJson(res, 200, result);
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
        }
        return;
      }
      case "GET /api/admin/jobs":
        access.requireAdmin(principal);
        sendJson(res, 200, await tasks.queryAdmin(Object.fromEntries(url.searchParams)));
        return;
      case "POST /api/admin/jobs/bulk": {
        access.requireAdmin(principal);
        const body = await readJson(req);
        sendJson(res, 200, await tasks.manageBatch(body.action, body.ids));
        return;
      }
      case "GET /api/jobs":
        sendJson(res, 200, await tasks.query({ page: url.searchParams.get("page") || "1" }));
        return;
      case "POST /api/jobs/query":
        sendJson(res, 200, await tasks.query(await readJson(req)));
        return;
      case "POST /api/jobs/selection": {
        const body = await readJson(req);
        sendJson(res, 200, await tasks.selection(body.cursor, body.emails, false, body));
        return;
      }
      case "POST /api/jobs": {
        const result = await tasks.create(await readJson(req));
        sendJson(res, result.created ? 201 : 200, result);
        return;
      }
      case "POST /api/jobs/batch":
        sendJson(res, 201, await tasks.createBatch(await readJson(req)));
        return;
      case "POST /api/jobs/download-batch":
        sendDownload(res, await outcomes.batch((await readJson(req)).ids, principal));
        return;
      case "POST /api/jobs/export-source":
        access.requireAdmin(principal);
        sendDownload(res, await outcomes.source((await readJson(req)).ids, principal));
        return;
      case "POST /api/jobs/delete-batch":
        sendJson(res, 200, { deleted: await tasks.remove((await readJson(req)).ids) });
        return;
      case "POST /api/jobs/reauthorize-batch":
      case "POST /api/jobs/relogin-batch":
      case "POST /api/jobs/setup-2fa-batch":
      case "POST /api/jobs/add-password-batch": {
        const body = await readJson(req);
        const action = url.pathname.slice("/api/jobs/".length, -"-batch".length);
        const result = await tasks.bulk(action, body.ids, body);
        if (action === "reauthorize") delete result.skipped;
        sendJson(res, 200, result);
        return;
      }
      case "POST /api/jobs/cancel-all":
        sendJson(res, 200, { canceled: await tasks.cancelAll() });
        return;
      case "POST /api/sub2api/groups":
      case "POST /api/sub2api/options": {
        access.require(principal, "sub2api_upload");
        const body = await readJson(req);
        const profile = integrations.sub2api(body.integrations?.sub2api, principal);
        sendJson(res, 200, await admission.run({
          principal, module: "sub2api_upload",
          operation: (signal) => url.pathname.endsWith("/groups")
            ? sub2api.groups(profile.config, signal, profile.source)
            : sub2api.options(profile.config, signal, profile.source),
        }));
        return;
      }
      case "POST /api/sub2api/upload": {
        const body = await readJson(req);
        access.require(principal, "sub2api_upload");
        const selected = await tasks.resolveForUpload(body.ids);
        const profile = integrations.sub2api(body.integrations?.sub2api, principal);
        sendJson(res, 200, await admission.run({
          principal, module: "sub2api_upload",
          operation: (signal) => sub2api.upload(selected, profile.config, signal, profile.source),
        }));
        return;
      }
      case "GET /api/sub2api/monitor":
        access.requireAdmin(principal);
        sendJson(res, 200, sub2api.status());
        return;
      case "POST /api/sub2api/monitor": {
        access.requireAdmin(principal);
        const enabled = (await readJson(req)).enabled === true;
        if (enabled) access.require(principal, "sub2api_upload");
        await access.saveSettings({ integrations: { sub2api: { monitorEnabled: enabled } } });
        sendJson(res, 200, sub2api.status());
        return;
      }
      case "POST /api/sub2api/monitor/check": {
        access.requireAdmin(principal);
        access.require(principal, "sub2api_upload");
        const result = await sub2api.check("manual");
        sendJson(res, 200, { ...sub2api.status(), result });
        return;
      }
      default:
        break;
    }
    const providerMatch = /^\/api\/sms-providers\/([a-z0-9_-]+)\/options$/.exec(url.pathname);
    if (req.method === "POST" && providerMatch) {
      access.require(principal, "sms");
      const body = await readJson(req);
      const profile = integrations.sms(body.integrations?.sms, principal);
      if (profile.providerId !== providerMatch[1]) {
        throw Object.assign(new Error("查询平台与所选短信配置不一致"), { status: 400 });
      }
      sendJson(res, 200, await admission.run({
        principal, module: "sms",
        operation: (signal) => sms.options(profile.providerId, profile.config, signal, {
          source: profile.source, scope: principal.scope,
        }),
      }));
      return;
    }
    const match = /^\/api\/jobs\/([a-f0-9-]+)(?:\/(input|cancel|retry|regenerate|relogin|setup-2fa|add-password|logs|download|sms-number|account-setup-result))?$/.exec(url.pathname);
    if (!match) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }
    const job = await tasks.get(match[1]);
    const action = match[2];
    if (!action && req.method === "GET") {
      sendJson(res, 200, { job: tasks.present(job) });
      return;
    }
    if (!action && req.method === "PATCH") {
      sendJson(res, 200, { job: await tasks.update(job, await readJson(req)) });
      return;
    }
    if (req.method === "GET" && action === "account-setup-result") {
      sendJson(res, 200, await tasks.accountSetupResult(job));
      return;
    }
    if (req.method === "GET" && action === "logs") {
      sendJson(res, 200, { id: job.id, logs: job.logs });
      return;
    }
    if (req.method === "DELETE" && action === "logs") {
      sendJson(res, 200, await tasks.clearLogs(job));
      return;
    }
    if (req.method === "GET" && action === "download") {
      sendDownload(res, await outcomes.single(job));
      return;
    }
    if (req.method === "POST" && action && !["logs", "download", "account-setup-result"].includes(action)) {
      const body = action === "cancel" ? {} : await readJson(req);
      const updated = await tasks.operate(job, action, body);
      sendJson(res, 200, { job: tasks.present(updated) });
      return;
    }
    sendJson(res, 405, { error: "Method not allowed" });
  };
}
