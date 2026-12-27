import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULTS = Object.freeze({
  taskPids: 20,
  taskMemoryMb: 160,
  pidsReserve: 32,
  memoryReserveMb: 256,
  cpuFactor: 2,
  refreshMs: 1_000,
});

const EMPTY_RESOURCES = Object.freeze({
  platform: "unknown",
  cgroup: { version: null, path: null },
  pids: { current: null, max: null },
  memory: { current: null, max: null },
  cpu: { quota: null, period: null, cores: null },
  host: { cpuCount: null, memoryCurrent: null, memoryMax: null },
  budgets: {
    taskPids: DEFAULTS.taskPids,
    taskMemoryBytes: DEFAULTS.taskMemoryMb * 1024 * 1024,
    pidsReserve: DEFAULTS.pidsReserve,
    memoryReserveBytes: DEFAULTS.memoryReserveMb * 1024 * 1024,
    cpuFactor: DEFAULTS.cpuFactor,
  },
  capacities: { configured: null, pids: null, memory: null, cpu: null },
  baseline: { pids: null, memory: null },
  sampled: false,
  measuredAt: null,
});

export function createProtocolCapacity({
  env = process.env,
  platform = process.platform,
  cgroupPath = null,
  readFile = fs.readFile,
  cpuCount = () => os.cpus().length,
  availableParallelism = () => os.availableParallelism?.(),
  memoryTotal = () => os.totalmem(),
  memoryFree = () => os.freemem(),
  sampleResources = null,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  now = () => Date.now(),
} = {}) {
  const options = readOptions(env);
  let resources = cloneResources({ ...EMPTY_RESOURCES, platform }, options);
  let timer = null;
  let closed = false;
  let inflight = null;
  let started = false;
  let callback = null;
  let lastSignature = "";
  let cgroupCache = null;

  async function refresh() {
    if (closed) return snapshot();
    if (inflight) return inflight;
    inflight = (async () => {
      const sampled = sampleResources
        ? await sampleResources({ options, platform, cgroupPath })
        : await collectResources({
          platform,
          cgroupPath,
          cgroup: cgroupCache,
          readFile,
          cpuCount,
          availableParallelism,
          memoryTotal,
          memoryFree,
          options,
          now,
        });
      const next = sampled?.resources || sampled;
      if (sampled?.cgroupDescriptor) cgroupCache = sampled.cgroupDescriptor;
      const normalized = normalizeResources(next, platform, options);
      normalized.baseline = updateBaseline(resources, normalized);
      normalized.sampled = hasValidSample(normalized);
      resources = cloneResources(normalized, options);
      const current = snapshot();
      const { measuredAt, ...signatureResources } = current.resources;
      const signature = JSON.stringify({
        limit: current.limit,
        availableSlots: current.availableSlots,
        reason: current.reason,
        resources: signatureResources,
      });
      if (callback && signature !== lastSignature) {
        lastSignature = signature;
        await Promise.resolve(callback(current));
      } else {
        lastSignature = signature;
      }
      return current;
    })();
    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  async function start(onChange = null) {
    if (typeof onChange === "function") callback = onChange;
    if (closed) return snapshot();
    started = true;
    if (!timer && options.refreshMs > 0) {
      timer = setIntervalImpl(() => {
        void refresh().catch(() => {});
      }, options.refreshMs);
      timer?.unref?.();
    }
    return refresh();
  }

  async function close() {
    closed = true;
    started = false;
    if (timer) {
      clearIntervalImpl(timer);
      timer = null;
    }
    if (inflight) await inflight.catch(() => {});
    callback = null;
  }

  function snapshot({ configuredLimit = options.configuredLimit, active = 0, includeResources = true } = {}) {
    const configured = finiteNonNegative(configuredLimit, 0);
    const reserved = Math.max(0, finiteNonNegative(active, 0));
    const capacities = calculateCapacities(resources, Math.floor(reserved));
    const limit = resources.sampled
      ? Math.max(0, Math.floor(Math.min(
        configured,
        options.absoluteCap,
        capacities.pids ?? Infinity,
        capacities.memory ?? Infinity,
        capacities.cpu ?? Infinity,
      )))
      : 0;
    const availableSlots = Math.max(0, limit - Math.floor(reserved));
    const reasons = [];
    if (!resources.sampled) reasons.push("unmeasured");
    if (limit === configured) reasons.push("configured");
    if (limit === options.absoluteCap) reasons.push("absolute");
    if (capacities.pids !== null && capacities.pids <= limit) reasons.push("pids");
    if (capacities.memory !== null && capacities.memory <= limit) reasons.push("memory");
    if (capacities.cpu !== null && capacities.cpu <= limit) reasons.push("cpu");
    if (!reasons.length) reasons.push("fallback");
    return {
      limit,
      effectiveLimit: limit,
      availableSlots,
      configuredLimit: configured,
      active: Math.floor(reserved),
      reason: reasons.join("+"),
      ...(includeResources ? { resources: cloneJson({
        ...resources,
        capacities: {
          configured,
          pids: capacities.pids,
          memory: capacities.memory,
          cpu: capacities.cpu,
        },
      }) } : {}),
      started,
      closed,
    };
  }

  return Object.freeze({ start, refresh, snapshot, close });
}

function readOptions(env) {
  return {
    configuredLimit: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_LIMIT, 20, 0),
    taskPids: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_TASK_PIDS, DEFAULTS.taskPids, 1),
    taskMemoryMb: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_TASK_MEMORY_MB, DEFAULTS.taskMemoryMb, 1),
    pidsReserve: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_PIDS_RESERVE, DEFAULTS.pidsReserve, 0),
    memoryReserveMb: parseEnvNumber(
      env.SUB_CONVERT_PROTOCOL_MEMORY_RESERVE_MB,
      DEFAULTS.memoryReserveMb,
      0,
    ),
    cpuFactor: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_CPU_FACTOR, DEFAULTS.cpuFactor, 0.01),
    absoluteCap: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_ABSOLUTE_CAP, 64, 0),
    refreshMs: parseEnvNumber(env.SUB_CONVERT_PROTOCOL_CAPACITY_REFRESH_MS, DEFAULTS.refreshMs, 0),
  };
}

