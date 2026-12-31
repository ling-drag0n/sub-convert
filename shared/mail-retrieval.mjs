// 前后端共用列表/正文配置，留空时继续使用直接取码接口。
export function normalizeMailRetrievalConfig(value = {}) {
  const detailUrl = String(value.detailUrl || "").trim();
  const messagesPath = String(value.messagesPath || "").trim();
  if (messagesPath && !/^[\w$-]+(?:\.[\w$-]+)*$/.test(messagesPath)) {
    throw new Error("邮件列表字段请使用 data.messages 这样的点号路径");
  }
  if (detailUrl) {
    const placeholders = [...detailUrl.matchAll(/\{([\w$.-]+)\}/g)];
    if (!placeholders.length) throw new Error("邮件正文地址需要包含 {id} 或 {cursor} 等邮件字段");
    const sample = detailUrl.replace(/\{[\w$.-]+\}/g, "message");
    let url;
    try { url = new URL(sample, "https://mail-template.invalid"); } catch {
      throw new Error("邮件正文地址格式无效");
    }
    if (!/^https?:\/\//i.test(sample) && !sample.startsWith("/")) {
      throw new Error("邮件正文地址请填写完整 URL 或以 / 开头的路径");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error("邮件正文地址必须是 HTTP 或 HTTPS 地址");
    }
  }
  return {
    ...(detailUrl ? { detailUrl } : {}),
    ...(messagesPath ? { messagesPath } : {}),
  };
}

export function mailFieldAt(value, path) {
  return String(path).split(".").reduce((current, key) => (
    current && typeof current === "object" && Object.hasOwn(current, key) ? current[key] : undefined
  ), value);
}
