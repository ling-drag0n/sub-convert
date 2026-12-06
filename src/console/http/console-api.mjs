import { publicSmsProviderDefinitions } from "../../sms-providers.mjs";
import { readJson, sendDownload, sendJson } from "./responses.mjs";

export function consoleFeatures() {
  return {
    retry: true, regenerate: true, phoneContext: true, batchDownload: true, bulkActions: true,
    pagination: true, uniqueEmail: true, smsProviders: publicSmsProviderDefinitions(),
    queue: true, sourceExport: true, cancelAll: true, sub2apiUpload: true, sub2apiMonitor: true,
    tlsFingerprint: true, totpSetup: true, passwordAdd: true, forceRelogin: true,
  };
}

// 路由只做 HTTP 合同转换，任务状态与外部集成由应用服务处理。
export function createConsoleApi({ access, tasks: taskService, sms, sub2api, outcomes, studio, admission }) {
  return async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    if (await access.handle(req, res, url)) return;
    const principal = await access.authenticate(req);
    if (route === "GET /api/v1/studio/capabilities") {
      await studio.handle(req, res, url, principal);
      return;
    }
    if (!principal) throw Object.assign(new Error("请验证 Key 或创建访客会话"), { status: 401 });
    if (!["GET", "HEAD"].includes(req.method)) access.assertWrite(req, principal);
    if (await studio.handle(req, res, url, principal)) return;
    const tasks = taskService.forPrincipal(principal);
    switch (route) {
      case "GET /api/admin/jobs":
        access.requireAdmin(principal);
        sendJson(res, 200, await tasks.query(url.searchParams.get("page") || "1", null, true));
        return;
      case "GET /api/jobs":
        sendJson(res, 200, await tasks.query(url.searchParams.get("page") || "1"));
        return;
      case "POST /api/jobs/query": {
        const body = await readJson(req);
        sendJson(res, 200, await tasks.query(body.page, body.emails));
        return;
      }
      case "POST /api/jobs/selection": {
        const body = await readJson(req);
        sendJson(res, 200, await tasks.selection(body.cursor, body.emails));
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
        access.requireAdmin(principal);
        sendJson(res, 200, await admission.run({
          principal, module: "sub2api_upload",
          operation: (signal) => sub2api.groups(access.getSettings().integrations.sub2api, signal),
        }));
        return;
      case "POST /api/sub2api/options":
        access.requireAdmin(principal);
        sendJson(res, 200, await admission.run({
          principal, module: "sub2api_upload",
          operation: (signal) => sub2api.options(access.getSettings().integrations.sub2api, signal),
        }));
        return;
      case "POST /api/sub2api/upload": {
        const body = await readJson(req);
        access.require(principal, "sub2api_upload");
        const selected = await tasks.resolve(body.ids);
        sendJson(res, 200, await admission.run({
          principal, module: "sub2api_upload",
          operation: (signal) => sub2api.upload(body.ids, access.getSettings().integrations.sub2api, selected, signal),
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
      access.requireAdmin(principal);
      sendJson(res, 200, await admission.run({
        principal, module: "sms",
        operation: (signal) => sms.options(providerMatch[1], access.getSettings().integrations.sms?.config, signal),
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
    if (req.method === "GET" && action === "account-setup-result") {
      sendJson(res, 200, await tasks.accountSetupResult(job));
      return;
    }
    if (req.method === "GET" && action === "logs") {
      sendJson(res, 200, { id: job.id, logs: job.logs });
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
