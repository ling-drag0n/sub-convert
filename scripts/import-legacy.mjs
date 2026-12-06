import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createCredentialStore } from "../src/credential-store.mjs";
import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";
import { createJobRecordStore } from "../src/console/infrastructure/job-record-store.mjs";
import { newSmsState } from "../src/console/domain/job-policy.mjs";
import { validMailUrl } from "../src/console/domain/mail-config.mjs";
import { createDatabaseJobPersistence } from "../src/console/infrastructure/database-job-persistence.mjs";
import { createSecretBox, loadMasterKey } from "../src/console/infrastructure/secret-box.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const sourceRoot = path.resolve(args.source || process.env.LEGACY_OUTPUT_ROOT
  || path.join(root, "tmp", "chatgpt-onboarding-console"));
const targetOutputRoot = path.resolve(args.targetOutputRoot || process.env.ONBOARDING_OUTPUT_ROOT
  || path.join(root, "data", "sub-convert"));
const scope = String(args.scope || "admin:admin").trim();
const apply = args.apply === true;
const credentialStore = createCredentialStore({
  windowsRoot: process.env.TOSUB2_WINDOWS_CREDENTIAL_ROOT || path.join(sourceRoot, ".credentials"),
});

if (!scope || scope.length > 160) throw new Error("--scope must be a non-empty value");

const legacyRecords = await discover(sourceRoot, credentialStore);
console.log(`[legacy] source=${sourceRoot}`);
console.log(`[legacy] target=${targetOutputRoot}`);
console.log(`[legacy] scope=${scope}`);
console.log(`[legacy] records=${legacyRecords.length}`);
if (!legacyRecords.length) {
  console.log("[legacy] no legacy job directories found");
  process.exit(0);
}

for (const record of legacyRecords) {
  console.log(`${apply ? "[plan]" : "[dry-run]"} ${record.id} ${record.email || "<unknown>"}`
    + (record.needsCredentials ? " credentials=missing" : " credentials=available"));
}

if (!apply) {
  console.log("[legacy] dry-run only; pass --apply to write the configured database");
  process.exit(0);
}

const key = await loadMasterKey();
const secrets = createSecretBox(key);
const database = createDatabase(readDatabaseConfig());
const recordStore = createJobRecordStore({ database });
const persistence = createDatabaseJobPersistence({
  jobs: new Map(),
  recordStore,
  secrets,
});

try {
  await database.start({ expectedSchemaVersion: 1 });
  await fs.mkdir(targetOutputRoot, { recursive: true });
  let imported = 0;
  let skipped = 0;
  for (const record of legacyRecords) {
    if (!record.email) {
      skipped += 1;
      continue;
    }
    if (await recordStore.find(scope, record.email)) {
      skipped += 1;
      continue;
    }
    let jobId = record.id;
    let collisionAttempt = 0;
    while (await recordStore.get(jobId, "*")) {
      collisionAttempt += 1;
      jobId = `${record.id}-${crypto.createHash("sha256")
        .update(`${scope}:${record.email}:${collisionAttempt}`)
        .digest("hex").slice(0, 12)}`;
    }

    const credentials = await credentialStore.load(record.email).catch(() => ({}));
    const normalizedCredentials = {
      password: typeof credentials?.password === "string" ? credentials.password : "",
      totpSecret: typeof credentials?.totpSecret === "string" ? credentials.totpSecret : "",
      proxyUrl: typeof credentials?.proxyUrl === "string" ? credentials.proxyUrl : null,
      mailApiUrl: record.mailApiUrl || "",
      mailRequestBody: record.mailRequestBody || "",
      operationId: record.metadata.operation_id || null,
    };
    const targetDir = resolveTargetJobDirectory(targetOutputRoot, jobId);
    await copyLegacyJobDirectory(record.outputDir, targetDir);
    const job = createImportedJob({
      record,
      jobId,
      scope,
      targetDir,
      credentials: normalizedCredentials,
    });
    try {
      await persistence.insert(job, normalizedCredentials, scope);
    } catch (error) {
      // 提交报错也可能已落库；确认没有权威记录后，才删除本次复制的目录。
      let registered;
      try { registered = await recordStore.get(jobId, "*"); }
      catch (confirmationError) {
        throw new AggregateError([error, confirmationError],
          `导入状态未确认，已保留目标目录：${targetDir}`);
      }
      if (!registered) {
        await fs.rm(resolveTargetJobDirectory(targetOutputRoot, jobId), {
          recursive: true, force: true,
        });
      }
      throw error;
    }
    imported += 1;
  }
  console.log(`[ok] imported=${imported} skipped=${skipped}`);
} finally {
  await persistence.close().catch(() => {});
  await database.close().catch(() => {});
}

