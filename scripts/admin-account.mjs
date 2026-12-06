import crypto from "node:crypto";
import { promisify } from "node:util";
import { createDatabase, readDatabaseConfig } from "../src/console/infrastructure/database.mjs";
import { createAdminAccountStore } from "../src/console/infrastructure/admin-account-store.mjs";

const scryptAsync = promisify(crypto.scrypt);
const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || "init";
if (!["init", "reset"].includes(command)) {
  throw new Error("用法：node scripts/admin-account.mjs [init|reset] --username ADMIN");
}

const username = String(args.username || process.env.SUB_CONVERT_ADMIN_USERNAME || "").trim();
if (!username || username.length > 160) throw new Error("--username is required");
const password = await readPassword(args);
if (password.length < 12) throw new Error("管理员密码至少 12 个字符");

const salt = crypto.randomBytes(16);
const digest = await scryptAsync(password, salt, KEY_LENGTH, { N, r: R, p: P });
const encoded = ["scrypt", N, R, P, salt.toString("base64url"), Buffer.from(digest).toString("base64url")].join("$");
const database = createDatabase(readDatabaseConfig());
try {
  await database.start();
  await createAdminAccountStore({ database }).save({ username, passwordHash: encoded, mode: command });
  console.log(`[ok] admin ${command} complete: ${username}`);
} finally {
  await database.close();
}

async function readPassword(options) {
  const fromEnv = process.env.SUB_CONVERT_ADMIN_PASSWORD;
  if (fromEnv) return fromEnv;
  if (options.password) return String(options.password);
  if (options["password-stdin"] || !process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  throw new Error("请通过 SUB_CONVERT_ADMIN_PASSWORD、--password-stdin 或 --password 提供密码");
}

function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--password-stdin") result["password-stdin"] = true;
    else if (item.startsWith("--") && argv[index + 1] && !argv[index + 1].startsWith("--")) {
      result[item.slice(2)] = argv[++index];
    } else if (item.startsWith("--")) {
      result[item.slice(2)] = true;
    } else result._.push(item);
  }
  return result;
}
