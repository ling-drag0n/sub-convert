import fs from "node:fs/promises";
import { validateSIWCCallbackResult } from "../../../shared/siwc-contract.mjs";

export async function readSIWCCallbackOutput(filePath, session) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 32 * 1024) throw new Error("SIWC_CALLBACK_OUTPUT_INVALID");
    const buffer = Buffer.alloc(32 * 1024 + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 32 * 1024) throw new Error("SIWC_CALLBACK_OUTPUT_INVALID");
    let document;
    try { document = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); }
    catch { throw new Error("SIWC_CALLBACK_OUTPUT_INVALID"); }
    return validateSIWCCallbackResult(document, session);
  } catch (error) {
    const code = error.code?.startsWith("SIWC_") ? error.code
      : error.code === "ENOENT" ? "SIWC_CALLBACK_OUTPUT_MISSING" : "SIWC_CALLBACK_OUTPUT_INVALID";
    throw Object.assign(new Error(code), { code });
  } finally {
    await handle?.close();
  }
}
