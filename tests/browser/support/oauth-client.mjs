import { expect } from "@playwright/test";
import { waitForMailpitCode } from "../../support/helpers/mailpit.mjs";
import {
  config,
  enterSignInCode,
} from "../../support/helpers/browser-oauth.mjs";

export { config };
export const databasePath =
  process.env.TEST_ACCOUNT_DATABASE_PATH ??
  "/entryway-data/account-authority.sqlite";

export function consentForm(page, did) {
  return page
    .locator('form[action="/auth/consent"]')
    .filter({ has: page.locator(`input[name="did"][value="${did}"]`) });
}

/** The chooser of the accounts linked to a verified email: one form. */
export function selectionForm(page) {
  return page.locator('form[action="/auth/select"]');
}

/** Every account row of that chooser, or the one that posts `did`. */
export function selectionRows(page) {
  return selectionForm(page).locator('button[name="did"]');
}

export function selectionRow(page, did) {
  return selectionForm(page).locator(`button[name="did"][value="${did}"]`);
}

/** One account's row in the chooser of accounts this browser remembers. */
export function chooserRow(page, did) {
  return page.locator(
    `form[action="/auth/remembered-login"] button[name="did"][value="${did}"]`,
  );
}

/**
 * Start an OAuth authorization through the synthetic client's login route.
 * The sandbox clients are `primary`, `secondary` (trusted, skips consent on
 * signup) and `untrusted` (opts in to the skip without being trusted).
 */
export async function beginAuthorization(
  page,
  { client = "primary", identifier = config.issuer, prompt, email } = {},
) {
  const login = new URL("/client/login", config.clientUrl);
  login.searchParams.set("identifier", identifier);
  login.searchParams.set("client", client);
  if (prompt) login.searchParams.set("prompt", prompt);
  if (email) login.searchParams.set("email", email);
  await page.goto(login.href);
}

export async function requestVisibleCode(page, email) {
  const since = Date.now();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Enter your code" }),
  ).toBeVisible();
  return waitForMailpitCode({ recipient: email, since });
}

// Sets the code without an input event, so the page does not submit by
// itself, then presses Verify. A page that auto-submits must not also click.
export async function verifyVisibleCode(page, code) {
  await enterSignInCode(page, code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
}

export async function finishConsent(page, did) {
  await consentForm(page, did)
    .getByRole("button", { name: "Authorize", exact: true })
    .click();
  await expect(page.getByTestId("signed-in-did")).toHaveText(did);
}

/**
 * Assert the primary client's session subject, token audience and an
 * account-scoped write for `account`. `headers` apply to both client calls, for
 * example to select a deployment-profile node; the responses are returned so
 * callers can inspect where each call was served.
 */
export async function assertOAuthSubjectAndWrite(
  page,
  account,
  { text, headers = {} },
) {
  const session = await page.request.get(
    `${config.clientUrl}/client/session?client=primary`,
    { headers },
  );
  expect(
    session.ok(),
    `client session status ${session.status()}`,
  ).toBeTruthy();
  const current = await session.json();
  // The OAuth client session DID is the subject returned by the token exchange.
  expect(current.did).toBe(account.did);
  const pds = config.pds.find(({ id }) => id === account.pdsId);
  expect(new URL(current.tokenInfo.aud).href).toBe(new URL(pds.url).href);

  const write = await page.request.post(`${config.clientUrl}/client/write`, {
    headers: {
      ...headers,
      origin: config.clientUrl,
      "x-csrf-token": current.csrf,
    },
    data: { client: "primary", text },
  });
  expect(write.ok(), `client write status ${write.status()}`).toBeTruthy();
  expect((await write.json()).uri).toContain(`at://${account.did}/`);
  return { session, write };
}
