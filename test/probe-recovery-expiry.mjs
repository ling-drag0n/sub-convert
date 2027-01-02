import assert from "node:assert/strict";
import test from "node:test";

import { describeProbeFailure } from "../web/src/studio/api/probe.mjs";

test("测活恢复挑战过期显示 challenge_expired 原因", () => {
  const result = describeProbeFailure({
    code: "challenge_expired",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.code, "challenge_expired");
  assert.match(result.message, /过期/);
  assert.notEqual(result.message, "测活未完成，请稍后再试");
});
