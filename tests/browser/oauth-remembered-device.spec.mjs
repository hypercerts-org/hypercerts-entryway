import { test, expect } from "@playwright/test";
import { captureGallery } from "./support/visual-gallery.mjs";
import { assertChooserRowLayout } from "./support/visual-layout.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import {
  createSharedEmailPair,
  signUpOnPage,
} from "./support/email-chooser-fixture.mjs";
import {
  beginAuthorization,
  chooserRow,
  config,
  consentForm,
  databasePath,
  finishConsent,
  requestVisibleCode,
  selectionForm,
  selectionRow,
  selectionRows,
  verifyVisibleCode,
} from "./support/oauth-client.mjs";
import { ageRememberedAccount } from "./support/remembered-device.mjs";

const runId = Date.now().toString(36);
const chooserHeading = "Continue with an existing account";
const codeNote = "Sign in with an email code";
const rememberedChooser = (page) =>
  page.locator('form[action="/auth/remembered-login"]');

// select_account makes the authorization page list the device's accounts.
const listRememberedAccounts = (page) =>
  beginAuthorization(page, { prompt: "select_account" });

// Tabs until `locator` has focus, as a keyboard user reaches it.
async function tabTo(page, locator, key = "Tab") {
  for (
    let tab = 0;
    tab < 20 &&
    !(await locator.evaluate((element) => element === document.activeElement));
    tab++
  )
    await page.keyboard.press(key);
  await expect(locator).toBeFocused();
}

test("a remembered device older than seven days sends its code without asking for or showing the address", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const localPart = `remember-${runId}`;
  const account = {
    email: `${localPart}@example.test`,
    handle: `rd-${runId}.entryway.atmosbox.test`,
    pdsId: "pds1",
  };
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    await signUpOnPage(page, account);

    // A fresh device is offered without a code, under its full address.
    await listRememberedAccounts(page);
    await expect(
      page.getByRole("heading", { name: chooserHeading }),
    ).toBeVisible();
    const row = chooserRow(page, account.did);
    await expect(row).toHaveAccessibleName(`Sign in as @${account.handle}`);
    await expect(row.locator(".account-row-email")).toHaveText(account.email);
    await expect(row.locator(".account-row-note")).toHaveCount(0);
    await expect(page.getByLabel("Sign-in code")).toHaveCount(0);
    // A long address is cut inside the row and never widens the page.
    await assertChooserRowLayout(row, {
      handle: account.handle,
      email: account.email,
    });

    ageRememberedAccount(account.did, databasePath);
    await listRememberedAccounts(page);
    await expect(row).toHaveAccessibleName(
      `Sign in as @${account.handle}, ${codeNote}`,
    );
    // The address is masked once a code is needed: nobody typed it here.
    await expect(row.locator(".account-row-email")).toHaveText(
      "re***@example.test",
    );
    await captureGallery(page, {
      name: "oauth-remembered-entry",
      description: "Separate account remembered device requires email proof",
      heading: chooserHeading,
    });

    // Choosing the account sends the code to its own email, never typed here.
    const since = Date.now();
    await row.click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await expect(page.locator("#otp-help")).toHaveText(
      "We sent an 8-digit code to re***@example.test",
    );
    // The way back to the email form carries no address at all: only the
    // flow and its token.
    await expect(
      page.locator('form[action="/auth/another-account"] input'),
    ).toHaveCount(2);
    await captureGallery(page, {
      name: "oauth-remembered-code",
      description: "Separate account remembered device masked mailbox code",
      heading: "Enter your code",
    });
    const html = await page.content();
    expect(html).not.toContain(account.email);
    expect(html).not.toContain(localPart);

    const message = await waitForMailpitCode({
      recipient: account.email,
      since,
    });
    await verifyVisibleCode(page, message.code);
    await expect(consentForm(page, account.did)).toBeVisible();
    await finishConsent(page, account.did);

    // The proof renews the device: the account is one click away again. A
    // client it has not approved gets consent, at an address that survives
    // a reload of the page.
    await beginAuthorization(page, { client: "untrusted" });
    await expect(chooserRow(page, account.did)).toHaveAccessibleName(
      `Sign in as @${account.handle}`,
    );
    const chosen = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/auth/remembered-login",
    );
    await chooserRow(page, account.did).click();
    expect((await chosen).status()).toBe(303);
    await expect(consentForm(page, account.did)).toBeVisible();
    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    await page.reload();
    await expect(consentForm(page, account.did)).toBeVisible();
    await finishConsent(page, account.did);

    // A trusted client that already holds every scope signs the fresh
    // account straight in, with no consent page.
    await beginAuthorization(page);
    await chooserRow(page, account.did).click();
    await expect(page.getByTestId("signed-in-did")).toHaveText(account.did);
    await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);

    // prompt=login needs a new code even from a fresh device.
    await beginAuthorization(page, { prompt: "login" });
    await expect(chooserRow(page, account.did)).toHaveAccessibleName(
      `Sign in as @${account.handle}, ${codeNote}`,
    );
    const again = Date.now();
    await chooserRow(page, account.did).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await expect(page.locator("#otp-help strong")).toHaveText(
      "re***@example.test",
    );
    await verifyVisibleCode(
      page,
      (await waitForMailpitCode({ recipient: account.email, since: again }))
        .code,
    );
    await expect(consentForm(page, account.did)).toBeVisible();
    await finishConsent(page, account.did);
  } finally {
    await context.close();
  }
});

