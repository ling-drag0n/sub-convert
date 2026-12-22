import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_TERMINATE_TIMEOUT_MS = 5_000;
const PROCESS_POLL_INTERVAL_MS = 100;
let psSnapshot = { at: 0, rows: [] };

function usesPsTable(procRoot) {
  return procRoot === "/proc" && ["darwin", "freebsd", "openbsd"].includes(process.platform);
}

export function parsePsProcessTable(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    return match ? [{
      pid: Number(match[1]), parentPid: Number(match[2]),
      processGroupId: Number(match[3]), state: match[4][0],
    }] : [];
  });
}

function readPsProcessTable() {
  if (Date.now() - psSnapshot.at < 25) return psSnapshot.rows;
  try {
    const rows = parsePsProcessTable(execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat="], {
      encoding: "utf8", timeout: 1_000, maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    }));
    if (!rows.length) throw new Error("ps returned an empty process table");
    psSnapshot = { at: Date.now(), rows };
    return rows;
  } catch (error) {
    throw processTableUnavailable(error);
  }
}

function normalizeTimeout(timeoutMs) {
  const value = Number(timeoutMs);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_TERMINATE_TIMEOUT_MS;
}

function processTableUnavailable(cause) {
  return Object.assign(
    new Error("Unix process table is unavailable"),
    { code: "ERR_PROCESS_TABLE_UNAVAILABLE", cause },
  );
}

function parseUnixProcStat(stat) {
  const closeParen = stat.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
  return {
    state: fields[0],
    parentPid: Number(fields[1]),
    processGroupId: Number(fields[2]),
  };
}

function readUnixProcStat(pid, {
  procRoot = "/proc",
  readFileSync = fs.readFileSync,
} = {}) {
  if (usesPsTable(procRoot)) return readPsProcessTable().find((row) => row.pid === Number(pid)) || null;
  try {
    const stat = String(readFileSync(path.join(procRoot, String(pid), "stat"), "utf8"));
    return parseUnixProcStat(stat);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
    throw error;
  }
}

