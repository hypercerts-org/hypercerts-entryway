// Sign-in and consent situations from the consent map that no other browser
// test drives end to end. Unit tests cover each branch with a fake provider;
// these prove the real provider and Entryway agree in a real browser.
//
// Sandbox apps: primary (trusted, no signup opt-in), secondary (trusted, opts
// in), untrusted (confidential, opts in, not trusted) and public (no client
// authentication, opts in, not trusted).
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { openSandboxDatabase } from "../support/sandbox-registry.mjs";
import {
  NoMailpitMessageError,
  waitForMailpitCode,
} from "../support/helpers/mailpit.mjs";

const config = JSON.parse(
  readFileSync(
    process.env.SERVICE_CONFIG_PATH ?? "./.runtime/config.json",
    "utf8",
  ),
);
const databasePath =
  process.env.TEST_ACCOUNT_DATABASE_PATH ??
  "/entryway-data/account-authority.sqlite";
const runId = Date.now().toString(36);
const identity = (name) => ({
  email: `consent-map-${runId}-${name}@example.test`,
  handle: `cm-${runId}-${name}.entryway.atmosbox.test`,
});

test.describe.configure({ mode: "serial" });

let context;
let page;
// Signed up in `context` through primary, so this browser remembers it fresh
// and the account has allowed primary.
const carol = identity("c");

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ ignoreHTTPSErrors: false });
  page = await context.newPage();
});
test.afterAll(async () => {
  await context?.close();
});

const loginUrl = ({ client, email, prompt, scope }) => {
  const url = new URL("/client/login", config.clientUrl);
  url.searchParams.set("identifier", config.issuer);
  url.searchParams.set("client", client);
  if (email) url.searchParams.set("email", email);
  if (prompt) url.searchParams.set("prompt", prompt);
  if (scope) url.searchParams.set("scope", scope);
  return url.href;
};
const consentFor = (target, did) =>
  target
    .locator('form[action="/auth/consent"]')
    .filter({ has: target.locator(`input[name="did"][value="${did}"]`) });
const chooserRow = (target, did) =>
  target.locator(
    `form[action="/auth/remembered-login"] button[name="did"][value="${did}"]`,
  );
const enterYourCode = (target) =>
  target.getByRole("heading", { name: "Enter your code" });
const signedInAs = (target) => target.getByTestId("signed-in-did");

// Types the emailed code. The complete code submits the page by itself, so
// the caller waits for what follows instead of pressing Verify.
async function enterEmailedCode(target, email, since) {
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await target.getByLabel("Sign-in code").fill(code);
}

// No new sign-in email arrives within a few seconds.
async function expectNoCodeSent(email, since) {
  await expect(
    waitForMailpitCode({ recipient: email, since, timeoutMs: 3_000 }),
  ).rejects.toThrow(NoMailpitMessageError);
}

// Signs up through `client` with prompt=create and stops after "Create",
// leaving the page on whatever comes next.
async function signUp(target, client, account) {
  const since = Date.now();
  await target.goto(loginUrl({ client, prompt: "create" }));
  await target.getByLabel("Email", { exact: true }).fill(account.email);
  await target.getByRole("button", { name: "Continue" }).click();
  await expect(enterYourCode(target)).toBeVisible();
  await enterEmailedCode(target, account.email, since);
  await expect(
    target.getByRole("heading", { name: "Choose your handle" }),
  ).toBeVisible();
  await target.getByLabel("Handle", { exact: true }).fill(account.handle);
  await target.getByRole("button", { name: "Create", exact: true }).click();
}

// Backdates this account's remembered sessions past the seven-day freshness
// window. There is no product path to age a session, so the test edits the
// stored device-account record the provider reads on every authorization.
async function ageRememberedSessions(did) {
  const db = await openSandboxDatabase({
    backend: "sqlite",
    path: databasePath,
  });
  try {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    let aged = 0;
    for (const { key, value } of await db.list("oauth:device-accounts")) {
      if (value.did !== did) continue;
      await db.set("oauth:device-accounts", key, {
        ...value,
        createdAt: old,
        updatedAt: old,
      });
      aged++;
    }
    expect(aged).toBeGreaterThan(0);
  } finally {
    await db.close();
  }
}