async function collectResources({
  platform,
  cgroupPath,
  cgroup: cachedCgroup,
  readFile,
  cpuCount,
  availableParallelism,
  memoryTotal,
  memoryFree,
  options,
  now,
}) {
  const fallbackCpuCount = finitePositive(await resolveValue(cpuCount), 1);
  const hostCpuCount = finitePositive(
    await resolveValue(availableParallelism),
    fallbackCpuCount,
  );
  const hostMemoryMax = finitePositive(await resolveValue(memoryTotal), 0);
  const hostMemoryFree = finiteNonNegative(await resolveValue(memoryFree), 0);
  const hostMemoryCurrent = hostMemoryMax > 0
    ? Math.max(0, hostMemoryMax - Math.min(hostMemoryMax, hostMemoryFree))
    : null;

  const cgroup = cachedCgroup || await detectCgroup({ platform, cgroupPath, readFile });
  const [pidsCurrent, pidsMax, memoryCurrent, memoryMax, cpu, ancestors] = await Promise.all([
    readFirstNumber(readFile, cgroup.pidsCurrent),
    readLimit(readFile, cgroup.pidsMax),
    readFirstNumber(readFile, cgroup.memoryCurrent),
    readLimit(readFile, cgroup.memoryMax),
    readCpu(readFile, cgroup),
    Promise.all((cgroup.ancestors || []).map(async (parent) => {
      const [currentPids, maxPids, currentMemory, maxMemory, parentCpu] = await Promise.all([
        readFirstNumber(readFile, parent.pidsCurrent), readLimit(readFile, parent.pidsMax),
        readFirstNumber(readFile, parent.memoryCurrent), readLimit(readFile, parent.memoryMax),
        readCpu(readFile, parent),
      ]);
      return {
        pids: { current: currentPids, max: maxPids },
        memory: { current: currentMemory, max: maxMemory }, cpu: parentCpu,
      };
    })),
  ]);
  const pids = effectiveResourcePair({ current: pidsCurrent, max: pidsMax }, ancestors.map((item) => item.pids));
  const memory = effectiveResourcePair({ current: memoryCurrent, max: memoryMax }, [
    ...ancestors.map((item) => item.memory),
    { current: hostMemoryCurrent, max: hostMemoryMax || null },
  ]);
  if (memory.max === null) memory.max = hostMemoryMax || null;
  if (memory.current === null) memory.current = hostMemoryCurrent;
  cpu.cores = Math.min(
    cpu.cores ?? hostCpuCount, hostCpuCount,
    ...ancestors.map((item) => item.cpu.cores).filter((cores) => cores !== null),
  );

  return {
    resources: normalizeResources({
      platform,
      cgroup: { version: cgroup.version, path: cgroup.path },
      pids,
      memory,
      cpu,
      host: {
        cpuCount: hostCpuCount,
        memoryCurrent: hostMemoryCurrent,
        memoryMax: hostMemoryMax || null,
      },
      measuredAt: now(),
    }, platform, options),
    cgroupDescriptor: cgroup,
  };
}

