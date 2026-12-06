import {
  errorDetailsFromPayload,
  errorFrom,
  jsonObject,
  normalizeFetchError,
  text,
} from "./errors.mjs";

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function responseContentType(response) {
  return text(response?.headers?.get?.("content-type")).toLowerCase();
}

function parseSseEvents(body, status) {
  const events = [];
  const blocks = body.split(/\r?\n(?:\r?\n)+/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""));
    if (!dataLines.length) continue;
    const data = dataLines.join("\n").trim();
    if (!data || data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      throw errorFrom("上游 SSE 响应格式异常", {
        status,
        code: "invalid_response",
      });
    }
  }
  return events;
}

function parseNdjsonEvents(body, status) {
  const events = [];
  for (const line of body.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    try {
      events.push(JSON.parse(line));
    } catch {
      throw errorFrom("上游 NDJSON 响应格式异常", {
        status,
        code: "invalid_response",
      });
    }
  }
  return eventPayload(events);
}

function eventPayload(events) {
  const last = jsonObject(events.at(-1));
  return {
    __events: events,
    ...(last.type === "result" ? jsonObject(last.payload) : last),
  };
}

export async function responsePayload(response, {
  signal,
  maxBytes = MAX_RESPONSE_BYTES,
} = {}) {
  let body = "";
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const cancelReader = () => {
      reader.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", cancelReader, { once: true });
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const { value, done } = await reader.read();
        if (done) {
          body += decoder.decode();
          break;
        }
        bytes += value?.byteLength || 0;
        if (bytes > maxBytes) {
          throw errorFrom("上游响应体积超过限制", {
            status: 413,
            code: "response_too_large",
          });
        }
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      signal?.removeEventListener("abort", cancelReader);
    }
  } else {
    body = await response.text();
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw errorFrom("上游响应体积超过限制", {
        status: 413,
        code: "response_too_large",
      });
    }
  }

  const contentType = responseContentType(response);
  const trimmed = body.trim();
  if (!trimmed) return {};

  if (contentType.includes("text/event-stream") || /^data:\s*/m.test(trimmed)) {
    const events = parseSseEvents(body, response.status);
    return eventPayload(events);
  }

  if (contentType.includes("application/x-ndjson")) {
    return parseNdjsonEvents(trimmed, response.status);
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 1) return parseNdjsonEvents(trimmed, response.status);
    throw errorFrom("上游响应不是有效 JSON", {
      status: response.status,
      code: "invalid_response",
    });
  }
}

export async function fetchWithTimeout(fetchImpl, url, options, {
  signal,
  timeoutMs,
  maxBytes = MAX_RESPONSE_BYTES,
  parse = responsePayload,
} = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (signal?.aborted) {
    controller.abort();
    clearTimeout(timer);
    throw normalizeFetchError(new Error("aborted"), { aborted: true });
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    const payload = await parse(response, {
      signal: controller.signal,
      maxBytes,
    });
    if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
    return { response, payload };
  } catch (error) {
    throw normalizeFetchError(error, {
      aborted: signal?.aborted === true,
      timedOut,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function endpointWithSuffix(raw, suffix) {
  const value = text(raw);
  if (!value) return "";
  try {
    const url = new URL(value);
    const pathname = url.pathname.replace(/\/+$/, "");
    if (pathname.endsWith("/lookup") || pathname.endsWith("/codes")) {
      url.pathname = pathname.replace(/\/(?:lookup|codes)$/, `/${suffix}`);
    } else {
      url.pathname = `${pathname}/${suffix}`;
    }
    return url.toString();
  } catch {
    throw errorFrom("上游地址配置无效", {
      status: 500,
      code: "invalid_upstream_url",
    });
  }
}

export function createHttpTransport({ fetchImpl }) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("createStudioNetwork 需要可用的 fetchImpl");
  }

  async function postJson(url, {
    body,
    headers = {},
    signal,
    timeoutMs = 30_000,
    contentType = "application/json",
  } = {}) {
    const { response, payload } = await fetchWithTimeout(fetchImpl, url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        "Content-Type": contentType,
        ...headers,
      },
      body: contentType === "application/json" ? JSON.stringify(body) : body,
    }, { signal, timeoutMs });
    if (!response.ok) {
      const details = errorDetailsFromPayload(payload, response.status);
      throw errorFrom(details.message, details);
    }
    return payload;
  }

  return { postJson, endpointWithSuffix };
}
