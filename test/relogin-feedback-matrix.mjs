import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "@babel/parser";

import {
  describeReloginFailure,
  normalizeReloginError,
} from "../web/src/studio/domain/relogin-errors.mjs";

const SOURCE_URL = new URL(
  "../web/src/studio/domain/relogin-errors.mjs",
  import.meta.url,
);

function extractFrozenStringMap(ast, name) {
  const declaration = ast.program.body
    .filter((node) => node.type === "VariableDeclaration")
    .flatMap((node) => node.declarations)
    .find((node) => node.id.type === "Identifier" && node.id.name === name);
  assert.ok(declaration, `未找到 ${name}`);

  const initializer = declaration.init;
  const object = initializer?.type === "CallExpression"
    && initializer.callee.type === "MemberExpression"
    && initializer.callee.object.type === "Identifier"
    && initializer.callee.object.name === "Object"
    && initializer.callee.property.type === "Identifier"
    && initializer.callee.property.name === "freeze"
    ? initializer.arguments[0]
    : initializer;
  assert.equal(object?.type, "ObjectExpression", `${name} 必须是对象字面量`);

  return new Map(object.properties.map((property) => {
    assert.equal(property.type, "ObjectProperty", `${name} 存在非普通属性`);
    const key = property.key.type === "Identifier"
      ? property.key.name
      : property.key.type === "StringLiteral"
        ? property.key.value
        : "";
    assert.ok(key, `${name} 存在无法读取的 key`);
    assert.equal(property.value.type, "StringLiteral", `${name}.${key} 必须映射到字符串`);
    return [key, property.value.value];
  }));
}

const source = fs.readFileSync(SOURCE_URL, "utf8");
const ast = parse(source, { sourceType: "module" });
const aliases = extractFrozenStringMap(ast, "RELOGIN_ERROR_ALIASES");
const classifications = extractFrozenStringMap(ast, "RELOGIN_ERROR_CLASSIFICATIONS");
// 合并规则与生产分类顺序一致：同名 code 由 ALIASES 优先覆盖。
const expectedByCode = new Map(classifications);
for (const [code, category] of aliases) expectedByCode.set(code, category);

function matrixOriginal(index) {
  return `fixture original feedback #${index}`;
}

test("ALIASES/CLASSIFICATIONS 全量反馈矩阵保持分类、标签和原文", () => {
  assert.equal(aliases.size, 82);
  assert.equal(classifications.size, 71);
  assert.equal(expectedByCode.size, 149);
  assert.equal(expectedByCode.get("network_error"), "upstream_network_error");

  let index = 0;
  for (const [code, expectedCategory] of expectedByCode) {
    const original = matrixOriginal(++index);
    const payload = { code, message: original, detail: original };
    const described = describeReloginFailure(payload);

    assert.equal(described.category, expectedCategory, `${code} 分类不匹配`);
    assert.ok(described.label, `${code} 缺少标签`);
    assert.notEqual(described.label, "重登失败", `${code} 退化成通用标签`);
    assert.ok(
      [described.reason, described.detail].some((value) => value?.includes(original)),
      `${code} 丢失原文 ${original}`,
    );

    const error = new Error(original);
    error.code = code;
    error.detail = original;
    const normalized = normalizeReloginError(error);
    const describedError = describeReloginFailure(error);
    const describedNormalized = describeReloginFailure(normalized);

    assert.equal(normalized.code, normalizeReloginError(payload).code, `${code} Error 规范化丢失 code`);
    assert.equal(describedError.category, expectedCategory, `${code} Error 分类不匹配`);
    assert.equal(describedError.code, normalized.code, `${code} Error 描述丢失 code`);
    assert.equal(describedNormalized.code, normalized.code, `${code} 再描述丢失 code`);
  }
});

test("邮箱、队列和本站等待超时保留专用分类与标签", () => {
  for (const [code, label] of [
    ["email_otp_timeout", "邮箱验证码获取超时"],
    ["queue_timeout", "排队超时"],
    ["local_rate_wait_timeout", "等待提交名额超时"],
  ]) {
    const failure = describeReloginFailure({
      code,
      message: "timeout",
      detail: `fixture detail for ${code}`,
    });
    assert.equal(failure.code, code);
    assert.equal(failure.category, code);
    assert.equal(failure.label, label);
    assert.notEqual(failure.category, "timeout");
    assert.notEqual(failure.label, "登录超时");
    assert.match(`${failure.reason} ${failure.detail}`, new RegExp(`fixture detail for ${code}`));
  }
});

