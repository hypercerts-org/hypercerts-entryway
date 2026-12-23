import { test, expect } from "@playwright/test";
import {
  NoMailpitMessageError,
  waitForMailpitCode,
} from "../support/helpers/mailpit.mjs";
import { authorizeBrowserApp } from "../support/helpers/browser-oauth.mjs";
import { signUpOnPage } from "./support/email-chooser-fixture.mjs";
import {
  beginAuthorization,
  config,
  consentForm,
  finishConsent,
  verifyVisibleCode,
} from "./support/oauth-client.mjs";

const runId = Date.now().toString(36);
const account = {
  email: `hint-${runId}@example.test`,
  handle: `hn-${runId}.entryway.atmosbox.test`,
  pdsId: "pds1",
};
const callbackPattern = (client) =>
  new RegExp(`/client/callback${client === "primary" ? "" : `/${client}`}\\?`);

test.describe.configure({ mode: "serial" });

let context;
let page;
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  context = await browser.newContext({ ignoreHTTPSErrors: false });
  page = await context.newPage();
  // This device remembers the account and has approved the primary client.
  await signUpOnPage(page, account);
});
test.afterAll(async () => context?.close());

/** Start an authorization and return the error the client's callback received. */
async function callbackError(options) {
  const callback = page.waitForRequest((request) =>
    callbackPattern(options.client ?? "primary").test(request.url()),
  );
  await beginAuthorization(page, options);
  return new URL((await callback).url()).searchParams.get("error");
}

test.describe("email login_hint on the authorize redirect", () => {
  // A new device has no remembered account, so only the hint decides the page.
  let fresh;
  test.beforeEach(async ({ browser }) => {
    fresh = await (
      await browser.newContext({ ignoreHTTPSErrors: false })
    ).newPage();
  });
  test.afterEach(async () => fresh.context().close());

  test("an email entered on the client lands on the code page with the code already sent", async () => {
    const since = Date.now();
    await fresh.goto(`${config.clientUrl}/client?client=primary`);
    await fresh
      .getByLabel("Email (optional, with an authorization server)")
      .fill(account.email);
    await fresh.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      fresh.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    // The page names the hinted address masked: nobody typed it in this browser.
    await expect(fresh.locator("#otp-help")).toHaveText(
      "We sent an 8-digit code to hi***@example.test",
    );
    expect(await fresh.content()).not.toContain(account.email);
    const message = await waitForMailpitCode({
      recipient: account.email,
      since,
    });
    await verifyVisibleCode(fresh, message.code);
    await expect(consentForm(fresh, account.did)).toBeVisible();
    await finishConsent(fresh, account.did);
  });

  test("an invalid or injection-style email falls back to the sign-in page and sends nothing", async () => {
    const since = Date.now();
    const victim = `victim-${runId}@example.test`;
    await beginAuthorization(fresh, { email: `${victim}"><script>1</script>` });
    await expect(
      fresh.getByRole("heading", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(fresh.getByLabel("Email", { exact: true })).toBeVisible();
    expect((await fresh.content()).toLowerCase()).not.toContain(
      `victim-${runId}`,
    );
    await expect(
      waitForMailpitCode({ recipient: victim, since, timeoutMs: 2_000 }),
    ).rejects.toThrow(NoMailpitMessageError);
  });

  test("a handle hint from the pushed request wins over an email on the redirect", async () => {
    const since = Date.now();
    const ignored = `ignored-${runId}@example.test`;
    await beginAuthorization(fresh, {
      identifier: account.handle,
      email: ignored,
    });
    // The handle hint sends its automatic code to the account's own email.
    await expect(
      fresh.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await waitForMailpitCode({ recipient: account.email, since });
    await expect(
      waitForMailpitCode({ recipient: ignored, since, timeoutMs: 2_000 }),
    ).rejects.toThrow(NoMailpitMessageError);
  });
});

test.describe("code page heartbeat", () => {
  let fresh;
  test.beforeEach(async ({ browser }) => {
    fresh = await (
      await browser.newContext({ ignoreHTTPSErrors: false })
    ).newPage();
  });
  test.afterEach(async () => fresh.context().close());

  test("an open code page pings the request, then offers a clean exit to the client once it expires", async () => {
    // Answers for successive pings: a blip, the real answer, then expiry.
    const answers = [
      (route) =>
        route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, reason: "transient" }),
        }),
      (route) => route.continue(),
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, reason: "par_expired" }),
        }),
    ];
    const pings = [];
    await fresh.route("**/auth/ping?*", (route) => {
      pings.push(new URL(route.request().url()).searchParams.get("flow"));
      return answers[pings.length - 1](route);
    });
    await fresh.clock.install();
    await beginAuthorization(fresh, { email: account.email });
    const resend = fresh.getByRole("button", {
      name: "Send a new code",
      exact: true,
    });
    const startOver = fresh.getByRole("button", { name: "Start over" });
    await expect(resend).toBeVisible();
    await expect(startOver).toBeHidden();
    // The route sees a ping before the page has handled its answer, and the
    // page skips a tick while a ping is still open. Advance the clock again
    // until the expected ping arrives; a tick during an open ping adds none.
    const nextPing = (count) =>
      expect
        .poll(async () => {
          if (pings.length < count) await fresh.clock.fastForward(60_000);
          return pings.length;
        })
        .toBe(count);

    // A transient failure and a live answer both keep the page as it is.
    for (const count of [1, 2]) {
      await nextPing(count);
      await expect(resend).toBeVisible();
      await expect(startOver).toBeHidden();
    }
    // The ping carries this page's own flow.
    expect(new Set(pings).size).toBe(1);
    expect(pings[0]).toBeTruthy();

    await nextPing(3);
    await expect(fresh.getByRole("alert")).toContainText(
      "Your sign-in session expired",
    );
    await expect(startOver).toBeVisible();
    await expect(resend).toBeHidden();
    await expect(
      fresh.getByRole("button", { name: "Use a different email" }),
    ).toBeHidden();

    const callback = fresh.waitForRequest((request) =>
      callbackPattern("primary").test(request.url()),
    );
    await startOver.click();
    const returned = new URL((await callback).url());
    expect(returned.searchParams.get("error")).toBe("access_denied");
    expect(returned.searchParams.get("iss")).toBe(config.issuer);
    expect(returned.searchParams.get("state")).toBeTruthy();
  });
});

