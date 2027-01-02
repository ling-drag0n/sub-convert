import fs from "node:fs/promises";
import crypto from "node:crypto";
import readline from "node:readline/promises";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const original = args.includes("--refresh-sub2api")
  ? JSON.parse(await fs.readFile(option("--refresh-sub2api"), "utf8")).accounts[0]
  : null;
const email = original?.credentials.email || option("--email");
const outputPath = option("--sub2api-out");
const requested = args.includes("--workspace-id") ? option("--workspace-id") : "";
const workspaces = [
  { id: "workspace-a", name: "团队 A", kind: "organization" },
  { id: "workspace-personal", name: "个人空间", kind: "personal" },
  { id: "workspace-b", name: "团队 B", kind: "organization" },
];
const selected = original?.extra.workspace_id || requested || workspaces[0].id;
if (process.env.CHATGPT_LOGIN_PASSWORD !== "WORKSPACE_FIXTURE_PASSWORD") {
  throw new Error("FIXTURE_PASSWORD_MISSING: 空间切换未复用服务端保存的资料");
}
if (requested && email.startsWith("workspace-slow")) {
  await new Promise((resolve) => setTimeout(resolve, 750));
}
if (requested && email.startsWith("workspace-email")) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("[3/5] Email OTP page reached. Enter code, or type r to resend.");
    const code = await rl.question("Email OTP (r=resend, q=quit): ");
    if (code.trim() !== "123456") throw new Error("FIXTURE_EMAIL_CODE_REJECTED");
  } finally {
    rl.close();
  }
}
if (requested === "workspace-b" && email.startsWith("workspace-fail")) {
  throw new Error("FIXTURE_WORKSPACE_REJECTED: 目标空间授权失败");
}
const accountId = requested && email.startsWith("workspace-wrong") ? "workspace-a" : selected;
const claims = {
  email,
  sid: `authsess-${crypto.randomUUID()}`,
  jti: process.env.SUB_CONVERT_ENVIRONMENT_ATTEMPT_ID,
  "https://api.openai.com/auth": { chatgpt_account_id: accountId },
};
const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
await fs.writeFile(outputPath, JSON.stringify({
  type: "sub2api-data",
  version: 1,
  accounts: [{
    platform: "openai",
    type: "oauth",
    credentials: {
      email,
      access_token: token,
      refresh_token: `fixture-refresh-${accountId}`,
      id_token: token,
      chatgpt_account_id: accountId,
    },
    extra: { email, workspace_id: selected, workspaces },
  }],
}));
console.log(`[ok] Saved sub2api import: ${outputPath}`);
