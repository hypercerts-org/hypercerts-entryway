import { defineConfig } from "@playwright/test";
import { departureTestTimeoutMs } from "./support/outgoing-moover-gate.mjs";

process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
export default defineConfig({
  testDir: "./browser",
  testMatch: "outgoing-moover-journey.spec.mjs",
  reporter: "list",
  forbidOnly: true,
  workers: 1,
  retries: 0,
  repeatEach: 1,
  timeout: departureTestTimeoutMs,
  outputDir: "/dev/shm/outgoing-moover-output",
  use: {
    ignoreHTTPSErrors: false,
    screenshot: "off",
    trace: "off",
    video: "off",
  },
});