test.describe("prompt=none", () => {
  test("a remembered approved account signs in silently from its handle", async () => {
    const entrywayPages = [];
    const record = (response) => {
      if (
        response.request().resourceType() === "document" &&
        response.url().startsWith(config.issuer)
      )
        entrywayPages.push(response.status());
    };
    page.on("response", record);
    await beginAuthorization(page, {
      identifier: account.handle,
      prompt: "none",
    });
    await expect(page.getByTestId("signed-in-did")).toHaveText(account.did);
    page.off("response", record);
    expect(entrywayPages.length).toBeGreaterThan(0);
    // Entryway only redirected: it never rendered a page of its own.
    expect(entrywayPages.every((status) => status >= 300 && status < 400)).toBe(
      true,
    );
  });

  test("a client the account never approved gets consent_required", async () => {
    const error = await callbackError({
      client: "untrusted",
      identifier: account.handle,
      prompt: "none",
    });
    expect(error).toBe("consent_required");
  });

  test("without a hint the client gets login_required", async () => {
    expect(await callbackError({ prompt: "none" })).toBe("login_required");
  });

  test("an untrusted public client is refused silent sign-in", async () => {
    await authorizeBrowserApp(page, account);
    // The SDK page offers no "none" choice, so add it to its prompt list.
    await page
      .locator("#reauthorize-prompt")
      .evaluate((select) => select.add(new Option("none", "none")));
    await page
      .getByLabel("Authorize another handle or DID")
      .fill(account.handle);
    await page.getByLabel("Account prompt").selectOption("none");
    const par = page.waitForResponse(
      (response) =>
        response.url() === `${config.issuer}/oauth/par` &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: "Start another authorization" })
      .click();
    // Entryway refuses the pushed request itself, so the browser never leaves
    // the client.
    expect((await par).status()).toBe(400);
    await expect(page.locator("#reauthorize-error")).toContainText(
      "Public clients are not allowed to use silent-sign-on",
    );
    await expect(page.locator("#verified-did")).toHaveText(account.did);
  });
});