async function detectCgroup({ platform, cgroupPath, readFile }) {
  if (platform !== "linux") {
    return {
      version: null,
      path: cgroupPath || null,
      pidsCurrent: null,
      pidsMax: null,
      memoryCurrent: null,
      memoryMax: null,
      cpuMax: null,
      cpuQuota: null,
      cpuPeriod: null,
    };
  }
  const root = normalizeCgroupRoot(cgroupPath || "/sys/fs/cgroup");
  if (cgroupPath) return detectCgroupAtRoot(root, readFile);

  const procCgroup = await readProcCgroup(readFile);
  if (!procCgroup.present) return detectCgroupAtRoot(root, readFile);

  const parsed = parseProcCgroup(procCgroup.text);
  if (parsed.v2Path !== null) {
    const nestedRoot = safeCgroupJoin(root, parsed.v2Path);
    if (!nestedRoot) return emptyCgroupDescriptor(root);
    const descriptor = await detectCgroupV2(nestedRoot, readFile);
    if (descriptor.version === 2) descriptor.ancestors = cgroupParents(nestedRoot, root).map(cgroupV2Descriptor);
    return descriptor;
  }

  if (Object.keys(parsed.v1Paths).length) {
    return detectCgroupV1(root, parsed.v1Paths, readFile, true);
  }

  // /proc/self/cgroup 存在但没有可用控制器时，不猜测顶层配额。
  return emptyCgroupDescriptor(root);
}

async function detectCgroupAtRoot(root, readFile) {
  const v2 = await detectCgroupV2(root, readFile);
  if (v2.version === 2) return v2;
  return detectCgroupV1(
    root,
    { pids: "pids", memory: "memory", cpu: "cpu" },
    readFile,
  );
}

async function detectCgroupV2(root, readFile) {
  const v2 = cgroupV2Descriptor(root);
  const exists = await Promise.all([
    fileExists(readFile, v2.pidsCurrent),
    fileExists(readFile, v2.pidsMax),
    fileExists(readFile, v2.memoryCurrent),
    fileExists(readFile, v2.memoryMax),
    fileExists(readFile, v2.cpuMax),
  ]);
  return exists.some(Boolean) ? v2 : emptyCgroupDescriptor(root);
}

function cgroupV2Descriptor(root) {
  return {
    version: 2,
    path: root,
    pidsCurrent: `${root}/pids.current`,
    pidsMax: `${root}/pids.max`,
    memoryCurrent: `${root}/memory.current`,
    memoryMax: `${root}/memory.max`,
    cpuMax: `${root}/cpu.max`,
  };
}

