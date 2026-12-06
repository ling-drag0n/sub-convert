import fs from "node:fs/promises";
import path from "node:path";

const HASHED_ASSET_PATTERN = /(?:^|[-_.])[A-Za-z0-9][A-Za-z0-9_-]{7,}(?:[-_.]|$)/;

const MIME_TYPES = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".xml", "application/xml; charset=utf-8"],
]);

const HTTP_METHODS = new Set(["GET", "HEAD"]);
const MAX_URL_DECODING_PASSES = 8;

/**
 * 创建前端 HTTP 处理器。
 *
 * 开发模式只在这里动态加载 Vite，并保持 console-server 原有的中间件配置。
 * 生产模式只服务 root/dist 下的构建产物，不依赖 Vite。
 */
export async function createWebServer({ root, production = false, hmrPort } = {}) {
  if (typeof root !== "string" || root.trim() === "") {
    throw new TypeError("createWebServer({ root }) requires a non-empty root path");
  }

  const resolvedRoot = path.resolve(root);
  if (production) {
    const productionRoot = path.join(resolvedRoot, "dist");
    const contentRoot = await prepareProductionRoot(productionRoot);
    return createProductionServer(contentRoot);
  }

  const [{ createServer: createViteServer }, { default: react }] = await Promise.all([
    import("vite"),
    import("@vitejs/plugin-react"),
  ]);
  const vite = await createViteServer({
    root: resolvedRoot,
    configFile: false,
    appType: "spa",
    plugins: [react()],
    server: {
      middlewareMode: true,
      hmr: { port: hmrPort, clientPort: hmrPort },
    },
  });

  let closed = false;
  return {
    handle(req, res, onError) {
      if (closed) {
        respondText(res, 503, "Web server is closed");
        return;
      }
      try {
        vite.middlewares(req, res, (error) => {
          if (error) {
            reportError(error, onError, res);
            return;
          }
          if (!res.writableEnded) {
            reportError(new Error("Vite did not handle the request"), onError, res);
          }
        });
      } catch (error) {
        reportError(error, onError, res);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await vite.close();
    },
  };
}

async function prepareProductionRoot(productionRoot) {
  const indexPath = path.join(productionRoot, "index.html");
  let rootStats;
  try {
    rootStats = await fs.lstat(productionRoot);
  } catch (error) {
    throw missingProductionBuild(indexPath, error);
  }
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw missingProductionBuild(indexPath);
  }

  const canonicalRoot = await fs.realpath(productionRoot).catch((error) => {
    throw missingProductionBuild(indexPath, error);
  });
  const indexFile = await resolveFile(indexPath, canonicalRoot);
  if (!indexFile || indexFile.path !== path.resolve(indexPath)) {
    throw missingProductionBuild(indexPath);
  }
  return { path: productionRoot, canonicalPath: canonicalRoot, index: indexFile };
}

function missingProductionBuild(targetPath, cause) {
  const error = new Error(`Production web build is missing required index.html: ${targetPath}`);
  error.code = "ERR_PRODUCTION_WEB_BUILD_MISSING";
  if (cause) error.cause = cause;
  return error;
}

function createProductionServer(contentRoot) {
  let closed = false;
  return {
    async handle(req, res, onError) {
      if (closed) {
        respondText(res, 503, "Web server is closed");
        return;
      }

      try {
        const request = parseRequest(req);
        if (!HTTP_METHODS.has(req.method)) {
          res.setHeader("Allow", "GET, HEAD");
          respondText(res, 405, "Method Not Allowed");
          return;
        }

        if (request.pathname === "/api" || request.pathname.startsWith("/api/")) {
          respondText(res, 404, "Not Found");
          return;
        }

        const requestedFile = await resolveRequestedFile(contentRoot, request.pathname);
        if (requestedFile) {
          await sendFile(res, req.method, requestedFile, request.pathname);
          return;
        }

        if (isSpaRoute(request.pathname)) {
          await sendFile(res, req.method, contentRoot.index, "/index.html");
          return;
        }

        respondText(res, 404, "Not Found");
      } catch (error) {
        reportError(error, onError, res);
      }
    },
    async close() {
      closed = true;
    },
  };
}

