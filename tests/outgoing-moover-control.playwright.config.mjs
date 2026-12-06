import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { preflightTestTimeoutMs } from "./support/outgoing-moover-preflight.mjs";

// Fixed no-move TECH-690 no-fallback control suite: single worker, no
// retries, no traces or captures. Only the reviewed launcher may dispatch this
// config, and only against the control runtime.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
export default defineConfig({
  testDir: "./browser",
  testMatch: "outgoing-moover-control.spec.mjs",
  reporter: "list",
  forbidOnly: true,
  workers: 1,
  retries: 0,
  repeatEach: 1,
  timeout: preflightTestTimeoutMs,
  // Repository-owned scratch (ignored `.runtime/`), not a shared directory.
  outputDir: fileURLToPath(
    new URL("./.runtime/outgoing-moover-control-output", import.meta.url),
  ),
  use: {
    ignoreHTTPSErrors: false,
    screenshot: "off",
    trace: "off",
    video: "off",
  },
});