test("setup: carol signs up through the primary app and allows it", async () => {
  await signUp(page, "primary", carol);
  const consent = page.locator('form[action="/auth/consent"]');
  await expect(consent).toBeVisible();
  carol.did = await consent.locator('input[name="did"]').inputValue();
  const client = page.locator(".consent-app");
  await expect(client).toContainText("Hypercerts test client");
  await expect(client).toContainText(
    `${new URL(config.clientUrl).origin}/client-metadata.json`,
  );
  await consent.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
});

test("email hint, browser not signed in: code, then consent even for an allowed app", async ({
  browser,
}) => {
  const fresh = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const other = await fresh.newPage();
    const since = Date.now();
    await other.goto(loginUrl({ client: "primary", email: carol.email }));
    await expect(enterYourCode(other)).toBeVisible();
    await enterEmailedCode(other, carol.email, since);
    const consent = consentFor(other, carol.did);
    await expect(consent).toBeVisible();
    await consent
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect(signedInAs(other)).toHaveText(carol.did);
  } finally {
    await fresh.close();
  }
});

test("email hint, signed in within 7 days, app allowed: signed in with no code or consent", async () => {
  const since = Date.now();
  await page.goto(loginUrl({ client: "primary", email: carol.email }));
  await expect(signedInAs(page)).toHaveText(carol.did);
  await expectNoCodeSent(carol.email, since);
});

test("email hint from a public app: consent without a code, even after allowing it", async () => {
  const since = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.goto(loginUrl({ client: "public", email: carol.email }));
    const consent = consentFor(page, carol.did);
    await expect(consent).toBeVisible();
    await consent
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect(signedInAs(page)).toHaveText(carol.did);
  }
  await expectNoCodeSent(carol.email, since);
});

test("no hint, signed in within 7 days: the remembered account is offered, consent until the app is allowed, then signed straight in", async () => {
  // The chooser alone comes first, naming the account and its full address.
  await page.goto(loginUrl({ client: "untrusted" }));
  await expect(
    page.getByRole("heading", { name: "Continue with an existing account" }),
  ).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
  const row = chooserRow(page, carol.did);
  await expect(row).toHaveAccessibleName(`Sign in as @${carol.handle}`);
  await expect(row.locator(".account-row-email")).toHaveText(carol.email);
  await expect(consentFor(page, carol.did)).toHaveCount(0);
  // An app the account never allowed gets consent for the chosen account.
  await row.click();
  const consent = consentFor(page, carol.did);
  await expect(consent).toBeVisible();
  await consent.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
  // Once a confidential client holds every scope, the same choice signs in
  // with no consent page.
  await page.goto(loginUrl({ client: "untrusted" }));
  await chooserRow(page, carol.did).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
  await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);
});

test("email hint, signed in over 7 days ago: code, then consent", async () => {
  await ageRememberedSessions(carol.did);
  const since = Date.now();
  await page.goto(loginUrl({ client: "primary", email: carol.email }));
  await expect(enterYourCode(page)).toBeVisible();
  await enterEmailedCode(page, carol.email, since);
  const consent = consentFor(page, carol.did);
  await expect(consent).toBeVisible();
  await consent.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
});

test("an approved app that asks for a new scope sees consent again, and only for what it lacks", async () => {
  // The first request is narrow: the app was never allowed, so consent shows.
  const since = Date.now();
  await page.goto(
    loginUrl({ client: "secondary", email: carol.email, scope: "atproto" }),
  );
  const first = consentFor(page, carol.did);
  await expect(first).toBeVisible();
  await first.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
  // The same narrow request is now covered by the approval: no consent.
  await page.goto(
    loginUrl({ client: "secondary", email: carol.email, scope: "atproto" }),
  );
  await expect(signedInAs(page)).toHaveText(carol.did);
  await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);
  // The app's default request adds scopes the approval never covered.
  await page.goto(loginUrl({ client: "secondary", email: carol.email }));
  const widened = consentFor(page, carol.did);
  await expect(widened).toBeVisible();
  await widened.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(signedInAs(page)).toHaveText(carol.did);
  // Now that it holds them all, the wider request signs straight in.
  await page.goto(loginUrl({ client: "secondary", email: carol.email }));
  await expect(signedInAs(page)).toHaveText(carol.did);
  await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);
  await expectNoCodeSent(carol.email, since);
});

