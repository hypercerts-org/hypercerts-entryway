import { test, expect } from "@playwright/test";
import {
  authorizeBrowserApp,
  browserUrl,
  createAccount,
  config,
  createPost,
  signInAccount,
} from "../support/helpers/browser-oauth.mjs";

test.describe.configure({ mode: "serial" });

test("independent browser SDK authorizes, writes to the PDS, restores, refreshes and revokes", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const first = await browser.newContext({ ignoreHTTPSErrors: false });
  const second = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await first.newPage();
    const identity = await createAccount(page);
    await authorizeBrowserApp(page, identity);
    await createPost(page, `Browser OAuth ${Date.now()}`, identity.did);

    await page.reload();
    await expect(page.locator("#verified-did")).toHaveText(identity.did);
    const refresh = page.waitForResponse(
      (response) =>
        response.url() === "https://entryway.atmosbox.test/oauth/token" &&
        response.request().postData()?.includes("grant_type=refresh_token") &&
        response.ok(),
      { timeout: 15_000 },
    );
    await page.getByRole("button", { name: "Refresh authorization" }).click();
    expect((await refresh).ok()).toBe(true);
    await expect(page.getByRole("status")).toHaveText(
      "Authorization refreshed",
    );

    const otherPage = await second.newPage();
    await signInAccount(otherPage, identity);
    await authorizeBrowserApp(otherPage, identity);
    await expect(otherPage.locator("#verified-did")).toHaveText(identity.did);

    const revoke = page.waitForResponse(
      (response) =>
        response.url() === "https://entryway.atmosbox.test/oauth/revoke" &&
        response.request().method() === "POST" &&
        response.ok(),
      { timeout: 15_000 },
    );
    await page
      .getByRole("button", { name: "Revoke this client session" })
      .click();
    expect((await revoke).ok()).toBe(true);
    await expect(page).toHaveURL(browserUrl + "/");
    await expect(page.getByLabel("Handle", { exact: true })).toBeVisible();
    await otherPage.reload();
    await expect(otherPage.locator("#verified-did")).toHaveText(identity.did);
  } finally {
    await first.close();
    await second.close();
  }
});

// The app asks for its post scope unless its "Requested scope" field names
// another. Its metadata also declares email and identity control, which lets
// these tests reach consent screens no default request shows. A public client
// never skips consent, and a handle naming this browser's fresh account opens
// that account's consent page directly.
const appScope = "atproto repo:app.bsky.feed.post?action=create";

async function requestScope(page, identity, scope) {
  await page
    .getByLabel("Authorize another handle or DID")
    .fill(identity.handle);
  await page.getByLabel("Account prompt").selectOption("consent");
  await page.getByLabel("Requested scope (optional)").fill(scope);
  await page
    .getByRole("button", { name: "Start another authorization" })
    .click();
  const consent = page.locator('form[action="/auth/consent"]');
  await expect(
    page.getByRole("heading", { name: "Authorize", exact: true }),
  ).toBeVisible();
  await expect(consent).toBeVisible();
  return consent;
}

// The scope the token endpoint grants for the authorization this click ends.
async function authorizeAndReadGrantedScope(page, authorize) {
  const exchange = page.waitForResponse(
    (response) =>
      response.url() === `${config.issuer}/oauth/token` &&
      response
        .request()
        .postData()
        ?.includes("grant_type=authorization_code") &&
      response.ok(),
  );
  await authorize();
  return (await (await exchange).json()).scope.split(" ").sort();
}