async function detectCgroupV1(root, controllerRelativePaths, readFile, appendController = false) {
  const controllerRoot = (controller) => {
    const relative = controllerRelativePaths[controller];
    if (relative === undefined) return null;
    const mountRoot = appendController ? safeCgroupJoin(root, controller) : root;
    return mountRoot ? safeCgroupJoin(mountRoot, relative) : null;
  };
  const pidsRoot = controllerRoot("pids");
  const memoryRoot = controllerRoot("memory");
  let cpuRoot = controllerRoot("cpu");
  let cpuMountRoot = safeCgroupJoin(root, "cpu");
  if (appendController && cpuRoot && !await fileExists(readFile, `${cpuRoot}/cpu.cfs_quota_us`)) {
    const combinedMount = safeCgroupJoin(root, "cpu,cpuacct");
    const combinedRoot = combinedMount && safeCgroupJoin(combinedMount, controllerRelativePaths.cpu);
    if (combinedRoot && await fileExists(readFile, `${combinedRoot}/cpu.cfs_quota_us`)) {
      cpuRoot = combinedRoot;
      cpuMountRoot = combinedMount;
    }
  }
  const v1 = {
    version: 1,
    path: pidsRoot || memoryRoot || cpuRoot || root,
    pidsCurrent: pidsRoot ? `${pidsRoot}/pids.current` : null,
    pidsMax: pidsRoot ? `${pidsRoot}/pids.max` : null,
    memoryCurrent: memoryRoot ? `${memoryRoot}/memory.usage_in_bytes` : null,
    memoryMax: memoryRoot ? `${memoryRoot}/memory.limit_in_bytes` : null,
    cpuQuota: cpuRoot ? `${cpuRoot}/cpu.cfs_quota_us` : null,
    cpuPeriod: cpuRoot ? `${cpuRoot}/cpu.cfs_period_us` : null,
    ancestors: appendController ? [
      ...cgroupParents(pidsRoot, safeCgroupJoin(root, "pids")).map((parent) => ({
        pidsCurrent: `${parent}/pids.current`, pidsMax: `${parent}/pids.max`,
      })),
      ...cgroupParents(memoryRoot, safeCgroupJoin(root, "memory")).map((parent) => ({
        memoryCurrent: `${parent}/memory.usage_in_bytes`, memoryMax: `${parent}/memory.limit_in_bytes`,
      })),
      ...cgroupParents(cpuRoot, cpuMountRoot).map((parent) => ({
        cpuQuota: `${parent}/cpu.cfs_quota_us`, cpuPeriod: `${parent}/cpu.cfs_period_us`,
      })),
    ] : [],
  };
  const exists = await Promise.all([
    fileExists(readFile, v1.pidsCurrent),
    fileExists(readFile, v1.pidsMax),
    fileExists(readFile, v1.memoryCurrent),
    fileExists(readFile, v1.memoryMax),
    fileExists(readFile, v1.cpuQuota),
    fileExists(readFile, v1.cpuPeriod),
  ]);
  return exists.some(Boolean) ? v1 : emptyCgroupDescriptor(v1.path);
}

async function readProcCgroup(readFile) {
  try {
    return { present: true, text: String(await readFile("/proc/self/cgroup", "utf8")) };
  } catch {
    return { present: false, text: "" };
  }
}

function parseProcCgroup(value) {
  const v1Paths = {};
  let v2Path = null;
  for (const line of String(value || "").split(/\r?\n/)) {
    const parts = line.split(":");
    if (parts.length !== 3) continue;
    const controllers = parts[1].split(",").map((item) => item.trim()).filter(Boolean);
    const relativePath = parts[2].trim();
    if (parts[0] === "0" && controllers.length === 0) {
      v2Path = relativePath;
      continue;
    }
    for (const controller of controllers) {
      if (controller === "pids" || controller === "memory" || controller === "cpu") {
        v1Paths[controller] = relativePath;
      }
    }
  }
  return { v2Path, v1Paths };
}

function normalizeCgroupRoot(root) {
  return path.posix.normalize(String(root || "/sys/fs/cgroup").replaceAll("\\", "/"));
}

