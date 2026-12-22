import { consoleFetch } from "../../api/console-client.mjs";
import { buildAuthorizationCopyText } from "../../lib/authorization-copy.mjs";

// 按单任务下载接口的已有权限读取；列表接口仍不携带 Session、Cookie 或 AT。
export async function loadAuthorizationCopyText(jobs, kind, {
  fetchImpl = consoleFetch,
  signal,
  assertCurrent = () => {},
} = {}) {
  if (!jobs?.length || jobs.some((job) => !job.canDownload)) {
    throw new Error("请只勾选已有授权结果的账号");
  }
  if (kind === "session" && jobs.some((job) =>
    (job.resultAuthorizationMode || job.authorizationMode) !== "web")) {
    throw new Error("复制 Session 需要所选账号全部具有原始 Web Session");
  }
  const entries = [];
  for (let offset = 0; offset < jobs.length; offset += 4) {
    signal?.throwIfAborted();
    assertCurrent();
    const group = await Promise.all(jobs.slice(offset, offset + 4).map(async (job) => {
      const response = await fetchImpl(`/api/jobs/${encodeURIComponent(job.id)}/download`, { signal });
      if (!response.ok) throw new Error(`读取所选授权结果失败（HTTP ${response.status}）`);
      let data;
      try { data = await response.json(); }
      catch { throw new Error("所选授权结果不是完整 JSON，请重新获取结果"); }
      return { email: job.email, data };
    }));
    signal?.throwIfAborted();
    assertCurrent();
    entries.push(...group);
  }
  return buildAuthorizationCopyText(entries, kind);
}
