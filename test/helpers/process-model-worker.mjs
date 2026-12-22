import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

// 只模拟有后代的 NDJSON worker；不导入或执行任何授权逻辑。
const runtime = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore", windowsHide: true,
});
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.operation === "close") {
    process.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {} })}\n`, () => process.exit(0));
    return;
  }
  process.stdout.write(`${JSON.stringify({
    id: message.id, ok: true,
    result: { workerPid: process.pid, runtimePid: runtime.pid, workerPgid: pgid(process.pid), runtimePgid: pgid(runtime.pid) },
  })}\n`);
});

function pgid(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[2]);
}