function safeCgroupJoin(root, relativePath) {
  const base = normalizeCgroupRoot(root);
  const pieces = String(relativePath ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .filter((piece) => piece && piece !== ".");
  if (pieces.some((piece) => piece === "..")) return null;
  return pieces.length ? `${base}/${pieces.join("/")}` : base;
}

function cgroupParents(current, boundary) {
  if (!current || !boundary || !current.startsWith(`${boundary}/`)) return [];
  const parents = [];
  let parent = path.posix.dirname(current);
  while ((parent === boundary || parent.startsWith(`${boundary}/`)) && parents.length < 64) {
    parents.push(parent);
    if (parent === boundary) break;
    parent = path.posix.dirname(parent);
  }
  return parents;
}

function effectiveResourcePair(leaf, parents) {
  const fallback = parents.find((parent) => finitePair(parent.current, parent.max));
  const current = leaf.current ?? fallback?.current ?? null;
  let max = leaf.max;
  if (current !== null) {
    for (const parent of parents) {
      if (!finitePair(parent.current, parent.max)) continue;
      // 父组用量包含兄弟任务；只把其剩余空间折算到当前组，不能只取 max 的最小值。
      const effectiveMax = current + Math.max(0, parent.max - parent.current);
      max = max === null ? effectiveMax : Math.min(max, effectiveMax);
    }
  }
  return { current, max };
}

function emptyCgroupDescriptor(root) {
  return {
    version: null,
    path: root,
    pidsCurrent: null,
    pidsMax: null,
    memoryCurrent: null,
    memoryMax: null,
    cpuMax: null,
    cpuQuota: null,
    cpuPeriod: null,
  };
}

async function readCpu(readFile, cgroup) {
  if (cgroup.cpuMax) {
    const value = await readText(readFile, cgroup.cpuMax);
    const [quota, period] = String(value || "").trim().split(/\s+/);
    const parsedQuota = parseLimit(quota);
    const parsedPeriod = parseFinite(period);
    return {
      quota: parsedQuota,
      period: parsedPeriod,
      cores: parsedQuota !== null && parsedPeriod > 0 ? parsedQuota / parsedPeriod : null,
    };
  }
  const quota = await readFirstNumber(readFile, cgroup.cpuQuota);
  const period = await readFirstNumber(readFile, cgroup.cpuPeriod);
  return {
    quota,
    period,
    cores: quota !== null && period > 0 && quota >= 0 ? quota / period : null,
  };
}

function calculateCapacities(resources, active) {
  const budgets = resources.budgets;
  const pidsUsed = estimatedUsed(
    resources.pids?.current,
    resources.baseline?.pids,
    active * budgets.taskPids,
  );
  const memoryUsed = estimatedUsed(
    resources.memory?.current,
    resources.baseline?.memory,
    active * budgets.taskMemoryBytes,
  );
  const pids = finitePair(resources.pids?.current, resources.pids?.max)
    ? active + Math.floor(Math.max(0, resources.pids.max - pidsUsed - budgets.pidsReserve) / budgets.taskPids)
    : null;
  const memory = finitePair(resources.memory?.current, resources.memory?.max)
    ? active + Math.floor(
      Math.max(0, resources.memory.max - memoryUsed - budgets.memoryReserveBytes) / budgets.taskMemoryBytes,
    )
    : null;
  const cpu = Number.isFinite(resources.cpu?.cores) && resources.cpu.cores >= 0
    ? Math.floor(Math.max(0, resources.cpu.cores) * budgets.cpuFactor)
    : null;
  return { pids, memory, cpu };
}

function estimatedUsed(current, baseline, activeBudget) {
  const measured = finiteNonNegativeOrNull(current);
  const baselineValue = finiteNonNegativeOrNull(baseline);
  const baselinePlusActive = (baselineValue ?? 0) + activeBudget;
  return measured === null ? baselinePlusActive : Math.max(measured, baselinePlusActive);
}

function updateBaseline(previous, current) {
  const prior = previous?.baseline || {};
  return {
    pids: shrinkBaseline(prior.pids, current.pids?.current),
    memory: shrinkBaseline(prior.memory, current.memory?.current),
  };
}

function shrinkBaseline(previous, current) {
  const measured = finiteNonNegativeOrNull(current);
  if (measured === null) return finiteNonNegativeOrNull(previous);
  const prior = finiteNonNegativeOrNull(previous);
  return prior === null ? measured : Math.min(prior, measured);
}

function hasValidSample(resources) {
  return [
    resources.pids?.current,
    resources.pids?.max,
    resources.memory?.current,
    resources.memory?.max,
    resources.cpu?.cores,
    resources.host?.cpuCount,
    resources.host?.memoryMax,
  ].some((value) => Number.isFinite(value));
}

function normalizeResources(input, platform, options = readOptions(process.env)) {
  const value = input && typeof input === "object" ? input : {};
  const budgets = {
    taskPids: finitePositive(value.budgets?.taskPids, options.taskPids),
    taskMemoryBytes: finitePositive(
      value.budgets?.taskMemoryBytes,
      options.taskMemoryMb * 1024 * 1024,
    ),
    pidsReserve: finiteNonNegative(value.budgets?.pidsReserve, options.pidsReserve),
    memoryReserveBytes: finiteNonNegative(
      value.budgets?.memoryReserveBytes,
      options.memoryReserveMb * 1024 * 1024,
    ),
    cpuFactor: finitePositive(value.budgets?.cpuFactor, options.cpuFactor),
  };
  return {
    platform: value.platform || platform,
    cgroup: {
      version: value.cgroup?.version ?? null,
      path: value.cgroup?.path ?? null,
    },
    pids: {
      current: finiteNonNegativeOrNull(value.pids?.current),
      max: finiteNonNegativeOrNull(value.pids?.max),
    },
    memory: {
      current: finiteNonNegativeOrNull(value.memory?.current),
      max: finiteNonNegativeOrNull(value.memory?.max),
    },
    cpu: {
      quota: finiteNonNegativeOrNull(value.cpu?.quota),
      period: finitePositiveOrNull(value.cpu?.period),
      cores: finiteNonNegativeOrNull(value.cpu?.cores),
    },
    host: {
      cpuCount: finitePositiveOrNull(value.host?.cpuCount),
      memoryCurrent: finiteNonNegativeOrNull(value.host?.memoryCurrent),
      memoryMax: finitePositiveOrNull(value.host?.memoryMax),
    },
    budgets,
    capacities: { configured: null, pids: null, memory: null, cpu: null },
    baseline: {
      pids: finiteNonNegativeOrNull(value.baseline?.pids),
      memory: finiteNonNegativeOrNull(value.baseline?.memory),
    },
    sampled: value.sampled === true,
    measuredAt: finiteNonNegativeOrNull(value.measuredAt),
  };
}

function cloneResources(value, options) {
  return normalizeResources(cloneJson(value), value.platform, options);
}

async function fileExists(readFile, filePath) {
  if (!filePath) return false;
  try {
    await readFile(filePath, "utf8");
    return true;
  } catch {
    return false;
  }
}

async function readText(readFile, filePath) {
  if (!filePath) return "";
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

async function readFirstNumber(readFile, filePath) {
  return parseFinite(await readText(readFile, filePath));
}

async function readLimit(readFile, filePath) {
  const value = String(await readText(readFile, filePath)).trim();
  return parseLimit(value);
}

function parseLimit(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text || text === "max") return text === "max" ? null : null;
  return parseFinite(text);
}

function parseFinite(value) {
  const text = String(value ?? "").trim();
  if (!text || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function parseEnvNumber(value, fallback, minimum) {
  const parsed = parseFinite(value);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function finitePair(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0;
}

function finiteNonNegative(value, fallback = 0) {
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
}

function finitePositive(value, fallback = null) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
}

function finiteNonNegativeOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
}

function finitePositiveOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

async function resolveValue(value) {
  return typeof value === "function" ? await value() : value;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => (
    item === Infinity || item === -Infinity || Number.isNaN(item) ? null : item
  )));
}
