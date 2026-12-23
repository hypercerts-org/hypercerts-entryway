import { test, expect } from "@playwright/test";
import { captureGallery } from "./support/visual-gallery.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { placementClaimVerifier } from "../../dist/src/database/drizzle/pds-placement.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import {
  openSandboxDatabase,
  sandboxRegistry,
} from "../support/sandbox-registry.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  countMailpitMessages,
  NoMailpitMessageError,
  waitForMailpitCode,
} from "../support/helpers/mailpit.mjs";

test.use({ trace: "off", screenshot: "off", video: "off" });

const config = await readSandboxConfig();
const databasePath =
  process.env.TEST_ACCOUNT_DATABASE_PATH ??
  "/entryway-data/account-authority.sqlite";
const fixtureDb = new DatabaseSync(databasePath);
fixtureDb.exec("PRAGMA busy_timeout = 5000");
const runId = Date.now().toString(36);

function updateFlow(flowId, update) {
  const row = fixtureDb
    .prepare(
      "SELECT value FROM key_value_state WHERE namespace='auth-flows' AND key=?",
    )
    .get(flowId);
  if (!row) throw new Error("The browser flow was not saved");
  const flow = JSON.parse(row.value);
  update(flow);
  fixtureDb
    .prepare(
      "UPDATE key_value_state SET value=? WHERE namespace='auth-flows' AND key=?",
    )
    .run(JSON.stringify(flow), flowId);
}

function ageFlow(flowId) {
  updateFlow(flowId, (flow) => {
    flow.createdAt = {
      $date: new Date(Date.now() - 16 * 60_000).toISOString(),
    };
    flow.lastOtpSentAt = Date.now() - 6_000;
  });
}

function savedFlow(flowId) {
  const row = fixtureDb
    .prepare(
      "SELECT value FROM key_value_state WHERE namespace='auth-flows' AND key=?",
    )
    .get(flowId);
  if (!row) throw new Error("The browser flow was not saved");
  return JSON.parse(row.value);
}

// The last code was just sent, so the next request is inside the cooldown.
function touchCooldown(flowId) {
  updateFlow(flowId, (flow) => {
    flow.lastOtpSentAt = Date.now();
  });
}

function ageCooldown(flowId) {
  updateFlow(flowId, (flow) => {
    flow.lastOtpSentAt = Date.now() - 6_000;
  });
}

async function openOauthLogin(page, client = "primary") {
  const login = new URL("/client/login", config.clientUrl);
  login.searchParams.set("identifier", config.issuer);
  login.searchParams.set("client", client);
  const response = await page.goto(login.href);
  await expect(
    page.getByRole("heading", { name: "Sign in", exact: true }),
  ).toBeVisible();
  return response;
}

async function assertBrandAndCsp(page, response, brand) {
  const { background, color, focus, id, name } = brand;
  const policy = response.headers()["content-security-policy"];
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("form-action 'self'");
  // The sign-in shell names the brand in its data and title, not on screen:
  // end users see "Certified" or the trusted client's own name.
  await expect(page.locator("html")).toHaveAttribute("data-brand", id);
  await expect(page).toHaveTitle(new RegExp(`· ${name}$`));
  // The card is the sign-in shell's own: a 20px radius and a pill button.
  await expect(page.locator("main.container")).toHaveCSS(
    "border-radius",
    "20px",
  );
  const button = page.getByRole("button", { name: "Continue", exact: true });
  await expect(button).toHaveCSS("border-radius", "9999px");
  await expect(button).toHaveCSS("background-color", background);
  await expect(button).toHaveCSS("color", color);
  for (
    let tab = 0;
    tab < 20 &&
    !(await button.evaluate((element) => element === document.activeElement));
    tab++
  )
    await page.keyboard.press("Tab");
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "solid");
  await expect(button).toHaveCSS("outline-color", focus);
}

test.describe.configure({ mode: "serial" });

