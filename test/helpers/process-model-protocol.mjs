import { fileURLToPath } from "node:url";
import { TlsFingerprintTransport } from "../../src/tls-transport.mjs";

const transport = new TlsFingerprintTransport({
  cloudflareSolver: false,
  pythonResolver: async () => ({ command: process.execPath, args: [] }),
  workerScript: fileURLToPath(new URL("./process-model-worker.mjs", import.meta.url)),
});
const result = await transport.send({ operation: "fixture" });
if (process.argv.includes("--close-worker")) {
  await transport.close();
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
} else {
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.kill(process.pid, "SIGABRT"));
}
