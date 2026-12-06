// 保持输入顺序，独立记录每项结果，失败不会中止其他账号。
export async function mapConcurrentSettled(items, runItem, concurrency = 2) {
  const entries = Array.from(items || []);
  const results = new Array(entries.length);
  const workers = Math.max(1, Math.min(Math.trunc(Number(concurrency)) || 1, entries.length || 1));
  let nextIndex = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (nextIndex < entries.length) {
      const index = nextIndex++;
      try {
        results[index] = { status: "fulfilled", value: await runItem(entries[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }));
  return results;
}