test("the chooser and its Learn more popover work from the keyboard, and Cancel returns access_denied", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const account = {
    email: `keys-${runId}@example.test`,
    handle: `kb-${runId}.entryway.atmosbox.test`,
    pdsId: "pds1",
  };
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    await signUpOnPage(page, account);
    await beginAuthorization(page);
    const row = chooserRow(page, account.did);
    await expect(row).toBeVisible();

    // "Learn more" opens its popover from the keyboard; Tab reaches its Close
    // button, and closing returns focus to the trigger.
    const learnMore = page.getByRole("button", { name: "Learn more" });
    await tabTo(page, learnMore);
    await page.keyboard.press("Enter");
    const popover = page.locator("#chooser-learn-more");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(
      "Cancel returns you to the application without signing in.",
    );
    await page.keyboard.press("Tab");
    await expect(popover.getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(popover).toBeHidden();
    await expect(learnMore).toBeFocused();

    // Backwards through "Another account" and "Cancel" to the account's row;
    // Enter chooses it, and the approved trusted client signs it in.
    await tabTo(page, row, "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("signed-in-did")).toHaveText(account.did);

    // Cancel leaves without choosing: the client is told access was denied.
    await beginAuthorization(page);
    await tabTo(page, page.getByRole("button", { name: "Cancel" }));
    await page.keyboard.press("Enter");
    await page.waitForURL(
      (url) => url.origin === new URL(config.clientUrl).origin,
    );
    await expect(
      page.getByRole("heading", { name: "Application request failed" }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toContainText(
      /access_denied|declined/i,
    );
  } finally {
    await context.close();
  }
});

test("with a shared email the code only continues the selected remembered account", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { email, first, second } = await createSharedEmailPair(browser, {
    prefix: "rs",
    runId,
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    // Remember the first account through the verified-email chooser.
    await beginAuthorization(page);
    const firstCode = await requestVisibleCode(page, email);
    await verifyVisibleCode(page, firstCode.code);
    await selectionRow(page, first.did).click();
    await finishConsent(page, first.did);

    // A browser that remembers an account opens on the chooser alone; "Another
    // account" is the way to the email form for the second account.
    await beginAuthorization(page, { prompt: "select_account" });
    await expect(
      page.getByRole("heading", { name: chooserHeading }),
    ).toBeVisible();
    await expect(rememberedChooser(page)).toBeVisible();
    await expect(chooserRow(page, first.did)).toHaveCount(1);
    await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
    await expect(
      page.locator('form[action="/auth/select"], form[action="/auth/consent"]'),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Another account" }).click();
    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(rememberedChooser(page)).toHaveCount(0);
    const secondCode = await requestVisibleCode(page, email);
    await verifyVisibleCode(page, secondCode.code);
    await selectionRow(page, second.did).click();
    await finishConsent(page, second.did);

    // Age the first account: its row needs a code and masks the shared
    // address, while the second stays one click away under the full one.
    ageRememberedAccount(first.did, databasePath);
    await listRememberedAccounts(page);
    await expect(rememberedChooser(page)).toBeVisible();
    await expect(chooserRow(page, first.did)).toHaveAccessibleName(
      `Sign in as @${first.handle}, ${codeNote}`,
    );
    await expect(
      chooserRow(page, first.did).locator(".account-row-email"),
    ).toHaveText("rs***@example.test");
    await expect(chooserRow(page, second.did)).toHaveAccessibleName(
      `Sign in as @${second.handle}`,
    );
    await expect(
      chooserRow(page, second.did).locator(".account-row-email"),
    ).toHaveText(email);
    await expect(consentForm(page, second.did)).toHaveCount(0);

    const since = Date.now();
    await chooserRow(page, first.did).click();
    const message = await waitForMailpitCode({ recipient: email, since });
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await verifyVisibleCode(page, message.code);

    // The shared email still goes through the chooser, which offers only the
    // selected account; the sibling is neither listed nor accepted.
    await expect(
      page.getByRole("heading", { name: "Choose an account" }),
    ).toBeVisible();
    await expect(selectionRows(page)).toHaveCount(1);
    await expect(selectionRow(page, second.did)).toHaveCount(0);
    const submitted = await selectionForm(page).evaluate((element) =>
      Object.fromEntries(new FormData(element).entries()),
    );
    const sibling = await page.request.post(`${config.issuer}/auth/select`, {
      maxRedirects: 0,
      headers: { origin: config.issuer },
      form: { ...submitted, did: second.did },
    });
    expect(sibling.status()).toBe(400);

    await selectionRow(page, first.did).click();
    await expect(consentForm(page, first.did)).toBeVisible();
    await expect(consentForm(page, second.did)).toHaveCount(0);
    // Back restarts at the remembered-account picker because the verified
    // email was narrowed to one account; choosing the newly refreshed first
    // account completes authorization for the already-approved client.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(rememberedChooser(page)).toBeVisible();
    await expect(chooserRow(page, first.did)).toBeVisible();
    await expect(chooserRow(page, second.did)).toBeVisible();
    await chooserRow(page, first.did).click();
    await expect(page.getByTestId("signed-in-did")).toHaveText(first.did);
  } finally {
    await context.close();
  }
});
