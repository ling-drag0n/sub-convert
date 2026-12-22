import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWebSessionResult } from "../src/web-session-result.mjs";
import {
  createRunOutputPath,
  publishRunOutput,
  readValidatedOutput,
} from "../src/job-output.mjs";

const email = "web-output@example.test";
const token = (claims) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

function document() {
  return buildWebSessionResult({
    email,
    session: {
      user: { email },
      expires: "2099-01-01T00:00:00.000Z",
      accessToken: token({ email, chatgpt_account_id: "acct-output" }),
      provider_specific_unknown: { keep: "all" },
    },
    cookies: [{
      name: "session-cookie",
      value: "cookie-value",
      domain: "chatgpt.com",
      path: "/",
      secure: true,
    }],
    workspaces: [{ id: "acct-output", name: "Output", kind: "organization" }],
  });
}

test("Web 输出发布与读取保持原始 JSON 保真", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sub-convert-web-output-"));
  try {
    const outputPath = path.join(root, "web-session.json");
    const tempPath = createRunOutputPath(outputPath, "fixture-run");
    const source = document();
    const raw = `${JSON.stringify(source, null, 2)}\n`;
    await fs.writeFile(tempPath, raw, { encoding: "utf8" });
    const read = await readValidatedOutput(tempPath, email, {
      authorizationMode: "web",
      requireComplete: false,
    });
    assert.equal(read.raw, raw);
    assert.deepEqual(read.data.session.provider_specific_unknown, { keep: "all" });
    assert.equal(read.credentials.access_token, source.credentials.access_token);

    const published = await publishRunOutput({
      tempPath,
      outputPath,
      runId: "00000000-0000-4000-8000-000000000101",
      expectedEmail: email,
      authorizationMode: "web",
      isCurrent: () => true,
    });
    assert.equal(published.data.type, "chatgpt-web-session");
    assert.equal(await fs.readFile(published.outputPath, "utf8"), raw);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
