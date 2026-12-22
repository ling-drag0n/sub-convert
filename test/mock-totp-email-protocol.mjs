#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const args = parseArgs(process.argv.slice(2));
const rl = readline.createInterface({ input, output });

try {
  // 这个 fixture 模拟：自动 TOTP 已提交，但上游随后要求邮箱验证码。
  process.stdout.write("[mfa] TOTP 2FA challenge reached.\n");
  process.stdout.write("[mfa] Generated a 6-digit code from the configured 2FA key.\n");
  process.stdout.write("[login] Upstream requires email verification after the TOTP submission.\n");
  process.stdout.write(`[email-otp-requested-at] ${new Date().toISOString()}\n`);
  process.stdout.write("[3/5] Email OTP page reached.\n");
  process.stdout.write("Email OTP (r=resend, q=quit): ");

  for (;;) {
    const code = (await rl.question("")).trim();
    if (code === "r") {
      process.stdout.write("[email-otp-requested-at] " + new Date().toISOString() + "\n");
      process.stdout.write("Email OTP (r=resend, q=quit): ");
      continue;
    }
    if (code === "q") {
      process.exitCode = 1;
      break;
    }
    if (code !== "654321") {
      process.stdout.write("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。\n");
      process.stdout.write("Email OTP (r=resend, q=quit): ");
      continue;
    }
    await writeCompleted(args.sub2apiOut, args.email);
    break;
  }
} finally {
  rl.close();
}

async function writeCompleted(outputPath, email) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: [],
    accounts: [{
      name: `oauth---${email}`,
      platform: "openai",
      type: "oauth",
      credentials: {
        access_token: `fixture-access-${email}`,
        chatgpt_account_id: `fixture-account-${email}`,
        email,
        id_token: `fixture-id-${email}`,
        refresh_token: `fixture-refresh-${email}`,
      },
      extra: {
        email,
        chatgpt_user_id: `fixture-user-${email}`,
        workspace_id: `fixture-account-${email}`,
        workspaces: [{
          id: `fixture-account-${email}`,
          name: "Fixture Workspace",
          kind: "personal",
        }],
      },
    }],
  }, null, 2)}\n`);
  console.log(`[ok] Saved sub2api import: ${outputPath}`);
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--email") parsed.email = argv[++index];
    else if (argv[index] === "--sub2api-out") parsed.sub2apiOut = argv[++index];
  }
  return parsed;
}
