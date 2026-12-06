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
  for (const payload of payloads) {
    if (!Array.isArray(payload?.accounts)) throw new Error("授权结果格式不正确，请重新生成后重试");
    accounts.push(...payload.accounts);
    for (const proxy of payload.proxies || []) {
      if (proxy && typeof proxy === "object") proxies.set(JSON.stringify(proxy), proxy);
    }
  }
  return { accounts, proxies: [...proxies.values()] };
}

export function mergeSourceText(parts) {
  return parts.filter((part) => String(part || "").length > 0).join("\n");
}
