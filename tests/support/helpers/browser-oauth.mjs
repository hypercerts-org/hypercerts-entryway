import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { readSandboxConfig } from "../sandbox-hosts.mjs";
import { waitForMailpitCode } from "./mailpit.mjs";

export const config = await readSandboxConfig();
export const browserUrl = "https://browser.atmosbox.internal";

// Unlike fill(value), evaluate does not include the OTP in the report step
// title, and it dispatches no input event, so the code page does not submit
// by itself: the caller presses Verify.
export async function enterSignInCode(page, code) {
  await page.getByLabel("Sign-in code").evaluate((input, value) => {
    input.value = value;
  }, code);
}

export async function createAccount(page, label = "browser") {
  const suffix = randomUUID().slice(0, 12);
  const email = `${label}-${suffix}@example.test`;
  const handle = `web-${randomUUID().replaceAll("-", "").slice(0, 14)}.entryway.atmosbox.test`;
  await page.goto(new URL("/login", config.issuer).href);
  await page.getByLabel("Email", { exact: true }).fill(email);
  const since = Date.now();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Enter your code" }),
  ).toBeVisible();
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await enterSignInCode(page, code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Choose your handle" }),
  ).toBeVisible();
  await page.getByLabel("Handle", { exact: true }).fill(handle);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  const did = await page.getByTestId("account-did").textContent();
  expect(did).toMatch(/^did:plc:/);
  return { email, handle, did };
}

export async function signInAccount(page, identity) {
  await page.goto(new URL("/login", config.issuer).href);
  await page.getByLabel("Email", { exact: true }).fill(identity.email);
  const since = Date.now();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Enter your code" }),
  ).toBeVisible();
  const { code } = await waitForMailpitCode({
    recipient: identity.email,
    since,
  });
  await enterSignInCode(page, code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await expect(page.getByTestId("account-did")).toHaveText(identity.did);
}

export async function authorizeBrowserApp(page, identity) {
  await page.goto(browserUrl);
  await expect(
    page.getByRole("heading", { name: "Entryway browser client" }),
  ).toBeVisible();
  await page.getByLabel("Handle", { exact: true }).fill(identity.handle);
  await page.getByRole("button", { name: "Continue" }).click();
  try {
    // The handle hint names this browser's remembered session, which goes
    // straight to that account's consent page.
    await expect(
      page.getByRole("heading", { name: "Authorize", exact: true }),
    ).toBeVisible({ timeout: 10_000 });
  } catch {
    const origin = new URL(page.url()).origin;
    const location =
      origin === browserUrl
        ? "browser client"
        : origin === config.issuer
          ? "issuer"
          : "unexpected origin";
    const message = await page.locator("#login-form-error").allTextContents();
    const category = /fetch|network/i.test(message.join(""))
      ? "network error"
      : message.some(Boolean)
        ? "client login error"
        : "no client error";
    throw new Error(
      `Browser authorization did not reach consent: ${location}, ${category}`,
    );
  }
  const form = page.locator('form[action="/auth/consent"]').filter({
    has: page.locator(`input[name="did"][value="${identity.did}"]`),
  });
  await expect(form).toBeVisible();
  await form.getByRole("button", { name: "Authorize", exact: true }).click();
  try {
    await expect(page.locator("#verified-did")).toHaveText(identity.did);
  } catch {
    const loadingError = await page.locator("#loading-error").textContent();
    const category = loadingError?.includes("authorized account did not match")
      ? "expected-DID mismatch"
      : loadingError?.includes("PDS session DID")
        ? "PDS DID mismatch"
        : loadingError?.includes("OAuthCallbackError")
          ? "OAuth callback error"
          : loadingError?.includes("TypeError")
            ? "type error"
            : loadingError?.includes("ReferenceError")
              ? "reference error"
              : loadingError?.includes("Failed to fetch")
                ? "fetch error"
                : loadingError?.includes("getSession")
                  ? "PDS session error"
                  : loadingError
                    ? `other visible error (${loadingError.length} chars)`
                    : "no visible error";
    throw new Error(
      `Browser callback did not verify the requested DID: ${category}`,
    );
  }
  await expect(page.locator("#issuer")).toHaveText(config.issuer);
}

// A handle login_hint for an account this browser does not remember opens the
// code step directly. `since` is taken before the authorization starts, because
// the code is sent as soon as the authorization page is requested.
export async function completeAuthorizationWithHintedCode(
  page,
  identity,
  since,
) {
  await expect(
    page.getByRole("heading", { name: "Enter your code" }),
  ).toBeVisible();
  await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);
  const html = await page.content();
  expect(html).not.toContain(identity.email);
  expect(html).not.toContain(identity.email.split("@")[0]);
  const { code } = await waitForMailpitCode({
    recipient: identity.email,
    since,
  });
  await enterSignInCode(page, code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  const form = page.locator('form[action="/auth/consent"]').filter({
    has: page.locator(`input[name="did"][value="${identity.did}"]`),
  });
  await expect(form).toBeVisible();
  await form.getByRole("button", { name: "Authorize", exact: true }).click();
  await expect(page.locator("#verified-did")).toHaveText(identity.did);
}

export async function createPost(page, text, expectedDid) {
  await page.getByLabel("Post").fill(text);
  const request = page.waitForResponse(
    (response) =>
      response
        .url()
        .startsWith(
          `${config.pds[0].url}/xrpc/com.atproto.repo.createRecord`,
        ) &&
      response.request().method() === "POST" &&
      response.ok(),
    { timeout: 15_000 },
  );
  await page.getByRole("button", { name: "Create post" }).click();
  expect((await request).ok()).toBe(true);
  const link = page.getByRole("link", { name: "View the record on this PDS" });
  await expect(link).toBeVisible();
  const url = new URL(await link.getAttribute("href"));
  expect(url.origin).toBe(config.pds[0].url);
  expect(url.searchParams.get("repo")).toBe(expectedDid);
  const response = await page.request.get(url.href);
  expect(response.ok()).toBe(true);
  const record = await response.json();
  expect(record.uri.startsWith(`at://${expectedDid}/app.bsky.feed.post/`)).toBe(
    true,
  );
  expect(record.value.text).toBe(text);
  return url;
}
