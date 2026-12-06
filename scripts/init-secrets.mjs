import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const filename = path.resolve(process.argv[2] || process.env.SUB_CONVERT_MASTER_KEY_FILE || "secrets/master-key");
await fs.mkdir(path.dirname(filename), { recursive: true });
// wx 保证不会覆盖已有密钥；旧密钥丢失后数据库密文将不可恢复。
await fs.writeFile(filename, `${crypto.randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 });
console.log(`[ok] 主密钥已创建：${filename}`);
