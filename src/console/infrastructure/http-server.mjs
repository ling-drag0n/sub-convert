import os from "node:os";

export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const failed = (error) => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = () => {
      server.off("error", failed);
      resolve(server.address());
    };
    server.once("error", failed);
    server.once("listening", ready);
    server.listen(port, host);
  });
}

export function closeHttpServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, 3_000);
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections?.();
  });
}

export function consoleUrls(host, port) {
  if (!["0.0.0.0", "::"].includes(host)) {
    return [`http://${host.includes(":") ? `[${host}]` : host}:${port}`];
  }
  const addresses = Object.values(os.networkInterfaces()).flatMap((entries) => entries || [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal).map((entry) => entry.address);
  return [`http://127.0.0.1:${port}`, ...[...new Set(addresses)].map((address) => `http://${address}:${port}`)];
}