test("consent's email switch narrows the granted scope for a request without transition scopes", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    const identity = await createAccount(page, "email-switch");
    await authorizeBrowserApp(page, identity);
    const requested = `${appScope} account:email`;
    for (const share of [false, true]) {
      const consent = await requestScope(page, identity, requested);
      // The Email row offers the switch, on by default, since only granular
      // scopes were asked for.
      const emailRow = consent
        .locator(".permission-list .permission-row")
        .filter({
          has: page.locator(".permission-title", { hasText: /^Email$/ }),
        });
      const shareEmail = emailRow.getByRole("switch", { name: "Share email" });
      await expect(shareEmail).toBeChecked();
      if (!share) await shareEmail.click();
      const granted = await authorizeAndReadGrantedScope(page, () =>
        consent.getByRole("button", { name: "Authorize", exact: true }).click(),
      );
      expect(granted).toEqual((share ? requested : appScope).split(" ").sort());
      await expect(page.locator("#verified-did")).toHaveText(identity.did);
    }

    // The app's own default request names no email, so there is no row and
    // no switch to offer.
    const plain = await requestScope(page, identity, appScope);
    await expect(plain.getByRole("switch")).toHaveCount(0);
    await expect(plain.getByText("Email", { exact: true })).toHaveCount(0);
    await plain.getByRole("button", { name: "Deny access" }).click();
  } finally {
    await context.close();
  }
});

test("dangerous access needs its acknowledgment before Authorize, and its row explains why", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    const identity = await createAccount(page, "dangerous");
    await authorizeBrowserApp(page, identity);
    const consent = await requestScope(page, identity, "atproto identity:*");

    // Identity control is the reference's dangerous access: the row warns and
    // opens on demand, and the form carries the acknowledgment checkbox.
    const identityRow = consent
      .locator(".permission-list .permission-row")
      .filter({
        has: page.locator(".permission-title", { hasText: /^Identity$/ }),
      });
    await expect(
      identityRow.locator(".permission-warning[data-level='danger']"),
    ).toContainText("Could permanently break or steal your account");
    await identityRow
      .getByRole("button", { name: "Expand details: Identity" })
      .click();
    const detail = page.locator(".permission-list > .permission-detail");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText(
      "full control over your network identity",
    );
    await detail.getByRole("button", { name: "Close" }).click();
    const acknowledge = consent.getByRole("checkbox", {
      name: "I trust this app with sensitive access to my account",
      exact: true,
    });
    await expect(acknowledge).not.toBeChecked();
    // Deny and Back skip the browser's validation: refusing needs no box.
    await expect(
      consent.locator('button[name="decision"][value="deny"]'),
    ).toHaveAttribute("formnovalidate", "");

    // The browser's own validation holds the form; a request that skips it is
    // refused by the server, which shows the consent page again.
    await consent
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect(consent).toBeVisible();
    await expect(page).toHaveURL(/\/oauth\/authorize\?/);
    const submitted = await consent.evaluate((element) =>
      Object.fromEntries(new FormData(element).entries()),
    );
    const refused = await page.request.post(`${config.issuer}/auth/consent`, {
      maxRedirects: 0,
      headers: { origin: config.issuer },
      form: { ...submitted, decision: "approve" },
    });
    expect(refused.status()).toBe(400);
    expect(await refused.text()).toContain(
      "Confirm that you trust this app before you authorize it.",
    );

    await acknowledge.check();
    const granted = await authorizeAndReadGrantedScope(page, () =>
      consent.getByRole("button", { name: "Authorize", exact: true }).click(),
    );
    expect(granted).toEqual(["atproto", "identity:*"]);
    await expect(page.locator("#verified-did")).toHaveText(identity.did);

    // Refusing needs no acknowledgment: Deny with the box unchecked ends the
    // request and the app is told access was denied.
    const again = await requestScope(page, identity, "atproto identity:*");
    await expect(
      again.getByRole("checkbox", {
        name: "I trust this app with sensitive access to my account",
        exact: true,
      }),
    ).not.toBeChecked();
    await again.getByRole("button", { name: "Deny access" }).click();
    await page.waitForURL((url) => url.origin === new URL(browserUrl).origin);
    await expect(page.locator("#loading-error")).toContainText(
      /denied|declined|access_denied/i,
    );
  } finally {
    await context.close();
  }
});
