export const ACTION_BATCH_SIZE = 200;

export function splitBatches(ids) {
  const values = [...new Set(ids || [])];
  const batches = [];
  for (let index = 0; index < values.length; index += ACTION_BATCH_SIZE) {
    batches.push(values.slice(index, index + ACTION_BATCH_SIZE));
  }
  return batches;
}

export function mergeDownloadPayloads(payloads) {
  const accounts = [];
  const proxies = new Map();
  const results = [];
  let hasAuthorizationBundle = false;
  let hasWebSession = false;
  for (const payload of payloads) {
    if (payload?.type === "authorization-results") {
      if (!Array.isArray(payload.results)) throw new Error("授权结果格式不正确，请重新生成后重试");
      hasAuthorizationBundle = true;
      for (const result of payload.results) {
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new Error("授权结果格式不正确，请重新生成后重试");
        }
        hasWebSession ||= result.type === "chatgpt-web-session";
        results.push(result);
      }
      continue;
    }
    if (payload?.type === "chatgpt-web-session") {
      hasWebSession = true;
      results.push(payload);
      continue;
    }
    if (payload?.type && payload.type !== "sub2api-data") {
      throw new Error("授权结果格式不正确，请重新生成后重试");
    }
    if (!Array.isArray(payload?.accounts)) {
      throw new Error("授权结果格式不正确，请重新生成后重试");
    }
    results.push(payload);
    accounts.push(...payload.accounts);
    for (const proxy of payload.proxies || []) {
      if (proxy && typeof proxy === "object") proxies.set(JSON.stringify(proxy), proxy);
    }
  }
  if (hasAuthorizationBundle || hasWebSession) {
    return { type: "authorization-results", version: 1, results };
  }
  return { accounts, proxies: [...proxies.values()] };
}

export function mergeSourceText(parts) {
  return parts.filter((part) => String(part || "").length > 0).join("\n");
}
