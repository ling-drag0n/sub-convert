import { validSub2ApiResult } from "../../../../shared/sub2api-receipt.mjs";

function validReceipt(ids, data) {
  const result = data?.result;
  if (data?.selected !== ids.length || !Number.isSafeInteger(data.skipped) || data.skipped < 0
    || !validSub2ApiResult(result, ids.length - data.skipped)
    || data.uploaded !== result.created + result.updated) return false;
  // 本地可能跳过未完成任务，远端索引只对应实际提交的子集。
  const reported = new Set(result.items.map((item) => item.jobId));
  const submitted = ids.filter((id) => reported.has(id));
  return submitted.length === result.total && result.items.every((item) => submitted[item.index - 1] === item.jobId);
}

export function createUploadReport(selected, eligible) {
  const completedIds = [];
  let localSkipped = selected - eligible;
  let created = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let warnings = 0;
  let firstFailure = "";
  let firstWarning = "";
  let bindingWarning = "";

  function record(ids, data) {
    if (!validReceipt(ids, data)) throw new Error("Sub2API 上传响应格式无效");
    const { result } = data;
    localSkipped += data.skipped;
    created += result.created;
    updated += result.updated;
    skipped += result.skipped;
    failed += result.failed;
    for (const item of result.items) {
      if (item.action === "created" || item.action === "updated") completedIds.push(item.jobId);
      if (item.action === "failed" && !firstFailure) {
        firstFailure = item.message || result.errors?.find((error) => error.index === item.index)?.message || "";
      }
    }
    for (const warning of result.warnings || []) {
      warnings += 1;
      if (warning.source === "binding") bindingWarning ||= warning.message;
      else firstWarning ||= warning.message;
    }
  }

  function feedback(error, interruptedCount = 0) {
    const uploaded = created + updated;
    const rejected = error?.code === "sub2api_rejected" || (error?.status >= 400 && error.status < 500);
    const pending = selected - uploaded - failed - localSkipped - skipped - interruptedCount;
    const message = [
      uploaded ? `已上传 ${uploaded} 条（新建 ${created}，更新 ${updated}）` : "没有确认成功的上传",
      failed && `失败 ${failed} 条${firstFailure ? `：${firstFailure}` : ""}`,
      localSkipped && `跳过未完成任务 ${localSkipped} 条`,
      skipped && `上游跳过 ${skipped} 条`,
      warnings && `警告 ${warnings} 条`,
      bindingWarning,
      firstWarning,
      error && (rejected
        ? `请求被拒绝 ${interruptedCount} 条：${error.message}`
        : `结果未确认 ${interruptedCount} 条：${error.message}，请先核对远端记录`),
      pending && `尚未提交 ${pending} 条`,
    ].filter(Boolean).join("。");
    if (error || (failed && !uploaded)) return { message, tone: "danger" };
    return { message, tone: failed || warnings || skipped || localSkipped ? "warning" : "ok" };
  }
  return { record, feedback, completedIds };
}
