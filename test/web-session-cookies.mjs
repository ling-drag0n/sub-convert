import assert from "node:assert/strict";
import test from "node:test";
import { hasWebSessionCookie } from "../src/web-session-cookies.mjs";

const name = "__Secure-next-auth.session-token";
const url = "https://web.example.test/";

function jar(entries) {
  return {
    namesFor(target) {
      assert.equal(target, url);
      return entries.map(([name]) => name);
    },
    value(name, target) {
      assert.equal(target, url);
      return entries.find(([candidate]) => candidate === name)?.[1] || "";
    },
  };
}

test("完整非空 Session Cookie 被识别", () => {
  assert.equal(hasWebSessionCookie(jar([[name, "fixture"]]), url), true);
  assert.equal(hasWebSessionCookie(jar([[name, ""]]), url), false);
});

test("标准 Session 分片按数字索引识别，不依赖响应顺序", () => {
  const entries = Array.from({ length: 12 }, (_, index) => [`${name}.${index}`, `part-${index}`]).reverse();
  assert.equal(hasWebSessionCookie(jar(entries), url), true);
  assert.equal(hasWebSessionCookie(jar([[`${name}.0`, "single-part"]]), url), true);
});

test("缺失、空白或不连续分片不冒充完整 Session", () => {
  for (const entries of [
    [],
    [[`${name}.1`, "one"]],
    [[`${name}.0`, "zero"], [`${name}.2`, "two"]],
    [[`${name}.0`, "zero"], [`${name}.1`, ""]],
  ]) {
    assert.equal(hasWebSessionCookie(jar(entries), url), false);
  }
});

test("相似名称和非法索引不冒充 Session 分片", () => {
  for (const candidate of ["session-token.0", `${name}.01`, `${name}.x`, `${name}.0.extra`]) {
    assert.equal(hasWebSessionCookie(jar([[candidate, "fixture"]]), url), false);
  }
  assert.equal(hasWebSessionCookie(jar([
    [`${name}.0`, "zero"],
    [`${name}.9007199254740992`, "unsafe-index"],
  ]), url), false);
});

test("重复适用名称不重复计算分片", () => {
  assert.equal(hasWebSessionCookie(jar([
    [`${name}.0`, "zero"], [`${name}.0`, "zero"], [`${name}.1`, "one"],
  ]), url), true);
});
