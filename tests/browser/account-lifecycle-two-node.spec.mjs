import {
  openAccountSection,
  openAccountView,
} from "./support/account-navigation.mjs";
import { test, expect } from "@playwright/test";
import { decodeJwt } from "jose";
import { openSandboxDatabase } from "../support/sandbox-registry.mjs";
import { loadConfig } from "../../dist/src/config.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import { createAccount } from "../support/helpers/browser-oauth.mjs";
import { nodeRouting } from "../support/helpers/incoming-nodes.mjs";
import { createSharedEmailPair } from "./support/email-chooser-fixture.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import { beginAuthorization, finishConsent } from "./support/oauth-client.mjs";
import { refresh, write } from "./support/dpop-session.mjs";

// Process configuration (database selection) plus the fixture sandbox hosts.
const config = {
  ...(await loadConfig()),
  pds: (await readSandboxConfig()).pds,
};
const nodes = nodeRouting(config.issuer, ["entryway", "entryway-replica"]);

test("cross-node grant revocation and held access token expiry", async ({
  page,
}) => {
  test.setTimeout(480_000);
  await nodes.load();
  const db = await openSandboxDatabase(config.database);
  try {
    const identity = await createAccount(page, "lifecycle-live");
    for (const client of ["primary", "secondary"]) {
      await beginAuthorization(page, {
        client,
        identifier: config.issuer,
        prompt: "consent",
      });
      await finishConsent(page, identity.did);
    }
    const primary = await db.get("client:primary:sessions", identity.did);
    const secondary = await db.get("client:secondary:sessions", identity.did);
    const held = primary.tokenSet.access_token;
    const { exp } = decodeJwt(held);
    expect(Number.isInteger(exp)).toBe(true);
    expect(exp * 1000 - Date.now()).toBeGreaterThan(10_000);
    await nodes.stage(
      "revoke",
      0,
      identity.did,
      async () => {
        await page.goto(`${config.issuer}/account`);
        await openAccountView(page, "Apps");
        const form = page
          .locator('form[action="/account/grant-revoke"]')
          .filter({
            has: page.locator(
              `input[name="clientId"][value="${config.clientUrl}/client-metadata.json"]`,
            ),
          });
        const response = page.waitForResponse(
          (r) =>
            r.url() === `${config.issuer}/account/grant-revoke` &&
            r.request().method() === "POST",
        );
        await form
          .getByRole("button", { name: "Revoke application access" })
          .click();
        nodes.expectServed(await response, "grant revocation");
        expect((await response).status()).toBe(303);
      },
      { page },
    );
    await nodes.stage("refresh", 1, identity.did, async () => {
      const revoked = await refresh({
        config,
        nodes,
        db,
        client: "primary",
        session: primary,
        role: 1,
      });
      expect(revoked.response.status).toBe(400);
      expect(revoked.body.error).toBe("invalid_grant");
      const control = await refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session: secondary,
        role: 1,
      });
      expect(control.response.status).toBe(200);
      expect(control.body.sub).toBe(identity.did);
      secondary.tokenSet = control.body;
    });
    nodes.expectAlternation(["revoke", "refresh"], identity.did);
    expect(
      (
        await write({
          config,
          session: primary,
          did: identity.did,
          token: held,
          label: "before expiry",
        })
      ).status,
    ).toBe(200);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, exp * 1000 - Date.now() + 2_000)),
    );
    expect(
      (
        await write({
          config,
          session: primary,
          did: identity.did,
          token: held,
          label: "after expiry",
        })
      ).status,
    ).toBe(401);
    const control = await nodes.stage("control refresh", 1, identity.did, () =>
      refresh({
        config,
        nodes,
        db,
        client: "secondary",
        session: secondary,
        role: 1,
      }),
    );
    expect(control.response.status).toBe(200);
    expect(
      (
        await write({
          config,
          session: secondary,
          did: identity.did,
          token: control.body.access_token,
          label: "expiry control",
        })
      ).status,
    ).toBe(200);
  } finally {
    await db.close();
  }
});

