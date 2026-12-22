import { readJson, sendJson } from "./responses.mjs";

// 仅接收已有任务的引用，不接收任意 URL、AT 或客户端工作区身份。
export function createPromotionApi({ promotions }) {
  return async function handlePromotions(req, res, url, principal) {
    const match = /^\/api\/jobs\/([a-f0-9-]+)\/promotions\/check$/.exec(url.pathname);
    const batch = url.pathname === "/api/jobs/promotions/check-batch";
    if (!match && !batch) return false;
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed" });
      return true;
    }
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((field) => !batch || field !== "ids")) {
      throw Object.assign(new Error("优惠检测仅接受任务 ID"), { status: 400 });
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    try {
      const result = batch
        ? await promotions.batch(body.ids, principal, { signal: controller.signal })
        : await promotions.check(match[1], principal, { signal: controller.signal });
      if (!controller.signal.aborted && !res.destroyed) sendJson(res, 200, result);
    } finally {
      req.off("aborted", abort);
      res.off("close", abort);
    }
    return true;
  };
}
