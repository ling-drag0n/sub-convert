import fs from "node:fs/promises";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const behaviorFile = process.env.MOCK_OUTPUT_BEHAVIOR_FILE;
const behavior = (behaviorFile ? await fs.readFile(behaviorFile, "utf8") : "valid:default").trim();

let outputEmail = args.email;
if (args.refreshSub2api) {
  const existing = JSON.parse(await fs.readFile(args.refreshSub2api, "utf8"));
  outputEmail = existing.accounts?.[0]?.credentials?.email || existing.accounts?.[0]?.extra?.email;
}
if (behavior === "none") {
  console.log("[mock] exited successfully without writing a new output");
} else if (behavior === "truncated") {
  await fs.mkdir(path.dirname(args.sub2apiOut), { recursive: true });
  await fs.writeFile(args.sub2apiOut, '{"type":"sub2api-data","accounts":[');
  console.log(`[ok] Saved sub2api import: ${args.sub2apiOut}`);
} else if (behavior.startsWith("valid:")) {
  await writeOutput(args.sub2apiOut, behavior.slice("valid:".length) || "default", outputEmail);
  console.log(`[ok] Saved sub2api import: ${args.sub2apiOut}`);
} else {
  throw new Error(`unknown mock behavior: ${behavior}`);
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--email") result.email = argv[++index];
    else if (argv[index] === "--sub2api-out") result.sub2apiOut = argv[++index];
    else if (argv[index] === "--refresh-sub2api") result.refreshSub2api = argv[++index];
  }
  if (!result.email && !result.refreshSub2api) throw new Error("mock email is required");
  if (!result.sub2apiOut) throw new Error("mock output path is required");
  return result;
}

async function writeOutput(outputPath, tokenPrefix, outputEmail = args.email) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const email = outputEmail || "refresh@example.com";
  const account = {
    name: `oauth---${email}`,
    platform: "openai",
    type: "oauth",
    credentials: {
      access_token: `${tokenPrefix}-access`,
      refresh_token: `${tokenPrefix}-refresh`,
      id_token: `${tokenPrefix}-id`,
      chatgpt_account_id: `mock-account-${email}`,
      email,
    },
    extra: { email },
  };
  await fs.writeFile(outputPath, `${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: [],
    accounts: [account],
  }, null, 2)}\n`);
}
