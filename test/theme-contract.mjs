import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

const webRoot = new URL("../web/src/", import.meta.url);
const theme = await fs.readFile(new URL("theme.css", webRoot), "utf8");
const themes = [...theme.matchAll(/(:root(?:\[data-theme="dark"\])?)\s*\{([^}]+)\}/g)];

function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g)
    .map((value) => parseInt(value, 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const [, selector, declarations] of themes) {
  test(`${selector}：正文、状态、主操作、头部和代码面板的文字对比度 >= 4.5`, () => {
    const colors = Object.fromEntries(
      [...declarations.matchAll(/(--app-[\w-]+):\s*(#[\da-f]{6});/gi)].map(([, name, color]) => [name, color]),
    );
    for (const [foreground, background] of [
      ["text", "surface"], ["text-soft", "surface-soft"], ["text-muted", "surface"],
      ["text-faint", "surface-strong"], ["accent-text", "accent-soft"],
      ["on-primary", "primary"], ["on-primary", "primary-hover"], ["on-accent", "accent"],
      ["positive", "positive-soft"], ["danger", "danger-soft"], ["warning", "warning-soft"],
      ["info", "info-soft"], ["header-text-muted", "header"], ["header-positive", "header"],
      ["code-text", "code-bg"],
    ]) {
      const a = luminance(colors[`--app-${foreground}`]);
      const b = luminance(colors[`--app-${background}`]);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${foreground}/${background}: ${ratio.toFixed(2)}`);
    }
  });
}

test("生产样式只依赖共享色板，不再加载参考快照或保留旧提示样式", async () => {
  for (const filename of ["studio/workspace.css", "console.css", "admin.css", "access.css"]) {
    const source = await fs.readFile(new URL(filename, webRoot), "utf8");
    assert.doesNotMatch(source, /:\s*[^;{}]*#[0-9a-f]{3,8}\b/i, `${filename} 硬编码颜色`);
    assert.doesNotMatch(source, /var\(--sc-|var\(--green|var\(--bg[,\)]/, filename);
    assert.doesNotMatch(source, /@import.*reference|\.admin-alert|\.global-error|\.global-success|\.toast-region|transition:\s*all/, filename);
  }
  const main = await fs.readFile(new URL("main.jsx", webRoot), "utf8");
  assert.doesNotMatch(main, /import\s+["']\.\/reference\/session-studio\.css/);
});
