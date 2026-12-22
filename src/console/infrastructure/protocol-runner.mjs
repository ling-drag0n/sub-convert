import { spawn } from "node:child_process";

import {
  terminateProcessTree,
} from "../../process-tree.mjs";

export function createProtocolRunner({
  spawnImpl = spawn,
  terminateSpawnImpl = spawn,
  killImpl = process.kill,
  terminateImpl,
  executable = process.execPath,
  platform = process.platform,
  procRoot = "/proc",
  readdirSync,
  readFileSync,
  delay,
} = {}) {
  const states = new WeakMap();
  const performTermination = (child, signal) => typeof terminateImpl === "function"
    ? terminateImpl(child, signal)
    : terminateProtocolProcess(child, signal, {
      platform, spawnImpl: terminateSpawnImpl, killImpl,
      procRoot, readdirSync, readFileSync, delay,
    });
  const terminateProcess = (child, signal) => {
    if (typeof terminateImpl !== "function" && (!Number.isInteger(child?.pid) || child.pid <= 0)) {
      throw new TypeError("protocol child PID is required");
    }
    const state = states.get(child);
    if (!state) return performTermination(child, signal);
    if (state.cleanupPromise) return state.cleanupPromise;
    state.expectedTermination = true;
    state.terminationSignal = signal;
    let resolveCleanup;
    let rejectCleanup;
    // 先登记 Promise，再调用可同步触发 exit/close 的注入实现。
    state.cleanupPromise = new Promise((resolve, reject) => {
      resolveCleanup = resolve;
      rejectCleanup = reject;
    });
    state.cleanupPromise.catch(() => {});
    try {
      Promise.resolve(performTermination(child, signal)).then((result) => {
        state.cleanupResult = result;
        resolveCleanup(result);
      }, (error) => {
        state.cleanupError = error;
        rejectCleanup(error);
      });
    } catch (error) {
      state.cleanupError = error;
      rejectCleanup(error);
    }
    return state.cleanupPromise;
  };

  return Object.freeze({
    start(scriptPath, args = [], options = {}) {
      if (!scriptPath) throw new TypeError("protocol script path is required");
      const child = spawnImpl(executable, [scriptPath, ...args], {
        cwd: options.cwd,
        env: {
          ...(options.env || process.env),
          SUB_CONVERT_PROTOCOL_MANAGED: "1",
        },
        stdio: options.stdio || ["pipe", "pipe", "pipe"],
        detached: platform !== "win32",
        windowsHide: true,
      });
      const state = {
        expectedTermination: false,
        terminationSignal: null,
        exit: null,
        cleanupPromise: null,
        cleanupResult: null,
        cleanupError: null,
      };
      states.set(child, state);
      child.once?.("exit", (code, signal) => {
        state.exit = { code, signal };
        if (state.expectedTermination || state.cleanupPromise) return;
        terminateProcess(child, "SIGTERM");
        // The unexpected-exit cleanup is still observable through waitForCleanup(),
        // but must not become an unhandled rejection on an exit-only path.
        state.cleanupPromise.catch(() => {});
      });
      return child;
    },
    terminate(child, signal = "SIGTERM") {
      return terminateProcess(child, signal);
    },
    waitForCleanup(child) {
      return states.get(child)?.cleanupPromise || Promise.resolve();
    },
  });
}

async function terminateProtocolProcess(child, signal, {
  platform,
  spawnImpl,
  killImpl,
  procRoot,
  readdirSync,
  readFileSync,
  delay,
}) {
  if (platform === "win32") {
    try {
      return await terminateProcessTree(child, {
        platform,
        signal,
        spawnImpl,
        killImpl,
        processGroup: false,
        procRoot,
        readdirSync,
        readFileSync,
        delay,
      });
    } catch (error) {
      if (error?.code === "ERR_PROCESS_TREE_TERMINATE_TIMEOUT") {
        throw Object.assign(
          new Error(`taskkill timed out while terminating protocol process tree ${child.pid}`),
          { code: "ERR_PROTOCOL_TERMINATE_TIMEOUT", cause: error },
        );
      }
      if (error?.code === "ERR_PROCESS_TREE_TERMINATE_FAILED") {
        throw Object.assign(
          new Error(`taskkill failed for protocol process tree ${child.pid}`),
          { code: "ERR_PROTOCOL_TERMINATE_FAILED", cause: error },
        );
      }
      throw error;
    }
  }
  try {
    await terminateProcessTree(child, {
      platform,
      signal,
      spawnImpl,
      killImpl,
      processGroup: true,
      procRoot,
      readdirSync,
      readFileSync,
      delay,
    });
  } catch (error) {
    if (
      error?.code === "ERR_PROCESS_GROUP_STOP_TIMEOUT"
      || error?.code === "ERR_PROCESS_TREE_STOP_TIMEOUT"
    ) {
      throw Object.assign(
        new Error(`protocol process group ${child.pid} did not exit after termination`),
        { code: "ERR_PROTOCOL_TERMINATE_TIMEOUT", cause: error },
      );
    }
    throw error;
  }
}
