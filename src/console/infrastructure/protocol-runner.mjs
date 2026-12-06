import { spawn } from "node:child_process";

export function createProtocolRunner({ spawnImpl = spawn, executable = process.execPath } = {}) {
  return {
    start(scriptPath, args = [], options = {}) {
      if (!scriptPath) throw new TypeError("protocol script path is required");
      return spawnImpl(executable, [scriptPath, ...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: options.stdio || ["pipe", "pipe", "pipe"],
      });
    },
  };
}
