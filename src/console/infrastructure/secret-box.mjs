import crypto from "node:crypto";
import fs from "node:fs/promises";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;

export function createSecretBox(key) {
  const rawKey = normalizeKey(key);

  function seal(value, aad = "") {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, rawKey, iv);
    cipher.setAAD(Buffer.from(String(aad), "utf8"));
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      version: 1,
      algorithm: ALGORITHM,
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      data: data.toString("base64url"),
    };
  }

  function open(sealed, aad = "") {
    if (!sealed || sealed.version !== 1 || sealed.algorithm !== ALGORITHM) {
      throw new Error("invalid sealed value");
    }
    const decipher = crypto.createDecipheriv(
      ALGORITHM,
      rawKey,
      Buffer.from(String(sealed.iv || ""), "base64url"),
    );
    decipher.setAAD(Buffer.from(String(aad), "utf8"));
    decipher.setAuthTag(Buffer.from(String(sealed.tag || ""), "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(String(sealed.data || ""), "base64url")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  }

  return Object.freeze({ seal, open });
}

export async function loadMasterKey({ env = process.env, fsImpl = fs, key } = {}) {
  if (key !== undefined) return normalizeKey(key);
  const filename = String(env.SUB_CONVERT_MASTER_KEY_FILE || "").trim();
  if (!filename) {
    throw Object.assign(
      new Error("SUB_CONVERT_MASTER_KEY_FILE is required; initialize a secret explicitly"),
      { code: "ERR_MASTER_KEY_CONFIG" },
    );
  }
  const content = await fsImpl.readFile(filename);
  return normalizeKey(content.toString().trim());
}

function normalizeKey(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const key = Buffer.from(value);
    if (key.length !== KEY_BYTES) throw new Error("master key must be exactly 32 bytes");
    return key;
  }
  const text = String(value || "").trim();
  if (!text) throw new Error("master key is empty");
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, "hex");
  const decoded = Buffer.from(text, "base64url");
  if (decoded.length === KEY_BYTES) return decoded;
  throw new Error("master key must be 32 bytes, 64 hex characters, or base64url");
}
