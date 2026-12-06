import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { readJson } from "../src/console/http/responses.mjs";

test("HTTP JSON 在任意字节边界分块都保留中文和 emoji", async () => {
  const expected = { name: "中文😀配置", password: "fixture-中文", nested: { note: "邮件请求头" } };
  const bytes = Buffer.from(JSON.stringify(expected));
  for (let boundary = 1; boundary < bytes.length; boundary += 1) {
    const request = Readable.from([bytes.subarray(0, boundary), bytes.subarray(boundary)]);
    assert.deepEqual(await readJson(request), expected, `UTF-8 split at ${boundary}`);
  }
});

test("HTTP JSON 请求体上限按原始字节计算，支持分块边界上的多字节字符", async () => {
  const prefix = Buffer.from('{"value":"');
  const value = Buffer.from("中".repeat(333_329));
  const suffix = Buffer.from('"}');
  const bytes = Buffer.concat([prefix, value, suffix]);
  assert.equal(bytes.length, 999_999);
  const request = Readable.from([
    bytes.subarray(0, prefix.length + 1),
    bytes.subarray(prefix.length + 1),
  ]);
  assert.equal((await readJson(request)).value.length, 333_329);
  await assert.rejects(
    readJson(Readable.from([bytes, Buffer.from("  ")])),
    (error) => error.status === 413,
  );
});

test("HTTP JSON 空请求保持空对象合同，错误 JSON 返回 400", async () => {
  assert.deepEqual(await readJson(Readable.from([])), {});
  await assert.rejects(
    readJson(Readable.from([Buffer.from('{"broken":')])),
    (error) => error.status === 400 && error.message === "Invalid JSON body",
  );
});

test("HTTP JSON 拒绝 null、数组和标量，不把输入错误交给业务层", async () => {
  for (const body of [null, [], "invalid", 42, false]) {
    await assert.rejects(
      readJson(Readable.from([Buffer.from(JSON.stringify(body))])),
      (error) => error.status === 400 && error.code === "invalid_body",
    );
  }
});
