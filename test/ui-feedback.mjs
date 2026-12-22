import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { renderFeedback } from "../web/src/ui/feedback-dom.mjs";
import { createNotifier } from "../web/src/ui/notifications.mjs";

function fixture(options = {}) {
  const dom = new JSDOM("<div id='region'></div>");
  const region = dom.window.document.querySelector("#region");
  return { region, ...createNotifier({ region, ...options }) };
}

test("共享通知使用文本、正确状态语义和同一反馈类，支持显式关闭", () => {
  const notifier = fixture({ redact: (message) => message.replace("SECRET", "[已隐藏]") });
  try {
    const success = notifier.notify("<b>SECRET</b>");
    assert.equal(success.node.className, "app-feedback app-feedback--ok app-toast");
    assert.equal(success.node.getAttribute("role"), "status");
    assert.equal(success.node.querySelector("b"), null);
    assert.equal(success.node.querySelector(".app-feedback-content").textContent, "<b>[已隐藏]</b>");
    const failure = notifier.notify("请求失败，请重试", "danger");
    assert.equal(failure.node.getAttribute("role"), "alert");
    failure.node.querySelector("button").click();
    assert.equal(notifier.region.children.length, 1);
  } finally {
    notifier.dispose();
  }
});

test("通知限制三条，超量淘汰最早条目，清理和卸载释放全部节点", () => {
  const notifier = fixture();
  const first = notifier.notify("1");
  for (let index = 2; index <= 4; index += 1) notifier.notify(String(index));
  assert.equal(first.node.isConnected, false);
  assert.equal(notifier.region.children.length, 3);
  notifier.clear();
  assert.equal(notifier.region.children.length, 0);
  notifier.dispose();
  assert.equal(notifier.notify("late"), null);
});

test("短反馈自动消失，AbortSignal 终止生命周期后不再展示", async () => {
  const controller = new AbortController();
  const notifier = fixture({ signal: controller.signal, durationMs: 10 });
  notifier.notify("已保存");
  await delay(20);
  assert.equal(notifier.region.children.length, 0);
  notifier.notify("仍在处理", "info");
  controller.abort();
  assert.equal(notifier.region.children.length, 0);
  assert.equal(notifier.notify("late"), null);
});

test("原生表单内联错误复用相同反馈组件，清空时不保留空提示", () => {
  const { window } = new JSDOM("<div id='error'></div>");
  const region = window.document.querySelector("#error");
  renderFeedback(region, "<script>fixture</script>");
  assert.equal(region.children.length, 1);
  assert.equal(region.querySelector(".app-feedback--danger").getAttribute("role"), "alert");
  assert.equal(region.querySelector("script"), null);
  assert.equal(region.querySelector(".app-feedback-content").textContent, "<script>fixture</script>");
  renderFeedback(region, "");
  assert.equal(region.children.length, 0);
});
