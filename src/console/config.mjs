import path from "node:path";
import { fileURLToPath } from "node:url";

const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function parseConsoleArguments(argv = process.argv.slice(2)) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--production") result.production = true;
    else if (argument === "--host" || argument === "--port") result[argument.slice(2)] = argv[++index];
    else if (argument.startsWith("--host=")) result.host = argument.slice(7);
    else if (argument.startsWith("--port=")) result.port = argument.slice(7);
  }
  return result;
}

function duration(value, fallback, minimum = 0) {
  const number = Number(value);
  return value !== undefined && Number.isFinite(number) && number >= minimum ? number : fallback;
}

export function readConsoleConfig(options = {}, env = process.env) {
  const host = String(options.host ?? env.ONBOARDING_HOST ?? "127.0.0.1").trim();
  const port = Number(options.port ?? env.ONBOARDING_PORT ?? 4400);
  if (!host || host.startsWith("--")) throw new Error("--host must be a valid hostname or IP address");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  const outputRoot = path.resolve(options.outputRoot || env.ONBOARDING_OUTPUT_ROOT
    || path.join(toolRoot, "tmp", "chatgpt-onboarding-console"));
  return Object.freeze({
    host, port, outputRoot,
    workspaceRoot: toolRoot,
    webRoot: path.resolve(options.webRoot || path.join(toolRoot, "web")),
    protocolScript: path.resolve(options.protocolScript || env.ONBOARDING_PROTOCOL_SCRIPT || path.join(toolRoot, "src", "protocol-login.mjs")),
    production: options.production ?? env.NODE_ENV === "production",
    hmrPort: options.hmrPort ?? (port === 0 ? undefined : port <= 45_535 ? port + 20_000 : port - 20_000),
    monitorIntervalMs: duration(env.SUB2API_MONITOR_INTERVAL_MS, 300_000, 1_000),
    autoRepairCooldownMs: duration(env.SUB2API_AUTO_REPAIR_COOLDOWN_MS, 300_000),
    smsPollIntervalMs: duration(env.SMS_POLL_INTERVAL_MS ?? env.LUBAN_SMS_POLL_INTERVAL_MS, 3_000, 1),
    smsPollTimeoutMs: duration(env.SMS_POLL_TIMEOUT_MS ?? env.LUBAN_SMS_POLL_TIMEOUT_MS, 600_000, 1),
    // 授权任务在验证或其他交互阶段连续无有效进展时的看门狗时长。
    // 默认 5 分钟；由 ONBOARDING_JOB_IDLE_TIMEOUT_MS 覆盖。
    jobIdleTimeoutMs: duration(
      options.jobIdleTimeoutMs ?? env.ONBOARDING_JOB_IDLE_TIMEOUT_MS,
      300_000,
      1,
    ),
    smsProviderOptions: { lubanApiBase: env.LUBAN_SMS_API_BASE, smsBowerApiBase: env.SMSBOWER_API_BASE },
    chatgptBase: env.CHATGPT_BASE,
    proxyRetryBaseMs: duration(env.PROXY_CONNECTION_RETRY_BASE_MS, 1_000, 1),
    proxyRetryMaxMs: 15_000,
  });
}