async function discover(source, credentialsStore) {
  const entries = await fs.readdir(source, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const records = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const outputDir = path.join(source, entry.name);
    const metadata = await readJson(path.join(outputDir, "job-meta.json"), {});
    const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
    const checkpointPath = path.join(outputDir, "login-checkpoint.json");
    const email = String(metadata.email || "").trim().toLowerCase() || await emailFromOutput(outputPath);
    const mailApiUrl = validMailUrl(metadata.mail_api_url)
      ? String(metadata.mail_api_url).trim()
      : "";
    const mailRequestBody = typeof metadata.mail_request_body === "string"
      && Buffer.byteLength(metadata.mail_request_body, "utf8") <= 64 * 1024
      ? metadata.mail_request_body
      : "";
    const files = [];
    for (const filename of ["job-meta.json", "sub2api-import-oauth.json", "login-checkpoint.json",
      "totp-setup-result.json", "password-add-result.json"]) {
      if (await exists(path.join(outputDir, filename))) files.push(filename);
    }
    if (!files.length) continue;
    const credentials = email ? await credentialsStore.load(email).catch(() => ({})) : {};
    records.push({
      id: entry.name,
      outputDir,
      email,
      metadata: sanitizeMetadata(metadata),
      mailApiUrl,
      mailRequestBody,
      files,
      hasOutput: await exists(outputPath),
      hasCheckpoint: await exists(checkpointPath),
      needsCredentials: !credentials.password && !credentials.totpSecret && !credentials.proxyUrl,
    });
  }
  return records.sort((left, right) => left.id.localeCompare(right.id));
}

function sanitizeMetadata(metadata) {
  // 只有下方显式读取的字段会进入任务；不能误删 has_password 等恢复标记。
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
}

async function emailFromOutput(filename) {
  const data = await readJson(filename, null);
  const account = data?.accounts?.[0];
  const email = account?.credentials?.email || account?.extra?.email || account?.name;
  return String(email || "").replace(/^oauth---/i, "").trim().toLowerCase();
}