test("universal space read_self scope renders space details and enforces required acknowledgment", async () => {
  await page.goto(
    loginUrl({
      client: "untrusted",
      email: carol.email,
      scope: "atproto space:*?authority=*&action=read_self",
    }),
  );
  const consent = consentFor(page, carol.did);
  await expect(consent).toBeVisible();
  await expect(consent).toContainText("Spaces");
  await expect(consent).toContainText("All spaces on the network");
  await expect(consent).toContainText("Read own data");
  await expect(consent).toContainText(
    "Every space and all of your personal data",
  );
  const ack = consent.getByLabel(
    "I trust this app with sensitive access to my account",
  );
  await expect(ack).toBeVisible();
  await expect(ack).toBeChecked({ checked: false });
  const authorize = consent.getByRole("button", {
    name: "Authorize",
    exact: true,
  });
  await authorize.click();
  await expect(consent).toBeVisible();
  await expect(signedInAs(page)).toHaveCount(0);
  await ack.check();
  await authorize.click();
  await expect(signedInAs(page)).toHaveText(carol.did);
});

test("new account through a trusted app that opts in skips consent, while returning still sees consent", async ({
  browser,
}) => {
  const skipped = identity("s");
  const fresh = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const other = await fresh.newPage();
    await signUp(other, "secondary", skipped);
    await expect(signedInAs(other)).toHaveText(/^did:plc:/);
    skipped.did = await signedInAs(other).textContent();
    await expect(other.locator('form[action="/auth/consent"]')).toHaveCount(0);
  } finally {
    await fresh.close();
  }
  // A returning sign-in on a fresh browser still sees consent even on an opt-in trusted client.
  const returning = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const other = await returning.newPage();
    const since = Date.now();
    await other.goto(loginUrl({ client: "secondary" }));
    await other.getByLabel("Email", { exact: true }).fill(skipped.email);
    await other.getByRole("button", { name: "Continue" }).click();
    await expect(enterYourCode(other)).toBeVisible();
    await enterEmailedCode(other, skipped.email, since);
    const consent = consentFor(other, skipped.did);
    await expect(consent).toBeVisible();
    await consent
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect(signedInAs(other)).toHaveText(skipped.did);
  } finally {
    await returning.close();
  }
});

for (const [client, name, displayName] of [
  ["untrusted", "u", "Hypercerts untrusted test client"],
  ["public", "p", "Hypercerts public test client"],
]) {
  test(`new account through the ${client} app that opts in still sees consent`, async ({
    browser,
  }) => {
    const fresh = await browser.newContext({ ignoreHTTPSErrors: false });
    try {
      const other = await fresh.newPage();
      await signUp(other, client, identity(name));
      const consent = other.locator('form[action="/auth/consent"]');
      await expect(consent).toBeVisible();
      const did = await consent.locator('input[name="did"]').inputValue();
      const shown = other.locator(".consent-app");
      await expect(shown).toContainText(
        `${new URL(config.clientUrl).origin}/client-metadata-${client}.json`,
      );
      await expect(other.getByText(displayName)).toHaveCount(0);
      await other.setViewportSize({ width: 320, height: 640 });
      await shown
        .locator("code")
        .evaluate((code) => code.append("a".repeat(600)));
      expect(
        await other.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await consent
        .getByRole("button", { name: "Authorize", exact: true })
        .click();
      await expect(signedInAs(other)).toHaveText(did);
    } finally {
      await fresh.close();
    }
  });
}