test("显式密码/账号状态 code 不被 previous timeout resolved 改写", () => {
  for (const code of ["password_invalid", "account_deactivated"]) {
    const detail = `fixture precise ${code} provider response`;
    const failure = describeReloginFailure({
      code,
      message: "previous timeout resolved",
      detail,
    });
    assert.equal(failure.code, code);
    assert.equal(failure.category, code);
    assert.notEqual(failure.category, "timeout");
    assert.ok([failure.reason, failure.detail].some((value) => value?.includes(detail)));
  }
});

test("通用 network_error 的超时文本与 HTTP 504 仍归入 task_timeout", () => {
  for (const payload of [
    { code: "network_error", message: "upstream request timed out" },
    { code: "network_error", message: "network error", status: 504 },
  ]) {
    const failure = describeReloginFailure(payload);
    assert.equal(failure.code, "task_timeout");
    assert.equal(failure.category, "timeout");
    assert.equal(failure.label, "登录超时");
    assert.equal(failure.stage, "timeout");
  }
});

test("通用 message 会保留更具体的 reason 或 lastError", () => {
  for (const field of ["reason", "lastError"]) {
    const original = `fixture specific ${field} from upstream`;
    const failure = describeReloginFailure({
      code: "relogin_failed",
      message: "请求失败",
      [field]: original,
    });
    assert.ok([failure.reason, failure.detail].some((value) => value?.includes(original)));
    assert.notEqual(failure.reason, "重登流程未完成，服务端没有返回可进一步区分的原因。");
  }
});

test("未知 code 保留原始反馈，不退化成服务端无原因", () => {
  const original = "fixture opaque provider failure at authorization step";
  const failure = describeReloginFailure({
    code: "fixture_unknown_feedback_code",
    message: "请求失败",
    reason: original,
  });
  assert.equal(failure.category, "relogin_failed");
  assert.ok([failure.reason, failure.detail].some((value) => value?.includes(original)));
  assert.notEqual(failure.reason, "重登流程未完成，服务端没有返回可进一步区分的原因。");
});

test("嵌套 phone/oauth diagnostics 仅保留白名单并对敏感原文脱敏", () => {
  const phoneSecret = "PHONE_FIXTURE_SECRET";
  const phone = describeReloginFailure({
    error: {
      code: "phone_number_submit_failed",
      stage: "phone_number_submit",
      message: "请求失败",
      detail: `provider detail ${phoneSecret}`,
      diagnostics: {
        provider_status: 422,
        provider_error: "invalid_number",
        response_format: "json",
        secret: phoneSecret,
      },
    },
  }, [phoneSecret]);
  assert.equal(phone.providerStatus, 422);
  assert.equal(phone.providerErrorLabel, "号码无效");
  assert.equal(phone.responseFormatLabel, "JSON");
  assert.doesNotMatch(`${phone.reason} ${phone.detail}`, /PHONE_FIXTURE_SECRET/);

  const oauthSecret = "OAUTH_FIXTURE_SECRET";
  const oauth = describeReloginFailure({
    error: {
      code: "oauth_upstream_error",
      stage: "oauth_authorize",
      message: "请求失败",
      detail: `provider detail ${oauthSecret}`,
      diagnostics: {
        provider_status: 401,
        oauth_step: "token_exchange",
        oauth_reason: "provider_error",
        response_format: "json",
        secret: oauthSecret,
      },
    },
  }, [oauthSecret]);
  assert.equal(oauth.providerStatus, 401);
  assert.equal(oauth.oauthStepLabel, "令牌交换");
  assert.equal(oauth.oauthReasonLabel, "上游错误页");
  assert.equal(oauth.responseFormatLabel, "JSON");
  assert.doesNotMatch(`${oauth.reason} ${oauth.detail}`, /OAUTH_FIXTURE_SECRET/);
});
