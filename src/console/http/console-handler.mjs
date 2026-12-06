export function createConsoleHttpHandler({
  web,
  handleApi,
  host,
  port,
  sendJson,
}) {
  if (!web || typeof handleApi !== "function" || typeof sendJson !== "function") {
    throw new TypeError("createConsoleHttpHandler requires web, handleApi and sendJson");
  }

  return async function handle(req, res) {
    try {
      enforceUtf8ContentType(res);
      const requestUrl = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
      if (requestUrl.pathname === "/privacy-reset" && req.method === "GET") {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Clear-Site-Data", '"cache"');
        res.writeHead(204);
        res.end();
        return;
      }
      if (requestUrl.pathname.startsWith("/api/")) {
        await handleApi(req, res, requestUrl);
        return;
      }
      await web.handle(req, res, (error) => {
        sendJson(res, error.status || 500, { error: error.message || "Page rendering failed" });
      });
    } catch (error) {
      if (error.retryAfter) res.setHeader("Retry-After", String(error.retryAfter));
      sendJson(res, error.status || 500, { error: error.message || "Internal server error", code: error.code });
    }
  };
}

function enforceUtf8ContentType(res) {
  const setHeader = res.setHeader;
  res.setHeader = function setUtf8Header(name, value) {
    if (String(name).toLowerCase() === "content-type") value = addUtf8Charset(value);
    return setHeader.call(this, name, value);
  };
}

function addUtf8Charset(value) {
  if (typeof value !== "string" || /;\s*charset=/i.test(value)) return value;
  if (/^(?:text\/(?:html|css|javascript|plain)|application\/(?:javascript|json))(?:\s*;|$)/i.test(value)) {
    return `${value}; charset=utf-8`;
  }
  return value;
}