function killUnixProcess(pid, signal, killImpl) {
  try {
    killImpl(Number(pid), signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function exitedWindowsRootResult(childOrPid) {
  if (typeof childOrPid !== "object" || !childExited(childOrPid)) return null;
  return Object.freeze({
    status: "root-exited",
    rootExitCode: childOrPid.exitCode ?? null,
    rootSignal: childOrPid.signalCode || null,
    descendantsVerified: false,
    cleanupVerified: false,
    diagnostic: "root exited before Windows taskkill; descendant cleanup is unverified",
  });
}

export function childExited(child) {
  return (
    (child?.exitCode !== null && child?.exitCode !== undefined)
    || Boolean(child?.signalCode)
  );
}

export function waitForChildExit(child, timeoutMs = 2_000) {
  if (childExited(child)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = setTimeout(() => {
      timer = null;
      child?.off?.("close", onClose);
      reject(Object.assign(
        new Error(`process did not exit after termination (${child?.pid ?? "unknown"})`),
        { code: "ERR_PROCESS_STOP_TIMEOUT" },
      ));
    }, timeoutMs);
    const onClose = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      resolve();
    };
    child?.once?.("close", onClose);
  });
}

export function listUnixDescendantPids(rootPid, {
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const childrenByParent = new Map();
  if (usesPsTable(procRoot)) {
    for (const row of readPsProcessTable()) {
      if (row.state === "Z") continue;
      const children = childrenByParent.get(row.parentPid) || [];
      children.push(row.pid);
      childrenByParent.set(row.parentPid, children);
    }
    return descendantPids(childrenByParent, rootPid);
  }
  let entries;
  try {
    entries = readdirSync(procRoot, { withFileTypes: true });
  } catch (error) {
    throw processTableUnavailable(error);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const stat = String(readFileSync(path.join(procRoot, entry.name, "stat"), "utf8"));
      const parsed = parseUnixProcStat(stat);
      if (!parsed || parsed.state === "Z") continue;
      const parentPid = parsed.parentPid;
      if (!Number.isInteger(parentPid) || parentPid <= 0) continue;
      const children = childrenByParent.get(parentPid) || [];
      children.push(pid);
      childrenByParent.set(parentPid, children);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") throw error;
    }
  }

  return descendantPids(childrenByParent, rootPid);
}

function descendantPids(childrenByParent, rootPid) {
  const result = [];
  const visited = new Set([Number(rootPid)]);
  const visit = (parentPid) => {
    for (const childPid of childrenByParent.get(parentPid) || []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      visit(childPid);
      result.push(childPid);
    }
  };
  visit(Number(rootPid));
  return result;
}

export function terminateUnixProcessGroup(pid, signal = "SIGTERM", killImpl = process.kill) {
  try {
    killImpl(-Number(pid), signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

export async function waitForUnixProcessGroupEmpty(pid, timeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS, {
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const deadline = Date.now() + normalizeTimeout(timeoutMs);
  while (true) {
    const members = listUnixProcessGroupPids(pid, { procRoot, readdirSync, readFileSync });
    if (!members.length) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(PROCESS_POLL_INTERVAL_MS, remaining));
  }
  throw Object.assign(
    new Error(`process group ${pid} did not exit after termination`),
    { code: "ERR_PROCESS_GROUP_STOP_TIMEOUT" },
  );
}

export function listUnixProcessGroupPids(rootPid, {
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const target = Number(rootPid);
  if (!Number.isInteger(target) || target <= 0) return [];
  if (usesPsTable(procRoot)) {
    return readPsProcessTable()
      .filter((row) => row.state !== "Z" && row.processGroupId === target)
      .map((row) => row.pid);
  }
  let entries;
  try {
    entries = readdirSync(procRoot, { withFileTypes: true });
  } catch (error) {
    throw processTableUnavailable(error);
  }
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const stat = String(readFileSync(path.join(procRoot, entry.name, "stat"), "utf8"));
      const parsed = parseUnixProcStat(stat);
      if (parsed?.state === "Z") continue;
      if (parsed?.processGroupId === target) result.push(pid);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") throw error;
    }
  }
  return result;
}

function listUnixTrackedPids(pids, {
  processGroupRootPid = null,
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const alive = new Set();
  for (const pid of pids) {
    const stat = readUnixProcStat(pid, { procRoot, readFileSync });
    if (stat && stat.state !== "Z") alive.add(Number(pid));
  }
  if (processGroupRootPid !== null) {
    for (const pid of listUnixProcessGroupPids(processGroupRootPid, {
      procRoot,
      readdirSync,
      readFileSync,
    })) {
      alive.add(pid);
    }
  }
  return [...alive];
}

async function waitForUnixTrackedPidsEmpty(pids, timeoutMs, {
  processGroupRootPid = null,
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  failureCode = "ERR_PROCESS_TREE_STOP_TIMEOUT",
} = {}) {
  const deadline = Date.now() + normalizeTimeout(timeoutMs);
  while (true) {
    const alive = listUnixTrackedPids(pids, {
      processGroupRootPid,
      procRoot,
      readdirSync,
      readFileSync,
    });
    if (!alive.length) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(PROCESS_POLL_INTERVAL_MS, remaining));
  }
  throw Object.assign(
    new Error(`process tree did not exit after termination (${aliveDescription(pids)})`),
    { code: failureCode },
  );
}

function aliveDescription(pids) {
  return pids.join(",");
}

function sendUnixTermination(pid, descendants, signal, killImpl, processGroup) {
  if (processGroup) terminateUnixProcessGroup(pid, signal, killImpl);
  for (const descendantPid of descendants) {
    killUnixProcess(descendantPid, signal, killImpl);
  }
  if (!processGroup) killUnixProcess(pid, signal, killImpl);
}

export function terminateWindowsProcessTree(
  childOrPid,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS,
) {
  const pid = Number(typeof childOrPid === "object" ? childOrPid?.pid : childOrPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new TypeError("process PID is required");
  }
  const initiallyExited = childExited(childOrPid);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (operation) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      operation();
    };
    const terminator = spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    timer = setTimeout(() => {
      try { terminator.kill?.("SIGKILL"); } catch {}
      finish(() => reject(Object.assign(
        new Error(`taskkill timed out while terminating process tree ${pid}`),
        { code: "ERR_PROCESS_TREE_TERMINATE_TIMEOUT" },
      )));
    }, normalizeTimeout(timeoutMs));
    terminator.once("error", (error) => finish(() => reject(error)));
    terminator.once("close", (code, signal) => finish(() => {
      if (code === 0) {
        resolve();
        return;
      }
      // 根进程可能在 taskkill 启动后退出，Windows 随后返回 128。
      // 这是竞态下的“根已退出、后代未验证”，不能再以清理失败阻断正常收尾。
      if (!initiallyExited && childExited(childOrPid)) {
        resolve(exitedWindowsRootResult(childOrPid) || {
          status: "root-exited",
          rootExitCode: childOrPid.exitCode ?? null,
          rootSignal: childOrPid.signalCode || null,
          descendantsVerified: false,
          cleanupVerified: false,
          diagnostic: "root exited during Windows taskkill; descendant cleanup is unverified",
        });
        return;
      }
      reject(Object.assign(
        new Error(`taskkill failed for process tree ${pid} (${signal || code})`),
        { code: "ERR_PROCESS_TREE_TERMINATE_FAILED" },
      ));
    }));
  });
}