async function readJson(filename, fallback) {
  try {
    return JSON.parse(await fs.readFile(filename, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    return fallback;
  }
}

async function exists(filename) {
  try {
    await fs.access(filename);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") result.apply = true;
    else if (argument === "--source" || argument === "--scope"
      || argument === "--target-output-root") {
      const key = argument === "--target-output-root" ? "targetOutputRoot" : argument.slice(2);
      result[key] = argv[++index];
    }
    else if (argument.startsWith("--source=")) result.source = argument.slice(9);
    else if (argument.startsWith("--scope=")) result.scope = argument.slice(8);
    else if (argument.startsWith("--target-output-root=")) {
      result.targetOutputRoot = argument.slice("--target-output-root=".length);
    }
    else if (argument === "--help" || argument === "-h") {
      console.log("node scripts/import-legacy.mjs [--source DIR] [--target-output-root DIR]"
        + " [--scope admin:admin] [--apply]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  return result;
}

function resolveTargetJobDirectory(targetRoot, jobId) {
  const root = path.resolve(targetRoot);
  const target = path.resolve(root, String(jobId));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`invalid imported job id: ${jobId}`);
  }
  return target;
}

async function copyLegacyJobDirectory(sourceDir, targetDir) {
  if (path.resolve(sourceDir) === path.resolve(targetDir)) {
    throw new Error("迁移目标必须与旧目录分开，请设置 --target-output-root");
  }
  const relative = path.relative(path.resolve(sourceDir), path.resolve(targetDir));
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    throw new Error(`target output directory is inside legacy job directory: ${targetDir}`);
  }
  // 只拥有本次新建的目录；已有目录既不覆盖，也不纳入失败清理。
  await fs.mkdir(targetDir, { mode: 0o700 });
  try {
    for (const entry of await fs.readdir(sourceDir)) {
      await fs.cp(path.join(sourceDir, entry), path.join(targetDir, entry), {
        recursive: true, force: false, errorOnExist: true,
      });
    }
  } catch (error) {
    await fs.rm(resolveTargetJobDirectory(targetOutputRoot, path.basename(targetDir)), {
      recursive: true, force: true,
    });
    throw error;
  }
}

function createImportedJob({ record, jobId, scope, targetDir, credentials }) {
  const metadata = record.metadata;
  const now = new Date().toISOString();
  const createdAt = validIso(metadata.created_at) || now;
  const updatedAt = validIso(metadata.updated_at || metadata.last_operation_at) || createdAt;
  const savedStatus = String(metadata.status || (record.hasOutput ? "completed" : "failed"));
  const hasPasswordCredential = Boolean(
    credentials.password
    || (Object.hasOwn(metadata, "has_password")
      ? metadata.has_password
      : metadata.login_mode === "password" && metadata.has_stored_credentials),
  );
  const hasTotpCredential = Boolean(
    credentials.totpSecret
    || (Object.hasOwn(metadata, "has_totp_key")
      ? metadata.has_totp_key
      : metadata.has_stored_credentials),
  );
  const operationId = String(metadata.operation_id || credentials.operationId || crypto.randomUUID());
  const missingCredentials = (hasPasswordCredential && !credentials.password)
    || (hasTotpCredential && !credentials.totpSecret)
    || (metadata.proxy_configured && !credentials.proxyUrl);
  const terminal = ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(savedStatus);
  const status = savedStatus === "queued" && missingCredentials ? "reauth_required"
    : !terminal && savedStatus !== "queued" ? record.hasCheckpoint ? "resume_available" : "failed" : savedStatus;
  const outputPath = path.join(targetDir, "sub2api-import-oauth.json");
  const checkpointPath = path.join(targetDir, "login-checkpoint.json");
  const totpResultPath = path.join(targetDir, "totp-setup-result.json");
  const passwordAddResultPath = path.join(targetDir, "password-add-result.json");

  return {
    id: jobId,
    scope,
    email: record.email,
    status,
    prompt: missingCredentials ? "旧任务已导入，继续授权前请重新导入缺失的登录资料"
      : metadata.prompt || (record.hasOutput ? "已导入旧授权文件" : "已导入旧任务"),
    pendingCreation: false,
    createdAt,
    updatedAt,
    lastOperationAt: validIso(metadata.last_operation_at) || createdAt,
    lastOperationType: metadata.last_operation_type || "initial_authorization",
    completedAt: validIso(metadata.completed_at) || (status === "completed" ? updatedAt : null),
    outputPath,
    checkpointPath,
    totpResultPath,
    passwordAddResultPath,
    logs: "[migration] 已从旧任务目录导入数据库。\n",
    lastError: metadata.last_error || null,
    child: null,
    parserTail: "",
    resultSaved: Boolean(record.hasOutput),
    loginMode: metadata.login_mode || (credentials.password ? "password" : "email_otp"),
    password: credentials.password,
    totpSecret: credentials.totpSecret,
    hasPasswordCredential,
    hasTotpCredential,
    proxyUrl: credentials.proxyUrl,
    mailApiUrl: record.mailApiUrl || null,
    mailRequestBody: record.mailRequestBody || null,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailStatus: record.mailApiUrl ? "baseline" : "manual",
    mailApiError: null,
    mailPollRunning: false,
    mailPollToken: null,
    mailOtpRequestedAt: null,
    currentPhone: metadata.sms_number || metadata.luban_number || null,
    phoneError: null,
    securityCheckRequired: false,
    restartRequired: Boolean(missingCredentials),
    attempt: positiveInteger(metadata.attempt, 1),
    operationId,
    runId: null,
    runMode: null,
    runOutputPath: null,
    runOutputSaved: false,
    runOutputSeedHash: null,
    queuedMode: metadata.queued_mode || "full",
    queuedAt: validIso(metadata.queued_at),
    queuedStartPrompt: "正在建立登录会话",
    directTlsFallbackAttempted: false,
    fallbackInProgress: false,
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpSetupResumesAuthorization: false,
    passwordAddError: metadata.password_add_error || null,
    passwordAddedAt: validIso(metadata.password_added_at),
    pendingNewPassword: null,
    passwordAddResumesAuthorization: false,
    loginCheckpointAvailable: Boolean(record.hasCheckpoint || metadata.login_checkpoint_available),
    totpKnownEnabled: Boolean(metadata.totp_known_enabled || credentials.totpSecret),
    totpSetupAttempt: 0,
    totpResultLoading: false,
    proxyRiskRetryCount: positiveInteger(metadata.proxy_risk_retry_count, 0),
    proxyConnectionFailureCount: positiveInteger(metadata.proxy_connection_failure_count, 0),
    proxyRiskRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
    queueRunId: null,
    lastAuthAutomated: metadata.last_auth_automated === true,
    lastAuthAutomationReason: metadata.last_auth_automation_reason || "旧任务没有自动化参与记录",
    lastAuthAutomatedAt: validIso(metadata.last_auth_automated_at),
    lastAuthRequirements: metadata.last_auth_requirements || null,
    authAutomationAttempt: null,
    autoRepairBlocked: metadata.auto_repair_blocked === true,
    autoRepairBlockedReason: metadata.auto_repair_blocked_reason || null,
    autoRepairBlockedAt: validIso(metadata.auto_repair_blocked_at),
    autoRepairLastAttemptAt: validIso(metadata.auto_repair_last_attempt_at),
    autoRepairLastSuccessAt: validIso(metadata.auto_repair_last_success_at),
    autoRepairLastError: metadata.auto_repair_last_error || null,
    autoRepairPendingAccountIds: Array.isArray(metadata.auto_repair_pending_account_ids)
      ? metadata.auto_repair_pending_account_ids
      : [],
    autoRepairPendingBackend: metadata.auto_repair_pending_backend || null,
    autoRepairOperation: null,
    ...newSmsState(),
    smsProviderId: metadata.sms_provider_id || null,
    smsProviderName: metadata.sms_provider_name || null,
    smsServiceLabel: metadata.sms_service_label || null,
    smsOrderId: metadata.sms_order_id || metadata.luban_request_id || null,
    smsNumber: metadata.sms_number || metadata.luban_number || null,
    smsStatus: metadata.sms_status || "idle",
  };
}

function validIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}
