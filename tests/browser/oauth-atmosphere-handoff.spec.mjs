import { test, expect } from "@playwright/test";
import { beginAuthorization, config } from "./support/oauth-client.mjs";

// The public synthetic client declares `epds_handle_login_url`; the primary
// client does not, so its sign-in page offers no handle option.
const handle = "alice.bsky.social";

test.describe("Atmosphere handle sign-in hand-off", () => {
  let page;
  test.beforeEach(async ({ browser }) => {
    page = await (
      await browser.newContext({ ignoreHTTPSErrors: false })
    ).newPage();
  });
  test.afterEach(async () => page.context().close());

  test("the toggle switches between email and handle sign-in and back", async () => {
    await beginAuthorization(page, { client: "public" });
    const toggle = page.getByRole("button", {
      name: "Sign in with Atmosphere",
    });
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(toggle).toBeVisible();
    await expect(page.getByLabel("Atmosphere handle")).toBeHidden();

    await toggle.click();
    await expect(page.getByLabel("Atmosphere handle")).toBeVisible();
    await expect(page.getByLabel("Atmosphere handle")).toBeFocused();
    await expect(page.getByLabel("Email", { exact: true })).toBeHidden();

    await page.getByRole("button", { name: "Sign in with email" }).click();
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Email", { exact: true })).toBeFocused();
    await expect(page.getByLabel("Atmosphere handle")).toBeHidden();
  });

  test("submitting a handle lands on the client's hand-off page with handle, issuer and state", async () => {
    await beginAuthorization(page, { client: "public" });
    await page.getByRole("button", { name: "Sign in with Atmosphere" }).click();
    await page.getByLabel("Atmosphere handle").fill(` ${handle} `);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await page.waitForURL(`${config.clientUrl}/client/atmosphere-handoff?**`);
    const params = new URL(page.url()).searchParams;
    expect(params.get("handle")).toBe(handle);
    expect(params.get("iss")).toBe(config.issuer);
    expect(params.get("state")).toBeTruthy();
  });

  test("a client without epds_handle_login_url offers email sign-in only", async () => {
    await beginAuthorization(page, { client: "primary" });
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Sign in with Atmosphere" }),
    ).toHaveCount(0);
    await expect(page.locator("#atmosphere-login")).toHaveCount(0);
  });
});
