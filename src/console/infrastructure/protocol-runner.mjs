import { spawn } from "node:child_process";

export function createProtocolRunner({
  spawnImpl = spawn,
  terminateSpawnImpl = spawn,
  killImpl = process.kill,
  terminateImpl,
  executable = process.execPath,
  platform = process.platform,
} = {}) {
  const terminateProcess = terminateImpl || ((child, signal) => {
    if (!Number.isInteger(child?.pid) || child.pid <= 0) {
      throw new TypeError("protocol child PID is required");
    }
    if (platform === "win32") {
      return terminateWindowsProcessTree(child, terminateSpawnImpl);
    }
    try {
      killImpl(-child.pid, signal);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  });

  return Object.freeze({
    start(scriptPath, args = [], options = {}) {
      if (!scriptPath) throw new TypeError("protocol script path is required");
      return spawnImpl(executable, [scriptPath, ...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: options.stdio || ["pipe", "pipe", "pipe"],
        detached: platform !== "win32",
        windowsHide: true,
      });
    },
    terminate(child, signal = "SIGTERM") {
      return terminateProcess(child, signal);
    },
  });
}

function terminateWindowsProcessTree(child, spawnImpl) {
  return new Promise((resolve, reject) => {
    const terminator = spawnImpl("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      terminator.kill?.("SIGKILL");
      reject(Object.assign(
        new Error(`taskkill timed out while terminating protocol process tree ${child.pid}`),
        { code: "ERR_PROTOCOL_TERMINATE_TIMEOUT" },
      ));
    }, 5_000);

    const settle = (operation) => {
      clearTimeout(timer);
      operation();
    };
    terminator.once("error", (error) => settle(() => reject(error)));
    terminator.once("close", (code, signal) => settle(() => {
      if (code === 0 || childExited(child)) {
        resolve();
        return;
      }
      reject(Object.assign(
        new Error(`taskkill failed for protocol process tree ${child.pid} (${signal || code})`),
        { code: "ERR_PROTOCOL_TERMINATE_FAILED" },
      ));
    }));
  });
}

function childExited(child) {
  return (
    (child?.exitCode !== null && child?.exitCode !== undefined)
    || Boolean(child?.signalCode)
  );
}