test("issuer landing page offers only user destinations", async ({ page }) => {
  const landingUrl = new URL("/", config.issuer).href;
  const loginUrl = new URL("/login", config.issuer).href;
  const accountUrl = new URL("/account", config.issuer).href;
  const response = await page.goto(landingUrl);
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(landingUrl);
  const policy = response?.headers()["content-security-policy"];
  expect(policy?.split(";").map((directive) => directive.trim())).toEqual(
    expect.arrayContaining([
      "default-src 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ]),
  );

  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  await expect(signIn).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Account settings", exact: true }),
  ).toBeVisible();
  const destinations = await page
    .locator("a[href]")
    .evaluateAll((links) => links.map((link) => link.href));
  // Beside the two user destinations the page carries only the footer's
  // outbound "Powered by Certified" link, which opens safely in a new tab.
  expect(destinations.sort()).toEqual([
    "https://certified.app/",
    accountUrl,
    loginUrl,
  ]);
  const poweredBy = page.getByRole("link", { name: "Powered by Certified" });
  await expect(poweredBy).toHaveAttribute("target", "_blank");
  await expect(poweredBy).toHaveAttribute("rel", /noopener/);
  await expect(page.locator("body")).not.toContainText(
    /test account|test application|test mailbox/i,
  );

  await signIn.click();
  await expect(page).toHaveURL(loginUrl);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
});

test("trusted client branding falls back to the neutral Certified look for standalone sign-in", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const accent = () =>
    page
      .locator(":root")
      .evaluate((element) =>
        getComputedStyle(element).getPropertyValue("--accent").trim(),
      );
  const continueTo = (name) =>
    expect(page.locator(".sign-in-subtitle")).toHaveText(`Continue to ${name}`);
  try {
    let response = await openOauthLogin(page, "primary");
    await assertBrandAndCsp(page, response, {
      id: "hypercerts",
      name: "Hypercerts",
      background: "rgb(55, 87, 200)",
      color: "rgb(255, 255, 255)",
      focus: "rgb(40, 68, 172)",
    });
    await captureGallery(page, {
      name: "branding-primary",
      description: "Primary trusted client authorization branding",
      heading: "Sign in",
    });
    // A trusted client is named by what it declared.
    await continueTo("Hypercerts test client");
    expect(await accent()).toBe("#3757c8");

    response = await openOauthLogin(page, "secondary");
    await assertBrandAndCsp(page, response, {
      id: "hypercerts-secondary",
      name: "Hypercerts test client",
      background: "rgb(8, 126, 126)",
      color: "rgb(255, 255, 255)",
      focus: "rgb(0, 103, 103)",
    });
    await captureGallery(page, {
      name: "branding-secondary",
      description: "Secondary trusted client authorization branding",
      heading: "Sign in",
    });
    await continueTo("Hypercerts second test client");
    expect(await accent()).toBe("#087e7e");

    response = await openOauthLogin(page, "untrusted");
    await assertBrandAndCsp(page, response, {
      id: "entryway",
      name: "Certified",
      background: "rgb(26, 19, 15)",
      color: "rgb(248, 248, 248)",
      focus: "rgb(26, 19, 15)",
    });
    await captureGallery(page, {
      name: "branding-untrusted",
      description: "Untrusted client neutral authorization branding",
      heading: "Sign in",
    });
    // An untrusted client's own name is never shown: the address of its
    // client ID names it instead.
    await continueTo(new URL(config.clientUrl).host);
    await expect(page.locator("body")).not.toContainText(
      "Hypercerts untrusted test client",
    );
    response = await page.goto(new URL("/login", config.issuer).href);
    await assertBrandAndCsp(page, response, {
      id: "entryway",
      name: "Certified",
      background: "rgb(26, 19, 15)",
      color: "rgb(248, 248, 248)",
      focus: "rgb(26, 19, 15)",
    });
    await captureGallery(page, {
      name: "branding-neutral",
      description: "Standalone neutral sign in branding",
      heading: "Sign in",
    });
    // A standalone sign-in has no application to continue to, and end users
    // never see the operator's name.
    await expect(page.locator(".sign-in-subtitle")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("Entryway");
    await expect(
      page.getByRole("link", { name: "Powered by Certified" }),
    ).toBeVisible();
    expect(await accent()).toBe("#1a130f");
  } finally {
    await context.close();
  }
});

test("resend invalidates the previous code, and a different email starts a fresh sign-in", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const originalEmail = `experience-old-${runId}@example.test`;
  const replacementEmail = `experience-new-${runId}@example.test`;
  const flowOf = async () =>
    page
      .locator('form[action="/auth/verify"], form[action="/auth/email"]')
      .first()
      .locator('input[name="flow"]')
      .inputValue();
  const verifyAlert = page.locator(
    'form[action="/auth/verify"] [role="alert"]',
  );
  try {
    await page.goto(new URL("/login", config.issuer).href);
    await page.getByLabel("Email", { exact: true }).fill(originalEmail);
    const firstRequestedAt = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    // The code page names the address masked: two leading characters stay.
    await expect(page.locator("#otp-help")).toHaveText(
      "We sent an 8-digit code to ex***@example.test",
    );
    expect(await page.content()).not.toContain(originalEmail);
    const flowId = await flowOf();
    const firstMessage = await waitForMailpitCode({
      recipient: originalEmail,
      since: firstRequestedAt,
    });
    const firstCapture = firstMessage.code;

    // A resend inside the cooldown is refused on the same code page, with the
    // time left, and sends nothing.
    touchCooldown(flowId);
    const refusedSince = Date.now();
    await page
      .getByRole("button", { name: "Send a new code", exact: true })
      .click();
    // The code form stays as it was, and the code that was sent stays usable.
    await expect(
      page.getByRole("heading", { name: "Enter your code", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Sign-in code")).toBeVisible();
    await expect(verifyAlert).toContainText(
      /^Wait \d+ seconds? before requesting another code\.$/,
    );
    expect(
      await countMailpitMessages({
        recipient: originalEmail,
        since: refusedSince,
      }),
    ).toBe(0);

    ageCooldown(flowId);
    const secondRequestedAt = Date.now();
    await page
      .getByRole("button", { name: "Send a new code", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await expect(
      page.getByText("Sent! Make sure to use the new code"),
    ).toBeVisible();
    const secondMessage = await waitForMailpitCode({
      recipient: originalEmail,
      since: secondRequestedAt,
      excludeIds: [firstMessage.messageId],
    });
    const secondCapture = secondMessage.code;
    expect(secondCapture !== firstCapture).toBe(true);
    expect(
      await countMailpitMessages({
        recipient: originalEmail,
        since: firstRequestedAt,
      }),
    ).toBe(2);

    // The first code no longer works: the new one replaced it.
    await page.getByLabel("Sign-in code").fill(firstCapture);
    await expect(verifyAlert).toHaveText(
      "Invalid or expired code. Please try again.",
    );

    // "Use a different email" discards a standalone sign-in and returns to a
    // fresh email form with no address and no old flow.
    await page.getByRole("button", { name: "Use a different email" }).click();
    await expect(
      page.getByRole("heading", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Email", { exact: true })).toHaveValue("");
    expect(await page.content()).not.toContain(originalEmail);
    const replacementFlowId = await flowOf();
    expect(replacementFlowId).not.toBe(flowId);
    expect(savedFlow(replacementFlowId).email).toBeUndefined();
    expect(
      fixtureDb
        .prepare(
          "SELECT 1 FROM key_value_state WHERE namespace='auth-flows' AND key=?",
        )
        .get(flowId),
    ).toBeUndefined();

    const replacementRequestedAt = Date.now();
    await page.getByLabel("Email", { exact: true }).fill(replacementEmail);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await expect(page.locator("#otp-help")).toHaveText(
      "We sent an 8-digit code to ex***@example.test",
    );
    const replacementMessage = await waitForMailpitCode({
      recipient: replacementEmail,
      since: replacementRequestedAt,
    });
    const replacementCapture = replacementMessage.code;
    expect(
      await countMailpitMessages({
        recipient: replacementEmail,
        since: firstRequestedAt,
      }),
    ).toBe(1);
    expect(
      await countMailpitMessages({
        recipient: originalEmail,
        since: firstRequestedAt,
      }),
    ).toBe(2);
    const bound = savedFlow(await flowOf());
    expect(bound.email).toBe(replacementEmail);
    expect(bound.otpRequestCount).toBe(1);

    // The original address's code is not accepted for the new one.
    await page.getByLabel("Sign-in code").fill(secondCapture);
    await expect(verifyAlert).toHaveText(
      "Invalid or expired code. Please try again.",
    );
    await page.getByLabel("Sign-in code").fill(replacementCapture);
    await expect(
      page.getByRole("heading", { name: "Choose your handle" }),
    ).toBeVisible();

    const handle = `exp-${runId}`;
    await page.getByLabel("Handle", { exact: true }).fill(handle);
    // The hosted domain follows the field, so only the name is typed.
    await expect(page.locator("#handle-suffix")).toHaveText(
      ".entryway.atmosbox.test",
    );
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
    await expect(page.getByTestId("primary-email")).toContainText(
      replacementEmail,
    );
    await expect(page.getByTestId("account-handle")).toHaveText(
      `${handle}.entryway.atmosbox.test`,
    );

    mkdirSync("artifacts", { recursive: true });
    await page.screenshot({
      path: "artifacts/experience-account-desktop.png",
      fullPage: true,
    });
    const homeLink = page
      .getByRole("navigation", { name: "Account navigation" })
      .getByRole("link", { name: "Home", exact: true });
    // Reach the navigation from page load with the keyboard alone, then check
    // the focus indicator on the link Tab reached.
    await page.reload();
    for (
      let tab = 0;
      tab < 20 &&
      !(await homeLink.evaluate(
        (element) => element === document.activeElement,
      ));
      tab++
    )
      await page.keyboard.press("Tab");
    await expect(homeLink).toBeFocused();
    await expect(homeLink).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Tab");
    const accountLink = page
      .getByRole("navigation", { name: "Account navigation" })
      .getByRole("link", { name: "Account", exact: true });
    await expect(accountLink).toBeFocused();
    await expect(accountLink).toHaveCSS("outline-style", "solid");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(new URL("/account", config.issuer).href);
    await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
    await page.screenshot({
      path: "artifacts/experience-account-narrow.png",
      fullPage: true,
    });
    const widths = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      page: document.documentElement.scrollWidth,
    }));
    expect(widths.page).toBeLessThanOrEqual(widths.viewport + 1);
    await expect(
      page.getByText(
        // The registry stores the host URL in canonical form.
        `Your account data is hosted at ${new URL(config.pds[0].url).href}.`,
      ),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("an authorization flow keeps its code counters when the person switches to a different email", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const originalEmail = `experience-switch-old-${runId}@example.test`;
  const replacementEmail = `experience-switch-new-${runId}@example.test`;
  const flowOf = async () =>
    page
      .locator('form[action="/auth/verify"], form[action="/auth/email"]')
      .first()
      .locator('input[name="flow"]')
      .inputValue();
  try {
    await openOauthLogin(page);
    await page.getByLabel("Email", { exact: true }).fill(originalEmail);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const flowId = await flowOf();

    // The flow is replaced without the old address, but its code counters
    // travel with it, so neither the cooldown nor the per-flow limit resets.
    const before = savedFlow(flowId);
    expect(before.otpRequestCount).toBe(1);
    await page.getByRole("button", { name: "Use a different email" }).click();
    await expect(
      page.getByRole("heading", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Email", { exact: true })).toHaveValue("");
    expect(await page.content()).not.toContain(originalEmail);
    const replacementFlowId = await flowOf();
    expect(replacementFlowId).not.toBe(flowId);
    const replaced = savedFlow(replacementFlowId);
    expect(replaced.email).toBeUndefined();
    expect(replaced.otpRequestCount).toBe(before.otpRequestCount);
    expect(replaced.lastOtpSentAt).toBe(before.lastOtpSentAt);
    expect(
      fixtureDb
        .prepare(
          "SELECT 1 FROM key_value_state WHERE namespace='auth-flows' AND key=?",
        )
        .get(flowId),
    ).toBeUndefined();

    // A different address typed inside the cooldown gets the email form back,
    // prefilled, with the wait explained; nothing is sent.
    touchCooldown(replacementFlowId);
    const throttledSince = Date.now();
    await page.getByLabel("Email", { exact: true }).fill(replacementEmail);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Sign in", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Email", { exact: true })).toHaveValue(
      replacementEmail,
    );
    await expect(page.getByRole("alert")).toContainText(
      /^Wait \d+ seconds? before requesting another code\.$/,
    );
    expect(
      await countMailpitMessages({
        recipient: replacementEmail,
        since: throttledSince,
      }),
    ).toBe(0);

    ageCooldown(await flowOf());
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const bound = savedFlow(await flowOf());
    expect(bound.email).toBe(replacementEmail);
    expect(bound.otpRequestCount).toBe(before.otpRequestCount + 1);
  } finally {
    await context.close();
  }
});

test("an expired sign-in code is rejected and resend issues one usable replacement", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `experience-expired-code-${runId}@example.test`;
  try {
    await page.goto(new URL("/login", config.issuer).href);
    await page.getByLabel("Email", { exact: true }).fill(email);
    const since = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const first = await waitForMailpitCode({ recipient: email, since });
    const flowId = await page
      .locator('form[action="/auth/verify"] input[name="flow"]')
      .inputValue();
    const expired = fixtureDb
      .prepare('UPDATE verification SET "expiresAt"=? WHERE identifier=?')
      .run(Date.now() - 1_000, `sign-in-otp-${email}`);
    expect(expired.changes).toBe(1);
    await page.getByLabel("Sign-in code").fill(first.code);
    await expect(
      page.locator('form[action="/auth/verify"] [role="alert"]'),
    ).toContainText("Invalid or expired code");
    await captureGallery(page, {
      name: "standalone-expired-code",
      description: "Separate fixture expired code retry",
      heading: "Enter your code",
    });
    expect(await countMailpitMessages({ recipient: email, since })).toBe(1);

    ageCooldown(flowId);
    await page
      .getByRole("button", { name: "Send a new code", exact: true })
      .click();
    const second = await waitForMailpitCode({
      recipient: email,
      since,
      excludeIds: [first.messageId],
    });
    expect(await countMailpitMessages({ recipient: email, since })).toBe(2);
    await page.getByLabel("Sign-in code").fill(second.code);
    await expect(
      page.getByRole("heading", { name: "Choose your handle", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("expired OAuth flow restarts from the stored PAR and preserves trusted request state", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `experience-expired-${runId}@example.test`;
  try {
    await openOauthLogin(page, "primary");
    await page.getByLabel("Email", { exact: true }).fill(email);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const initialMessage = await waitForMailpitCode({
      recipient: email,
      since: requestedAt,
    });
    const flowId = await page
      .locator('form[action="/auth/verify"] input[name="flow"]')
      .inputValue();
    const before = JSON.parse(
      fixtureDb
        .prepare(
          "SELECT value FROM key_value_state WHERE namespace='auth-flows' AND key=?",
        )
        .get(flowId).value,
    );
    ageFlow(flowId);
    await page
      .getByRole("button", { name: "Send a new code", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Sign-in expired" }),
    ).toBeVisible();
    await captureGallery(page, {
      name: "oauth-expired-flow",
      description: "Separate fixture expired OAuth flow with restart",
      heading: "Sign-in expired",
    });
    await expect(
      waitForMailpitCode({
        recipient: email,
        since: requestedAt,
        excludeIds: [initialMessage.messageId],
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(NoMailpitMessageError);
    await expect(
      page.getByText(
        "Restart it to continue the same verified application request.",
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: "Restart sign-in" }).click();
    await expect(
      page.getByRole("heading", { name: "Sign in", exact: true }),
    ).toBeVisible();
    // The restart keeps the trusted client's look and its name.
    await expect(page.locator("html")).toHaveAttribute(
      "data-brand",
      "hypercerts",
    );
    await expect(page.locator(".sign-in-subtitle")).toHaveText(
      "Continue to Hypercerts test client",
    );
    await captureGallery(page, {
      name: "oauth-restarted-flow",
      description: "Separate fixture resumed original OAuth request",
      heading: "Sign in",
    });
    const restartedId = await page
      .locator('form[action="/auth/email"] input[name="flow"]')
      .inputValue();
    expect(restartedId).not.toBe(flowId);
    const restarted = JSON.parse(
      fixtureDb
        .prepare(
          "SELECT value FROM key_value_state WHERE namespace='auth-flows' AND key=?",
        )
        .get(restartedId).value,
    );
    expect(restarted.clientId).toBe(before.clientId);
    expect(restarted.requestUri).toBe(before.requestUri);
    expect(restarted.parameters.state).toBe(before.parameters.state);
    expect(restarted.parameters.redirect_uri).toBe(
      before.parameters.redirect_uri,
    );
    expect(restarted.parameters.scope).toBe(before.parameters.scope);
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const replacement = await waitForMailpitCode({
      recipient: email,
      since: requestedAt,
      excludeIds: [initialMessage.messageId],
    });
    expect(
      await countMailpitMessages({ recipient: email, since: requestedAt }),
    ).toBe(2);
    await page.getByLabel("Sign-in code").fill(replacement.code);
    await expect(
      page.getByRole("heading", { name: "Choose your handle", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("reserved external migration email remains usable by its verified owner", async ({
  browser,
}) => {
  const email = `experience-reserved-${runId}@example.test`;
  const workflowId = randomUUID();
  const didSuffix = runId
    .toLowerCase()
    .replace(/[0-9]/g, "a")
    .padEnd(24, "a")
    .slice(0, 24);
  const did = `did:plc:${didSuffix}`;
  const handle = `reserved-${runId}.entryway.atmosbox.test`;
  const db = await openSandboxDatabase({
    backend: "sqlite",
    path: databasePath,
  });
  const { placement } = await sandboxRegistry(db, config);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
  });
  // The reservation is admitted the way external migration admits it: inside
  // its own operation, against a placement reservation on the target host.
  // The fixture hosts are not a host source.
  const accountStorage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  let reservationCreated = false;
  try {
    const ownerContext = await browser.newContext({ ignoreHTTPSErrors: false });
    const ownerPage = await ownerContext.newPage();
    await ownerPage.goto(new URL("/login", config.issuer).href);
    await ownerPage.getByLabel("Email", { exact: true }).fill(email);
    const initialRequestedAt = Date.now();
    await ownerPage
      .getByRole("button", { name: "Continue", exact: true })
      .click();
    await expect(
      ownerPage.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const initialMessage = await waitForMailpitCode({
      recipient: email,
      since: initialRequestedAt,
    });
    const initialCode = initialMessage.code;
    await ownerPage.getByLabel("Sign-in code").fill(initialCode);
    await expect(
      ownerPage.getByRole("heading", {
        name: "Choose your handle",
        exact: true,
      }),
    ).toBeVisible();

    const user = fixtureDb
      .prepare("SELECT id,email FROM user WHERE email=? AND emailVerified=1")
      .get(email);
    expect(user?.id).toBeTruthy();
    const session = fixtureDb
      .prepare(
        "SELECT id,createdAt,expiresAt FROM session WHERE userId=? ORDER BY createdAt DESC LIMIT 1",
      )
      .get(user.id);
    expect(session?.id).toBeTruthy();
    expect(
      fixtureDb
        .prepare(
          `SELECT 1 AS verified FROM user u JOIN session s ON s.userId=u.id
      WHERE u.id=? AND s.id=? AND u.emailVerified=1`,
        )
        .get(user.id, session.id)?.verified,
    ).toBe(1);
    const sessionAge = Date.now() - new Date(session.createdAt).getTime();
    expect(sessionAge).toBeGreaterThanOrEqual(0);
    expect(sessionAge).toBeLessThan(600_000);
    expect(new Date(session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(
      await accountStorage.getVerifiedOwner({
        userId: user.id,
        sessionId: session.id,
      }),
    ).toMatchObject({ userId: user.id });
    const reservation = {
      workflowId,
      did,
      handle,
      userId: user.id,
      sessionId: session.id,
      targetPdsId: "pds1",
      targetPdsUrl: config.pds.find((pds) => pds.id === "pds1").url,
    };
    if (placement) {
      const request = { workflowId, targetPdsUrl: reservation.targetPdsUrl };
      await ownership.run(
        did,
        { kind: "external-migration", request, completeOnReturn: true },
        () =>
          db.transact(async () => {
            const placed = await placement.reserve(
              ownership.currentClaim,
              "external-migration",
              createHash("sha256")
                .update(JSON.stringify(request))
                .digest("hex"),
              ["external-target-key"],
              "pds1",
            );
            await accountStorage.reserveExternalMigration({
              ...reservation,
              targetPdsUrl: placed.public_target,
              targetPdsRevision: placed.revision,
            });
          }),
      );
    } else await accountStorage.reserveExternalMigration(reservation);
    reservationCreated = true;
    await ownerContext.close();

    const returningContext = await browser.newContext({
      ignoreHTTPSErrors: false,
    });
    const returningPage = await returningContext.newPage();
    await returningPage.goto(new URL("/login", config.issuer).href);
    await returningPage.getByLabel("Email", { exact: true }).fill(email);
    const returningRequestedAt = Date.now();
    await returningPage
      .getByRole("button", { name: "Continue", exact: true })
      .click();
    const returningCode = (
      await waitForMailpitCode({
        recipient: email,
        since: returningRequestedAt,
        excludeIds: [initialMessage.messageId],
      })
    ).code;
    await returningPage.getByLabel("Sign-in code").fill(returningCode);
    await expect(
      returningPage.getByRole("heading", {
        name: "Choose your handle",
        exact: true,
      }),
    ).toBeVisible();
    await expect(returningPage.getByRole("alert")).toHaveCount(0);
    expect(
      fixtureDb
        .prepare("SELECT state FROM migration_reservations WHERE workflow_id=?")
        .get(workflowId)?.state,
    ).toBe("reserved");
    await returningContext.close();
  } finally {
    if (reservationCreated)
      fixtureDb
        .prepare(
          "DELETE FROM migration_reservations WHERE workflow_id=? AND state='reserved'",
        )
        .run(workflowId);
    await db.close();
  }
});

async function openStandaloneLogin(page) {
  await page.goto(new URL("/login", config.issuer).href);
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
}

const typoOpeners = {
  standalone: openStandaloneLogin,
  oauth: (page) => openOauthLogin(page, "primary"),
};

for (const [journey, open] of Object.entries(typoOpeners)) {
  test(`${journey} sign-in applies an accepted email typo suggestion before any code is sent`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: false });
    const page = await context.newPage();
    const local = `typo-accept-${journey}-${runId}`;
    try {
      await open(page);
      const email = page.getByLabel("Email", { exact: true });
      const send = page.getByRole("button", { name: "Continue", exact: true });
      const banner = page.locator(".email-typo");
      await email.fill(`${local}@gmial.com`);
      await expect(banner).toContainText(`${local}@gmail.com`);
      // The button stays enabled; submitting is held until the person chooses.
      await send.click();
      await expect(banner).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Yes, fix it" }),
      ).toBeFocused();
      await expect(email).toHaveValue(`${local}@gmial.com`);

      const requestedAt = Date.now();
      await page.getByRole("button", { name: "Yes, fix it" }).click();
      await expect(email).toHaveValue(`${local}@gmail.com`);
      await expect(banner).toBeHidden();
      await send.click();
      await expect(
        page.getByRole("heading", { name: "Enter your code" }),
      ).toBeVisible();
      await waitForMailpitCode({
        recipient: `${local}@gmail.com`,
        since: requestedAt,
      });
      expect(
        await countMailpitMessages({
          recipient: `${local}@gmial.com`,
          since: requestedAt,
        }),
      ).toBe(0);
    } finally {
      await context.close();
    }
  });

  test(`${journey} sign-in keeps the typed address when the email typo suggestion is dismissed`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: false });
    const page = await context.newPage();
    const typed = `typo-dismiss-${journey}-${runId}@gnail.com`;
    try {
      await open(page);
      const email = page.getByLabel("Email", { exact: true });
      const send = page.getByRole("button", { name: "Continue", exact: true });
      await email.fill(typed);
      await send.click();
      await expect(page.locator(".email-typo")).toBeVisible();

      const requestedAt = Date.now();
      await page.getByRole("button", { name: "No, keep what I typed" }).click();
      await expect(email).toHaveValue(typed);
      await send.click();
      await expect(
        page.getByRole("heading", { name: "Enter your code" }),
      ).toBeVisible();
      await waitForMailpitCode({ recipient: typed, since: requestedAt });
    } finally {
      await context.close();
    }
  });
}

test("a domain that is not a close match for a common provider is never flagged", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  try {
    await openStandaloneLogin(page);
    await page
      .getByLabel("Email", { exact: true })
      .fill("someone@example.test");
    await expect(page.locator(".email-typo")).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Continue", exact: true }),
    ).toBeEnabled();
  } finally {
    await context.close();
  }
});

// These tests change live Admin settings (the sign-in code policy, the terms
// links) for the whole stack, so they need a single Playwright worker (the
// default, `workers: 1` in tests/playwright.config.mjs); parallel specs would
// see the changed settings. The returned function puts back exactly the rows
// that were stored before.
function setRuntimeSettings(settings) {
  const keys = Object.keys(settings);
  const prior = fixtureDb
    .prepare(
      `SELECT key, value_json, updated_by_did, updated_at FROM runtime_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
    )
    .all(...keys);
  const write = fixtureDb.prepare(
    `INSERT INTO runtime_settings (key, value_json, updated_by_did, updated_at)
     VALUES (?, ?, NULL, ?)
     ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
  );
  for (const [key, value] of Object.entries(settings))
    write.run(key, JSON.stringify(value), Date.now());
  return () => {
    fixtureDb
      .prepare(
        `DELETE FROM runtime_settings WHERE key IN (${keys.map(() => "?").join(",")})`,
      )
      .run(...keys);
    const restore = fixtureDb.prepare(
      "INSERT INTO runtime_settings (key, value_json, updated_by_did, updated_at) VALUES (?, ?, ?, ?)",
    );
    for (const row of prior)
      restore.run(row.key, row.value_json, row.updated_by_did, row.updated_at);
  };
}

// Pastes `text` into the field as the browser would and returns the value the
// page's script left in it.
async function pasteInto(locator, text) {
  return locator.evaluate((element, pasted) => {
    const data = new DataTransfer();
    data.setData("text/plain", pasted);
    element.focus();
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
    return element.value;
  }, text);
}

const verifyPosted = (page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/auth/verify",
  );

test("the default sign-in code input drops disallowed characters and spreads a pasted code", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `otp-filter-${runId}@example.test`;
  try {
    await page.goto(new URL("/login", config.issuer).href);
    await page.getByLabel("Email", { exact: true }).fill(email);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const { code } = await waitForMailpitCode({
      recipient: email,
      since: requestedAt,
    });

    const otp = page.getByLabel("Sign-in code");
    await expect(otp).toHaveAttribute("maxlength", "8");
    await expect(otp).toHaveAttribute("inputmode", "numeric");
    await otp.pressSequentially("a1-!");
    await expect(otp).toHaveValue("1");

    await otp.fill("");
    // A pasted complete code, with a space in it, spreads over the boxes and
    // submits the page by itself: nobody presses Verify.
    const verified = verifyPosted(page);
    expect(
      await pasteInto(otp, ` ${code.slice(0, 4)} ${code.slice(4)}\n`),
    ).toBe(code);
    expect((await verified).status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Choose your handle", exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("an Admin-configured alphanumeric six-character policy shapes the OAuth code grid and accepts typed lower case", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `otp-policy-${runId}@example.test`;
  const restoreSignInCodePolicy = setRuntimeSettings({
    otpLength: 6,
    otpCharset: "alphanumeric",
  });
  try {
    await openOauthLogin(page, "primary");
    await page.getByLabel("Email", { exact: true }).fill(email);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const { code } = await waitForMailpitCode({
      recipient: email,
      since: requestedAt,
      // The code stands alone on its own line.
      codePattern: /^([A-Z0-9]+)$/m,
    });
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    await expect(page.locator(".otp-cell")).toHaveCount(6);
    const otp = page.getByLabel("Sign-in code");
    await expect(otp).toHaveAttribute("maxlength", "6");
    await expect(otp).toHaveAttribute("inputmode", "text");
    await otp.pressSequentially("-");
    await expect(otp).toHaveValue("");
    await otp.pressSequentially("b");
    await expect(otp).toHaveValue("B");

    await otp.fill("");
    // Typed lower case becomes the upper-case code; the last character
    // completes it, and the page submits by itself.
    await otp.pressSequentially(code.slice(0, -1).toLowerCase());
    await expect(otp).toHaveValue(code.slice(0, -1));
    const verified = verifyPosted(page);
    await otp.pressSequentially(code.slice(-1).toLowerCase());
    expect((await verified).status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Choose your handle", exact: true }),
    ).toBeVisible();
  } finally {
    restoreSignInCodePolicy();
    await context.close();
  }
});

test("the terms sentence sits under the email form only, and the short links belong to the choosers and consent", async ({
  browser,
}) => {
  const terms = "https://terms.example.test/terms";
  const privacy = "https://terms.example.test/privacy";
  const restoreTerms = setRuntimeSettings({
    termsOfServiceUrl: terms,
    privacyPolicyUrl: privacy,
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `terms-${runId}@example.test`;
  const handle = `terms-${runId}`;
  const sentence = page.locator(".terms:not(.card-links)");
  const shortLinks = page.locator(".terms.card-links");
  try {
    // The email form carries the sentence, with both links opening elsewhere.
    await page.goto(new URL("/login", config.issuer).href);
    await expect(sentence).toHaveText(
      "By signing in, you agree to Certified's Terms of Use and Privacy Policy.",
    );
    await expect(
      sentence.getByRole("link", { name: "Terms of Use" }),
    ).toHaveAttribute("href", terms);
    await expect(
      sentence.getByRole("link", { name: "Privacy Policy" }),
    ).toHaveAttribute("href", privacy);
    await expect(shortLinks).toHaveCount(0);

    // The code and handle pages carry no terms at all.
    await page.getByLabel("Email", { exact: true }).fill(email);
    const since = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    await expect(page.locator(".terms")).toHaveCount(0);
    await page
      .getByLabel("Sign-in code")
      .fill((await waitForMailpitCode({ recipient: email, since })).code);
    await expect(
      page.getByRole("heading", { name: "Choose your handle" }),
    ).toBeVisible();
    await expect(page.locator(".terms")).toHaveCount(0);
    await page.getByLabel("Handle", { exact: true }).fill(handle);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();

    // This browser now remembers the account, so an authorization opens on the
    // chooser and then consent, each with the short links in its card.
    const login = new URL("/client/login", config.clientUrl);
    login.searchParams.set("identifier", config.issuer);
    login.searchParams.set("client", "untrusted");
    await page.goto(login.href);
    await expect(
      page.getByRole("heading", { name: "Continue with an existing account" }),
    ).toBeVisible();
    await expect(sentence).toHaveCount(0);
    await expect(
      shortLinks.getByRole("link", { name: "Terms" }),
    ).toHaveAttribute("href", terms);
    await expect(
      shortLinks.getByRole("link", { name: "Privacy" }),
    ).toHaveAttribute("href", privacy);
    await page
      .locator('form[action="/auth/remembered-login"] button[name="did"]')
      .click();
    await expect(
      page.getByRole("heading", { name: "Authorize", exact: true }),
    ).toBeVisible();
    await expect(sentence).toHaveCount(0);
    await expect(
      shortLinks.getByRole("link", { name: "Terms" }),
    ).toHaveAttribute("href", terms);
    await expect(
      shortLinks.getByRole("link", { name: "Privacy" }),
    ).toHaveAttribute("href", privacy);
    await page.getByRole("button", { name: "Deny access" }).click();
    await expect(
      page.getByRole("heading", { name: "Application request failed" }),
    ).toBeVisible();

    // Both settings or neither: a single link leaves no terms on the form.
    restoreTerms();
    const half = setRuntimeSettings({ termsOfServiceUrl: terms });
    try {
      await page.goto(new URL("/login", config.issuer).href);
      await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
      await expect(page.locator(".terms")).toHaveCount(0);
    } finally {
      half();
    }
  } finally {
    restoreTerms();
    await context.close();
  }
});

test("a complete code submits when its last character is typed, a refused page does not resubmit, and Verify takes a code set without an input event", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const email = `otp-auto-${runId}@example.test`;
  const posts = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/auth/verify"
    )
      posts.push(request.url());
  });
  try {
    await page.goto(new URL("/login", config.issuer).href);
    await page.getByLabel("Email", { exact: true }).fill(email);
    const requestedAt = Date.now();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const { code } = await waitForMailpitCode({
      recipient: email,
      since: requestedAt,
    });
    const wrong = code === "00000000" ? "11111111" : "00000000";
    const otp = page.getByLabel("Sign-in code");

    // Seven of eight digits submit nothing; the eighth does.
    await otp.pressSequentially(wrong.slice(0, -1));
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(0);
    await otp.pressSequentially(wrong.slice(-1));
    await expect
      .poll(() => posts.length, { message: "the complete code submitted" })
      .toBe(1);
    // The refused page comes back with an empty field and does not submit
    // again by itself.
    const alert = page.locator('form[action="/auth/verify"] [role="alert"]');
    await expect(alert).toHaveText(
      "Invalid or expired code. Please try again.",
    );
    await expect(otp).toHaveValue("");
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(1);

    // Verify submits a complete code too, for anyone whose browser filled the
    // field without an input event.
    await otp.evaluate((input, value) => {
      input.value = value;
    }, code);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Choose your handle" }),
    ).toBeVisible();
    expect(posts).toHaveLength(2);
  } finally {
    await context.close();
  }
});

test("the recovery code input keeps its eight-digit shape whatever the sign-in policy", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const page = await context.newPage();
  const restoreSignInCodePolicy = setRuntimeSettings({
    otpLength: 6,
    otpCharset: "alphanumeric",
  });
  try {
    await page.goto(new URL("/recover", config.issuer).href);
    await page
      .getByLabel("Verified recovery email")
      .fill(`recovery-input-${runId}@example.test`);
    await page.getByRole("button", { name: "Send recovery code" }).click();
    const code = page.getByLabel("Recovery code");
    await expect(code).toBeVisible();
    await expect(code).toHaveAttribute("maxlength", "8");
    await code.pressSequentially("a1-!");
    await expect(code).toHaveValue("1");
    await code.fill("");
    await pasteInto(code, "1234-5678 9");
    await expect(code).toHaveValue("12345678");
  } finally {
    restoreSignInCodePolicy();
    await context.close();
  }
});

test.afterAll(() => {
  fixtureDb.close();
});
