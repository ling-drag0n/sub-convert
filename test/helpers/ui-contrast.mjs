import assert from "node:assert/strict";

export async function assertReadableText(page, selectors) {
  await page.evaluate(() => Promise.all(
    document.getAnimations().filter((animation) => animation.effect.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})),
  ));
  for (const selector of selectors) {
    const locator = page.locator(selector).filter({ visible: true });
    const results = await locator.evaluateAll((elements) => elements.map((element) => {
      const rgba = (value) => {
        const match = value.match(/^rgba?\(([^)]+)\)$/);
        if (!match) throw new Error(`未解析的实际颜色：${value}`);
        const parts = match[1].split(",").map(Number);
        return [parts[0], parts[1], parts[2], parts[3] ?? 1];
      };
      const composite = (foreground, background) => [
        ...foreground.slice(0, 3).map((value, i) => value * foreground[3] + background[i] * (1 - foreground[3])),
        1,
      ];
      const layers = [];
      for (let parent = element; parent; parent = parent.parentElement) {
        layers.push(rgba(getComputedStyle(parent).backgroundColor));
      }
      const background = layers.reverse().reduce((current, layer) => composite(layer, current), [255, 255, 255, 1]);
      const foreground = composite(rgba(getComputedStyle(element).color), background);
      const luminance = (color) => {
        const [r, g, b] = color.slice(0, 3).map((value) => value / 255)
          .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return r * 0.2126 + g * 0.7152 + b * 0.0722;
      };
      const a = luminance(foreground);
      const b = luminance(background);
      return {
        contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        text: (element.value || element.textContent).trim().slice(0, 70),
        foreground, background,
      };
    }));
    assert.ok(results.length > 0, `${selector} 没有可见元素，未执行对比度检查`);
    for (const result of results) {
      assert.ok(result.contrast >= 4.5, `${selector}「${result.text}」实际对比度 ${result.contrast.toFixed(2)} < 4.5：${JSON.stringify(result)}`);
    }
  }
}