export async function terminateProcessTree(childOrPid, {
  platform = process.platform,
  signal = "SIGTERM",
  killImpl = process.kill,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TERMINATE_TIMEOUT_MS,
  processGroup = false,
  procRoot = "/proc",
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  knownDescendantPids = [],
} = {}) {
  const pid = Number(typeof childOrPid === "object" ? childOrPid?.pid : childOrPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new TypeError("process PID is required");
  }
  if (platform === "win32") {
    const exitedResult = exitedWindowsRootResult(childOrPid);
    if (exitedResult) return exitedResult;
    return terminateWindowsProcessTree(childOrPid, spawnImpl, timeoutMs);
  }

  const scannedDescendants = listUnixDescendantPids(pid, {
    procRoot,
    readdirSync,
    readFileSync,
  });
  const knownDescendants = Array.isArray(knownDescendantPids)
    ? knownDescendantPids
    : [];
  const descendants = [...new Set([
    ...knownDescendants,
    ...scannedDescendants,
  ])].filter((descendantPid) => (
    Number.isInteger(Number(descendantPid))
    && Number(descendantPid) > 0
    && Number(descendantPid) !== pid
  )).map(Number);
  const groupMembers = processGroup
    ? listUnixProcessGroupPids(pid, { procRoot, readdirSync, readFileSync })
    : [];
  const trackedPids = [...new Set([pid, ...descendants, ...groupMembers])];
  const failureCode = processGroup
    ? "ERR_PROCESS_GROUP_STOP_TIMEOUT"
    : "ERR_PROCESS_TREE_STOP_TIMEOUT";

  sendUnixTermination(pid, descendants, signal, killImpl, processGroup);
  try {
    await waitForUnixTrackedPidsEmpty(trackedPids, timeoutMs, {
      processGroupRootPid: processGroup ? pid : null,
      procRoot,
      readdirSync,
      readFileSync,
      delay,
      failureCode,
    });
  } catch (error) {
    if (error?.code !== failureCode) throw error;
    sendUnixTermination(pid, descendants, "SIGKILL", killImpl, processGroup);
    await waitForUnixTrackedPidsEmpty(trackedPids, timeoutMs, {
      processGroupRootPid: processGroup ? pid : null,
      procRoot,
      readdirSync,
      readFileSync,
      delay,
      failureCode,
    });
  }
}
