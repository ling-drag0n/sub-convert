const ACTIONS = ["created", "updated", "skipped", "failed"];

// 两端按同一份逐项回执核对总数。上游索引从 1 开始，返回顺序不固定。
export function validSub2ApiResult(result, expectedTotal) {
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0 || result?.total !== expectedTotal
    || !Array.isArray(result.items) || result.items.length !== expectedTotal) return false;

  const counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
  const seen = new Set();
  const inRange = (index) => Number.isSafeInteger(index) && index >= 1 && index <= expectedTotal;
  for (const item of result.items) {
    if (!inRange(item?.index) || seen.has(item.index) || !ACTIONS.includes(item.action)) return false;
    if ((item.action === "created" || item.action === "updated")
      && (!Number.isSafeInteger(item.account_id) || item.account_id <= 0)) return false;
    if (item.message !== undefined && typeof item.message !== "string") return false;
    seen.add(item.index);
    counts[item.action] += 1;
  }
  if (ACTIONS.some((action) => result[action] !== counts[action])) return false;
  return [result.warnings, result.errors].every((messages) => messages === undefined
    || (Array.isArray(messages) && messages.every((item) => inRange(item?.index) && typeof item.message === "string")));
}
