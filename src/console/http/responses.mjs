import { httpError } from "../domain/job-policy.mjs";

export async function readJson(req) {
  const chunks = [];
  let byteLength = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += bytes.length;
    if (byteLength > 1_000_000) throw httpError(413, "Request body is too large");
    chunks.push(bytes);
  }
  let body;
  try {
    // 合并后再解码，避免 HTTP 分块截断汉字或 emoji 的 UTF-8 字节。
    const raw = Buffer.concat(chunks, byteLength).toString("utf8");
    body = raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(httpError(400, "请求内容必须为 JSON 对象"), { code: "invalid_body" });
  }
  return body;
}

export function sendJson(res, status, data) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

export function sendDownload(res, { body, filename, type }) {
  res.writeHead(200, {
    "content-type": `${type}; charset=utf-8`,
    "content-disposition": `attachment; filename="${filename}"`,
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}