test("a form opened on one node cannot issue after a mailbox change on the other", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await nodes.load();
  const runId = Date.now().toString(36);
  const pair = await createSharedEmailPair(browser, {
    prefix: "tn",
    runId,
    database: config.database,
  });
  const nextEmail = `tn-${runId}-new@example.test`;
  const name = `stale-${runId}`;
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const stale = await context.newPage();
  const change = await context.newPage();
  try {
    await nodes.stage(
      "open password form",
      0,
      pair.first.did,
      async () => {
        await stale.goto(`${config.issuer}/login`);
        await stale
          .getByLabel("Email address", { exact: true })
          .fill(pair.email);
        const since = Date.now();
        await stale.getByRole("button", { name: "Send sign-in code" }).click();
        const code = await waitForMailpitCode({ recipient: pair.email, since });
        await stale.getByLabel("Sign-in code", { exact: true }).fill(code.code);
        await stale.getByRole("button", { name: "Verify code" }).click();
        await stale
          .getByRole("button", {
            name: `Continue with this account: ${pair.first.handle}, ${pair.first.did}`,
          })
          .click();
        await openAccountView(stale, "Apps");
        await stale.getByRole("link", { name: "Create app password" }).click();
        await stale.getByLabel("App password name").fill(name);
      },
      { page: stale },
    );
    await nodes.stage(
      "change mailbox",
      1,
      pair.first.did,
      async () => {
        await change.goto(
          `${config.issuer}/account?did=${encodeURIComponent(pair.first.did)}`,
        );
        await openAccountView(change, "Account");
        await openAccountSection(change, "Email and identity");
        const since = Date.now();
        await change
          .getByRole("button", { name: "Start email change" })
          .click();
        const oldCode = await waitForMailpitCode({
          recipient: pair.email,
          since,
        });
        await change
          .getByLabel("Current email verification code")
          .fill(oldCode.code);
        await change
          .getByLabel("New primary email", { exact: true })
          .fill(nextEmail);
        const nextSince = Date.now();
        await change
          .getByRole("button", { name: "Verify current email and continue" })
          .click();
        const newCode = await waitForMailpitCode({
          recipient: nextEmail,
          since: nextSince,
        });
        await change
          .getByLabel("New email verification code")
          .fill(newCode.code);
        await change.getByRole("button", { name: "Confirm new email" }).click();
        await expect(
          change.getByRole("heading", { name: "Primary email updated" }),
        ).toBeVisible();
      },
      { page: change },
    );
    await nodes.stage(
      "submit old form",
      0,
      pair.first.did,
      async () => {
        const response = stale.waitForResponse(
          (item) =>
            item.request().method() === "POST" &&
            new URL(item.url()).pathname === "/account/app-password-create",
        );
        await stale
          .getByRole("button", { name: "Create app password" })
          .click();
        const refused = await response;
        expect(refused.status()).toBe(403);
        // The stale form still names the DID it was opened for, which the
        // action rechecks against the moved binding.
        expect(
          new URLSearchParams(refused.request().postData()).get("did"),
        ).toBe(pair.first.did);
        await expect(stale.getByRole("alert")).toHaveText(
          "The selected account is not linked to this verified identity",
        );
        await expect(
          stale.getByRole("link", { name: "Return to account settings" }),
        ).toHaveAttribute("href", "/account");
        await expect(stale.getByTestId("app-password")).toHaveCount(0);
      },
      { page: stale },
    );
    nodes.expectAlternation(
      ["open password form", "change mailbox", "submit old form"],
      pair.first.did,
    );
    const ownerContext = await browser.newContext({ ignoreHTTPSErrors: false });
    const owner = await ownerContext.newPage();
    const sibling = await context.newPage();
    const signIn = async (page, email) => {
      await page.goto(`${config.issuer}/login`);
      await page.getByLabel("Email address", { exact: true }).fill(email);
      const since = Date.now();
      await page.getByRole("button", { name: "Send sign-in code" }).click();
      const code = await waitForMailpitCode({ recipient: email, since });
      await page.getByLabel("Sign-in code", { exact: true }).fill(code.code);
      await page.getByRole("button", { name: "Verify code" }).click();
    };
    try {
      await nodes.stage(
        "sibling control",
        1,
        pair.second.did,
        async () => {
          await signIn(sibling, pair.email);
          await expect(sibling.getByTestId("account-did")).toHaveText(
            pair.second.did,
          );
          await openAccountView(sibling, "Apps");
          await expect(
            sibling.getByText("No app passwords.", { exact: true }),
          ).toBeVisible();
          await expect(sibling.getByText(name, { exact: true })).toHaveCount(0);
          await sibling
            .getByRole("link", { name: "Create app password" })
            .click();
          await sibling
            .getByLabel("App password name")
            .fill(`control-${runId}`);
          await sibling
            .getByRole("button", { name: "Create app password" })
            .click();
          await expect(sibling.getByTestId("app-password")).toBeVisible();
          await sibling
            .getByRole("link", { name: "Return to account settings" })
            .click();
          await expect(
            sibling.getByText(`control-${runId}`, { exact: true }),
          ).toBeVisible();
        },
        { page: sibling },
      );
      await nodes.stage(
        "new owner inventory",
        0,
        pair.first.did,
        async () => {
          await signIn(owner, nextEmail);
          await expect(owner.getByTestId("account-did")).toHaveText(
            pair.first.did,
          );
          await openAccountView(owner, "Apps");
          await expect(
            owner.getByText("No app passwords.", { exact: true }),
          ).toBeVisible();
          await expect(owner.getByText(name, { exact: true })).toHaveCount(0);
          await expect(
            owner.getByText(`control-${runId}`, { exact: true }),
          ).toHaveCount(0);
          await owner
            .getByRole("link", { name: "Create app password" })
            .click();
          await owner.getByLabel("App password name").fill(`owner-${runId}`);
          await owner
            .getByRole("button", { name: "Create app password" })
            .click();
          await expect(owner.getByTestId("app-password")).toBeVisible();
          await owner
            .getByRole("link", { name: "Return to account settings" })
            .click();
          await expect(
            owner.getByText(`owner-${runId}`, { exact: true }),
          ).toBeVisible();
        },
        { page: owner },
      );
    } finally {
      await ownerContext.close();
    }
  } finally {
    await context.close();
  }
});
