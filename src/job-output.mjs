import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { validateOAuthResult } from "./oauth-result.mjs";
import { validateAuthorizationResult } from "./web-session-result.mjs";
import { WEB_SESSION_BUNDLE_TYPE, normalizeAuthorizationMode } from "../shared/authorization-mode.mjs";

export function createRunOutputPath(outputPath, runId) {
  return `${outputPath}.run-${runId}.tmp`;
}

export function createPublishedOutputPath(outputPath, runId) {
  const parsed = path.parse(outputPath);
  const stem = parsed.name.replace(/\.published-[0-9a-f-]{36}$/i, "");
  const extension = parsed.ext || ".json";
  return path.join(parsed.dir, `${stem}.published-${runId}${extension}`);
}

export async function seedRunOutput({ outputPath, tempPath, isCurrent }) {
  const previousOutput = await fs.readFile(outputPath);
  if (!isCurrent()) return null;
  await fs.writeFile(tempPath, previousOutput, { mode: 0o600 });
  if (!isCurrent()) {
    await removeRunOutput(tempPath);
    return null;
  }
  return crypto.createHash("sha256").update(previousOutput).digest("hex");
}

export class JobOutputValidationError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "JobOutputValidationError";
    this.code = options.code || "INVALID_JOB_OUTPUT";
  }
}

export function validateSub2ApiOutput(data, expectedEmail = "", options = {}) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new JobOutputValidationError("导入文件不是 JSON 对象");
  }
  if (data.type !== "sub2api-data") {
    throw new JobOutputValidationError("导入文件类型不正确");
  }
  if (!Array.isArray(data.accounts) || data.accounts.length === 0) {
    throw new JobOutputValidationError("导入文件缺少账号列表");
  }
  if (data.accounts.length !== 1) {
    throw new JobOutputValidationError("单任务导入文件只能包含一个账号", {
      code: "JOB_OUTPUT_ACCOUNT_MISMATCH",
    });
  }

  const wantedEmail = String(expectedEmail || "").trim().toLowerCase();
  const [account] = data.accounts;
  const accountEmail = extractAccountEmail(account);
  if (!accountEmail || (wantedEmail && accountEmail !== wantedEmail)) {
    throw new JobOutputValidationError(
      wantedEmail ? "导入文件中的账号与当前任务不匹配" : "导入文件缺少可识别的账号身份",
      { code: "JOB_OUTPUT_ACCOUNT_MISMATCH" },
    );
  }
  const credentials = validateOAuthResult(data, {
    email: wantedEmail || accountEmail,
    accountId: options.accountId,
    requireComplete: options.requireComplete !== false,
  });
  return { data, account, credentials };
}

export function validateAuthorizationOutput(data, expectedEmail = "", options = {}) {
  const mode = options.authorizationMode ?? options.authorization_mode
    ?? (data?.type === WEB_SESSION_BUNDLE_TYPE ? "web" : "oauth");
  const authorizationMode = normalizeAuthorizationMode(mode);
  if (authorizationMode === "oauth") {
    // 保留旧 Sub2API 输出的账号数量、邮箱和结构校验，避免通用授权
    // 校验器把被篡改的 accounts 数组误当成可下载结果。
    return validateSub2ApiOutput(data, expectedEmail, {
      accountId: options.accountId,
      requireComplete: options.requireComplete !== false,
    });
  }
  return validateAuthorizationResult(data, {
    authorizationMode,
    email: expectedEmail,
    accountId: options.accountId,
    requireComplete: options.requireComplete !== false,
  });
}

export async function readValidatedOutput(filePath, expectedEmail = "", options = {}) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    throw new JobOutputValidationError("导入文件无法读取", {
      code: error.code || "OUTPUT_READ_FAILED",
    });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new JobOutputValidationError("导入文件 JSON 不完整");
  }
  const validated = validateAuthorizationOutput(data, expectedEmail, options);
  return { ...validated, raw, buffer: Buffer.from(raw, "utf8") };
}

export async function publishRunOutput({
  tempPath,
  outputPath,
  runId,
  expectedEmail,
  expectedAccountId = "",
  authorizationMode = "oauth",
  seedHash = null,
  isCurrent,
}) {
  if (!runId) throw new TypeError("publishRunOutput requires runId");
  const validated = await readValidatedOutput(tempPath, expectedEmail, {
    authorizationMode,
    requireComplete: authorizationMode !== "web",
    accountId: expectedAccountId,
  });
  if (!isCurrent()) return null;
  if (seedHash && crypto.createHash("sha256").update(validated.raw).digest("hex") === seedHash) {
    throw new JobOutputValidationError("协议进程退出时没有生成新的导入文件", {
      code: "OUTPUT_NOT_CHANGED",
    });
  }
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  if (!isCurrent()) return null;
  const publishedPath = createPublishedOutputPath(outputPath, runId);

  try {
    // 每次运行发布到不可变版本路径；旧结果永远不被迟到运行覆盖。
    await fs.rename(tempPath, publishedPath);
    if (!isCurrent()) {
      await removeRunOutput(publishedPath);
      return null;
    }
    return { ...validated, outputPath: publishedPath };
  } catch (error) {
    throw new JobOutputValidationError(`导入文件发布失败：${error.message}`, {
      code: "OUTPUT_PUBLISH_FAILED",
    });
  }
}

export async function removeRunOutput(filePath) {
  if (!filePath) return;
  await fs.rm(filePath, { force: true });
}

function extractAccountEmail(account) {
  const direct = account?.credentials?.email || account?.extra?.email;
  if (typeof direct === "string" && direct.trim()) return direct.trim().toLowerCase();
  const name = typeof account?.name === "string" ? account.name : "";
  return name.startsWith("oauth---") ? name.slice("oauth---".length).trim().toLowerCase() : "";
}
