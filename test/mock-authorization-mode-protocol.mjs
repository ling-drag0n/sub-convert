import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildWebSessionResult } from "../src/web-session-result.mjs";

const args = process.argv.slice(2);
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : "";
const email = option("--email");
const mode = option("--authorization-mode") || "oauth";
const outputPath = option("--sub2api-out") || option("--out");
const password = process.env.CHATGPT_LOGIN_PASSWORD;
if (password === "FAIL_WEB" && mode === "web" || password === "FAIL_OAUTH" && mode === "oauth") {
  throw new Error("FIXTURE_MODE_REJECTED: 本轮授权失败");
}
if (password === "SLOW_WEB" && mode === "web") await delay(3000);
const accountId = option("--workspace-id") || "workspace-a";
const workspaces = [
  { id: "workspace-a", name: "团队 A", kind: "organization" },
  { id: "workspace-b", name: "团队 B", kind: "organization" },
];
const claims = {
  email,
  sid: crypto.randomUUID(),
  "https://api.openai.com/auth": { chatgpt_account_id: accountId },
};
const accessToken = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const document = mode === "web" ? buildWebSessionResult({
  email,
  session: {
    accessToken,
    user: { email, unknown_user_field: ["retained"] },
    account_id: accountId,
    expires: "2099-01-01T00:00:00.000Z",
    unknown_session_field: { nested: [{ retained: true }] },
  },
  cookies: [
    { name: "session-token.0", value: "fixture-web-cookie", domain: "chatgpt.fixture", path: "/", secure: true },
    { name: "session-token.1", value: "fixture-web-cookie-tail", domain: "chatgpt.fixture", path: "/", secure: true },
  ],
  web: { callbackUrl: "http://chatgpt.fixture/" },
  workspaces,
  requestedWorkspaceId: option("--workspace-id"),
}) : {
  type: "sub2api-data",
  version: 1,
  accounts: [{
    type: "oauth",
    platform: "openai",
    credentials: {
      email,
      access_token: accessToken,
      refresh_token: "fixture-refresh-token",
      id_token: accessToken,
      chatgpt_account_id: accountId,
    },
    extra: { email, workspace_id: accountId, workspaces },
  }],
};
await fs.mkdir(path.dirname(outputPath), { recursive: true });
await fs.writeFile(outputPath, JSON.stringify(document), { mode: 0o600 });
console.log(mode === "web"
  ? `[ok] Saved ChatGPT web session data: ${outputPath}`
  : `[ok] Saved sub2api import: ${outputPath}`);
