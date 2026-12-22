import { useCallback, useState } from "react";
import { consoleJson } from "../../api/console-client.mjs";
import { mergeJobs } from "../model/jobs.mjs";
import { proxyOverride } from "../model/settings.mjs";

export function useJobCreation({
  email,
  setEmail,
  batchText,
  setBatchText,
  page,
  setPage,
  setJobs,
  accountProxyUrl,
  integrations,
  authorizationMode = "oauth",
  setBatchError,
  setError,
  request,
}) {
  const [busy, setBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  const createJob = useCallback(async (event) => {
    event.preventDefault();
    if (!email.trim() || busy) return;
    const controller = request.start("create-job");
    if (!controller) return;
    setBusy(true);
    try {
      const data = await consoleJson("/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          email: email.trim(),
          integrations: { mail: integrations?.mail },
          authorizationMode,
          ...proxyOverride(accountProxyUrl),
        }),
        signal: controller.signal,
      });
      if (!request.isCurrent("create-job", controller)) return;
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs([data.job], current).slice(0, 20));
      setEmail("");
      setError("");
    } catch (error) {
      if (request.isCurrent("create-job", controller)) setError(error.message);
    } finally {
      const current = request.isCurrent("create-job", controller);
      request.finish("create-job", controller);
      if (current) setBusy(false);
    }
  }, [
    accountProxyUrl,
    integrations,
    authorizationMode,
    busy,
    email,
    page,
    request,
    setEmail,
    setError,
    setJobs,
    setPage,
  ]);

  const createBatch = useCallback(async (event) => {
    event.preventDefault();
    if (!batchText.trim() || batchBusy) return;
    const controller = request.start("create-batch");
    if (!controller) return;
    setBatchBusy(true);
    try {
      const data = await consoleJson("/api/jobs/batch", {
        method: "POST",
        body: JSON.stringify({
          text: batchText,
          integrations: { mail: integrations?.mail },
          authorizationMode,
          ...proxyOverride(accountProxyUrl),
        }),
        signal: controller.signal,
      });
      if (!request.isCurrent("create-batch", controller)) return false;
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs(data.jobs, current).slice(0, 20));
      setBatchText("");
      setBatchError?.("");
      setError("");
      return true;
    } catch (error) {
      if (request.isCurrent("create-batch", controller)) setBatchError?.(error.message);
      return false;
    } finally {
      const current = request.isCurrent("create-batch", controller);
      request.finish("create-batch", controller);
      if (current) setBatchBusy(false);
    }
  }, [
    accountProxyUrl,
    integrations,
    authorizationMode,
    batchBusy,
    batchText,
    page,
    request,
    setBatchError,
    setBatchText,
    setError,
    setJobs,
    setPage,
  ]);

  return { busy, batchBusy, createJob, createBatch };
}
