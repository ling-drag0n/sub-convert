import fs from "node:fs/promises";
import crypto from "node:crypto";

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function removePrivateFile(filePath) {
  if (!filePath) return;
  await fs.unlink(filePath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function readPrivateJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

export function generateStrongPassword() {
  const alphabets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#%_"];
  const all = alphabets.join("");
  const chars = alphabets.map((alphabet) => alphabet[crypto.randomInt(alphabet.length)]);
  while (chars.length < 18) chars.push(all[crypto.randomInt(all.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const other = crypto.randomInt(index + 1);
    [chars[index], chars[other]] = [chars[other], chars[index]];
  }
  return chars.join("");
}