function parseRequest(req) {
  const rawUrl = typeof req.url === "string" ? req.url : "";
  if (!rawUrl.startsWith("/")) {
    throw httpError(400, "Invalid request target");
  }
  if (rawUrl.includes("\\")) {
    throw httpError(400, "Backslash is not allowed in request paths");
  }
  const queryStart = rawUrl.search(/[?#]/);
  const rawPathname = queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart);
  validateDecodedPath(decodePathname(rawPathname));

  let requestUrl;
  try {
    requestUrl = new URL(rawUrl, "http://web-server.invalid");
  } catch (error) {
    throw httpError(400, "Invalid request target", error);
  }

  const pathname = decodePathname(requestUrl.pathname);
  validateDecodedPath(pathname);
  return { pathname: pathname || "/" };
}

function validateDecodedPath(pathname) {
  if (pathname.includes("\0") || pathname.includes("\\") || hasWindowsDriveSegment(pathname)) {
    throw httpError(400, "Invalid request path");
  }
  if (pathname.split("/").some((segment) => segment === "..")) {
    throw httpError(400, "Path traversal is not allowed");
  }
}

function decodePathname(pathname) {
  let decoded = pathname;
  for (let pass = 0; pass < MAX_URL_DECODING_PASSES; pass += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch (error) {
      throw httpError(400, "Invalid URL encoding", error);
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  throw httpError(400, "Request path encoding is too deeply nested");
}

function hasWindowsDriveSegment(pathname) {
  return /(?:^|\/)[A-Za-z]:/.test(pathname);
}

async function resolveRequestedFile(contentRoot, pathname) {
  const relativePath = pathname.replace(/^\/+/, "");
  if (!relativePath || relativePath.split("/").some((segment) => segment === "..")) {
    return null;
  }

  const candidate = path.resolve(contentRoot.path, relativePath);
  if (!isWithin(contentRoot.path, candidate)) return null;
  return resolveFile(candidate, contentRoot.canonicalPath);
}

async function resolveFile(candidate, canonicalRoot) {
  let stats;
  try {
    stats = await fs.stat(candidate);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
  if (!stats.isFile()) return null;

  const canonicalCandidate = await fs.realpath(candidate);
  if (!isWithin(canonicalRoot, canonicalCandidate)) {
    throw httpError(403, "Requested file is outside the web root");
  }
  return {
    path: path.resolve(candidate),
    canonicalPath: canonicalCandidate,
    size: stats.size,
  };
}

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isSpaRoute(pathname) {
  if (pathname === "/") return true;
  const basename = path.posix.basename(pathname);
  return !basename.includes(".");
}

async function sendFile(res, method, file, requestPath) {
  const body = method === "HEAD" ? null : await fs.readFile(file.canonicalPath);
  const size = body?.byteLength ?? (await fs.stat(file.canonicalPath)).size;
  const extension = path.extname(file.path).toLowerCase();
  res.statusCode = 200;
  res.setHeader("Content-Type", MIME_TYPES.get(extension) || "application/octet-stream");
  res.setHeader("Content-Length", String(size));
  res.setHeader("Cache-Control", cacheControlFor(file.path, requestPath));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

function cacheControlFor(filePath, requestPath) {
  if (path.extname(filePath).toLowerCase() === ".html" || requestPath === "/") {
    return "no-cache";
  }
  const basename = path.posix.basename(requestPath);
  if (HASHED_ASSET_PATTERN.test(basename)) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache";
}

function reportError(error, onError, res) {
  if (typeof onError === "function") {
    onError(error);
    if (res.writableEnded || res.headersSent) return;
  }
  if (!res.writableEnded) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    respondText(res, status, status === 500 ? "Internal Server Error" : error.message || "Request failed");
  }
}

function httpError(status, message, cause) {
  const error = new Error(message);
  error.status = status;
  if (cause) error.cause = cause;
  return error;
}

function respondText(res, status, body) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(body)));
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

export default createWebServer;
