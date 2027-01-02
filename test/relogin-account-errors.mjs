import assert from "node:assert/strict";
import test from "node:test";

import { describeReloginFailure } from "../web/src/studio/domain/relogin-errors.mjs";
import { accountFailureCode } from "../shared/account-failure.mjs";
import { isPermanentAccountFailure } from "../src/console/domain/job-policy.mjs";

const ACCOUNT_DELETED_OR_DEACTIVATED =
  "You do not have an account because it has been deleted or deactivated. " +
  "If you believe this was an error, please contact us through our help center at help.openai.com.";

function assertAccountUnavailable(failure, detail = ACCOUNT_DELETED_OR_DEACTIVATED) {
  assert.equal(failure.category, "account_unavailable");
  assert.equal(failure.code, "account_unavailable");
  assert.equal(failure.label, "账号已删除或停用");
  assert.match(failure.reason, /删除.*停用|停用.*删除/);
  assert.equal(failure.detail, detail);
  assert.equal(failure.retryable, false);
}

test("监控与重登使用同一账号判定，并保留原有永久错误识别", () => {
  for (const [message, code] of [
    [ACCOUNT_DELETED_OR_DEACTIVATED, "account_unavailable"],
    ["You do not have an account because it has been deleted.", "account_deleted"],
    ["Your account has been deactivated.", "account_deactivated"],
    ["This account is suspended.", "account_suspended"],
    ["user_disabled", "account_disabled"],
    ["账号已删除或停用", "account_unavailable"],
  ]) {
    assert.equal(accountFailureCode(message), code);
    assert.equal(isPermanentAccountFailure(message), true);
  }
  for (const message of ["account not found", "The account has not been deleted.", "用户取消", "timed out"]) {
    assert.equal(accountFailureCode(message), "");
    assert.equal(isPermanentAccountFailure(message), false);
  }
});

test("通用 canceled/relogin_failed 代码结合上游原文归类为账号已删除或停用", () => {
  for (const payload of [
    {
      code: "canceled",
      message: ACCOUNT_DELETED_OR_DEACTIVATED,
    },
    {
      code: "relogin_failed",
      message: "重登失败",
      detail: ACCOUNT_DELETED_OR_DEACTIVATED,
    },
  ]) {
    assertAccountUnavailable(describeReloginFailure(payload));
  }
});

test("带字段的 Error 对象（非 plain object）保留上游账号状态错误", () => {
  const error = new Error("重登失败");
  error.code = "relogin_failed";
  error.detail = ACCOUNT_DELETED_OR_DEACTIVATED;

  assertAccountUnavailable(describeReloginFailure(error));
});

test("嵌套 error.code 的 account_deactivated/account_deleted 保持精确类别并保留原文", () => {
  for (const [code, detail] of [
    ["account_deactivated", "The account was deactivated by the provider."],
    ["account_deleted", "The account has been deleted by the provider."],
  ]) {
    const failure = describeReloginFailure({
      code: "relogin_failed",
      message: "重登失败",
      error: { code, message: detail },
    });
    assert.equal(failure.category, code);
    assert.equal(failure.code, code);
    assert.equal(failure.detail, detail);
  }
});

test("已描述的失败再次描述时 reason/detail/category 保持稳定", () => {
  const first = describeReloginFailure({
    code: "relogin_failed",
    message: "重登失败",
    detail: ACCOUNT_DELETED_OR_DEACTIVATED,
  });
  const second = describeReloginFailure(first);

  assert.deepEqual(
    {
      reason: second.reason,
      detail: second.detail,
      category: second.category,
    },
    {
      reason: first.reason,
      detail: first.detail,
      category: first.category,
    },
  );
});

test("真正的用户取消没有账号错误时不误判为账号禁用", () => {
  const failure = describeReloginFailure({
    code: "canceled",
    message: "已取消此账号，其他账号继续",
  });

  assert.notEqual(failure.category, "account_unavailable");
  assert.notEqual(failure.category, "account_disabled");
  assert.notEqual(failure.category, "account_deleted");
  assert.notEqual(failure.category, "account_deactivated");
});

test("account not found 与 timeout 分别保持各自分类，不归入账号已删除或停用", () => {
  const notFound = describeReloginFailure({
    code: "relogin_failed",
    message: "account not found",
  });
  assert.equal(notFound.category, "account_not_found");
  assert.notEqual(notFound.category, "account_unavailable");

  const timeout = describeReloginFailure({
    code: "task_timeout",
    message: "重登请求等待超时",
  });
  assert.equal(timeout.category, "timeout");
  assert.equal(timeout.code, "task_timeout");
  assert.notEqual(timeout.category, "account_unavailable");
});

test("账号错误详情继续对敏感值脱敏", () => {
  const email = "alice@example.test";
  const password = "fixture-password";
  const detail = `${ACCOUNT_DELETED_OR_DEACTIVATED} email=${email} password=${password}`;
  const failure = describeReloginFailure(
    { code: "relogin_failed", message: "重登失败", detail },
    [email, password],
  );

  assert.equal(failure.category, "account_unavailable");
  assert.doesNotMatch(failure.reason, new RegExp(email.replace(".", "\\.")));
  assert.doesNotMatch(failure.reason, new RegExp(password));
  assert.doesNotMatch(failure.detail, new RegExp(email.replace(".", "\\.")));
  assert.doesNotMatch(failure.detail, new RegExp(password));
  assert.match(failure.detail, /\[已隐藏\]/);
});
