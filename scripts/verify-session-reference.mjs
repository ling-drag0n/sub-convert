import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const provenance = JSON.parse(await fs.readFile(path.join(root, "web/src/reference/provenance.json"), "utf8"));
const assets = path.join(root, "test/fixtures/session-studio/assets");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
for (const entry of [provenance.script, provenance.stylesheet]) {
  const content = await fs.readFile(path.join(assets, entry.name));
  assert.equal(content.byteLength, entry.bytes, `${entry.name} 长度变化`);
  assert.equal(sha256(content), entry.sha256, `${entry.name} 指纹变化`);
}
const styles = await fs.readFile(path.join(root, "web/src/reference/session-studio.css"));
assert.equal(sha256(styles), provenance.stylesheet.sha256, "参考样式与产品样式不一致");
console.log("参考 JS/CSS 快照及产品样式指纹核验通过；产品业务源码独立维护。");
