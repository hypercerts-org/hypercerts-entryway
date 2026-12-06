import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { preflightTestTimeoutMs } from "./support/outgoing-moover-preflight.mjs";

// Fixed no-move TECH-690 preflight suite: single worker, no retries, no
// traces or captures. Only the reviewed launcher may dispatch this config.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
export default defineConfig({
  testDir: "./browser",
  testMatch: "outgoing-moover-preflight.spec.mjs",
  reporter: "list",
  forbidOnly: true,
  workers: 1,
  retries: 0,
  repeatEach: 1,
  timeout: preflightTestTimeoutMs,
  // Repository-owned scratch (ignored `.runtime/`), not a shared directory.
  outputDir: fileURLToPath(
    new URL("./.runtime/outgoing-moover-preflight-output", import.meta.url),
  ),
  use: {
    ignoreHTTPSErrors: false,
    screenshot: "off",
    trace: "off",
    video: "off",
  },
});
