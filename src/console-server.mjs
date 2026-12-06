#!/usr/bin/env node
import { createConsoleApplication } from "./console/application.mjs";
import { parseConsoleArguments } from "./console/config.mjs";

const application = await createConsoleApplication(parseConsoleArguments());

const shutdown = (signal) => {
  void application.close().catch((error) => {
    console.error(`[shutdown:${signal}] ${error.message}`);
    process.exitCode = 1;
  });
};

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

await application.start();
