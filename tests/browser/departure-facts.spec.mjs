// The departure-facts build (TECH-690 B0, plan 013a §4.2), run in the browser
// image by `./tests/local.sh departure-facts` through DEPARTURE_FACTS=1. A
// browser signs seven accounts up (Entryway's email-code sign-in and account
// password), collects the OAuth grants through Entryway's consent screen, and the
// build run (tests/support/departure-facts-build-run.mjs) does the rest with
// plain XRPC: seeding, the F7 and F9 (c) build cells, destination preparation,
// and the departures of A and B. Nothing is printed but fixed tokens; the
// sidecar in the bundle directory is the only file that holds a secret.
//
// This file imports nothing that reads the sandbox configuration when it loads,
// so `--list` works on a bare host; the sandbox helpers are imported inside the
// test.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "@playwright/test";
import { ACCOUNTS, checked } from "../support/helpers/departure-facts.mjs";
import {
  MIGRATION_SCOPE,
  O_PLUS_SCOPE,
} from "../support/helpers/departure-facts-steps.mjs";
import {
  BuildDepartureFailedError,
  REQUIRED_GRANTS,
  runBuild,
} from "../support/departure-facts-build-run.mjs";
import { authorizeGrant } from "../support/departure-facts-oauth.mjs";
import { createMailboxReader } from "../support/departure-facts-departure.mjs";
import {
  createRealClock,
  createTransport,
} from "../support/departure-facts-transport.mjs";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`departure-facts build missing ${name}`);
  return value;
};

test("departure facts build: sign-ups, grants, seeding, build cells and the departures of A and B", async ({
  browser,
}) => {
  const bundleDir = required("DEPARTURE_FACTS_BUNDLE");
  const receiptsDir = required("DEPARTURE_FACTS_RECEIPTS");
  const access = JSON.parse(
    readFileSync(required("INCOMING_ACCESS_PATH"), "utf8"),
  );
  const { createAccount } =
    await import("../support/helpers/browser-oauth.mjs");
  const { config } = await import("./support/oauth-client.mjs");
  const { openAccountSection, openAccountView } =
    await import("./support/account-navigation.mjs");
  const { enterSignInCode } =
    await import("../support/helpers/browser-oauth.mjs");
  const { waitForMailpitCode } = await import("../support/helpers/mailpit.mjs");

  const identities = {};
  for (const account of ACCOUNTS)
    await checked(`sign-up-${account.toLowerCase()}`, async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const { did, email, handle } = await createAccount(
          page,
          `df-${account.toLowerCase()}`,
        );
        // The password never enters a Playwright step title.
        const password = randomBytes(18).toString("base64url");
        await openAccountView(page, "Account");
        await openAccountSection(page, "Account password");
        await page.getByRole("link", { name: "Set account password" }).click();
        const form = page.locator('form[action="/account/password-set"]');
        await form
          .getByLabel("New account password")
          .evaluate((input, value) => {
            input.value = value;
          }, password);
        await form.getByRole("button").click();
        await page
          .getByRole("heading", { name: "Account password updated" })
          .waitFor();
        identities[account] = { did, email, handle, password, grants: {} };
      } finally {
        await context.close();
      }
    });

  // Entryway's sign-in for the OAuth flow: the email code, then consent. A fresh
  // browser context per grant, so the sign-in screen always appears.
  const signInAndConsent = async (page, identity) => {
    await page.getByLabel("Email", { exact: true }).fill(identity.email);
    const since = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const { code } = await waitForMailpitCode({
      recipient: identity.email,
      since,
    });
    await enterSignInCode(page, code);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    const consent = page.locator('form[action="/auth/consent"]');
    const authorize = consent.getByRole("button", {
      name: "Authorize",
      exact: true,
    });
    await authorize.waitFor();
    // Consent asks for this confirmation when the scope gives full control of
    // the identity.
    const acknowledge = consent.locator('input[name="acknowledge"]');
    if (await acknowledge.count()) await acknowledge.check();
    await authorize.click({ timeout: 30_000 }).catch(() => {
      // Already past consent: the redirect decides, not this click.
    });
  };

  for (const account of ACCOUNTS)
    for (const label of REQUIRED_GRANTS[account])
      await checked(
        `grant-${account.toLowerCase()}-${label === "O+" ? "oplus" : "o"}`,
        async () => {
          const context = await browser.newContext();
          try {
            identities[account].grants[label] = await authorizeGrant({
              page: await context.newPage(),
              identity: identities[account],
              scope: label === "O" ? MIGRATION_SCOPE : O_PLUS_SCOPE,
              issuer: config.issuer,
              plcUrl: access.plcUrl,
              readSignInCode: signInAndConsent,
            });
          } finally {
            await context.close();
          }
        },
      );

  const clock = createRealClock();
  const transport = createTransport({ access, clock, phase: "build" });
  // A failed departure is a finding, not a crash: the build wrote the bundle
  // and its marker, and the launcher carries on to capture and leg X.
  await runBuild({
    transport,
    identities,
    clock,
    readPlcToken: createMailboxReader({ transport }),
    randomSecret: () => randomBytes(24).toString("base64url"),
    bundleDir,
    receiptsDir,
    log: (line) => console.log(line),
  }).catch((error) => {
    if (!(error instanceof BuildDepartureFailedError)) throw error;
    console.log(error.message);
  });
});
