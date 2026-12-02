import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import {
  openAccountSection,
  openAccountView,
} from "./support/account-navigation.mjs";
import {
  destinationRepoStatus,
  plcData,
  signInByEmail,
} from "../support/helpers/incoming-failures.mjs";
import {
  accountLabel,
  createSession,
  expectNoRepositoryForHandle,
  expectPlcHost,
  hostsHolding,
  xrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

// Node placement on a registry-bootstrapped sandbox, run by
// `./tests/local.sh registry-placement`, one phase at a time. The controller
// changes the hosts between phases (drain, stop, restart) with the operator
// CLI and Compose; a phase only asserts what the service does meanwhile.
// Implicit placement exists only on XRPC `createAccount` without `pdsId`: the
// browser form always sends the host it shows. Cross-phase state (one account's
// handle and password) lives in a private file outside the artifact directory,
// deleted by the controller; it is never printed.
const phase = process.env.REGISTRY_PLACEMENT_PHASE;
const statePath = process.env.REGISTRY_PLACEMENT_STATE;
const refusedMessage = "The selected PDS cannot accept a new account";
let access;
let config;

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  config = await readSandboxConfig();
  assert.ok(statePath?.startsWith("/run/"), "private placement state path");
  assert.deepEqual(
    config.pds.map((host) => host.id),
    ["pds1", "pds2"],
  );
});

/** An implicit signup lands on exactly the expected host. */
async function expectImplicitSignup(prefix, hostId, { skip = [] } = {}) {
  const other = config.pds.map(({ id }) => id).filter((id) => id !== hostId);
  const created = await xrpcSignup(config, access, {
    label: accountLabel(prefix),
  });
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  const { did } = created.body;
  expect(await hostsHolding(config, did, { skip })).toEqual(
    skip.includes(hostId) ? [] : [hostId],
  );
  expect(other.length).toBe(1);
  await expectPlcHost(config, access, did, hostId);
  return created;
}

/** An explicit request for a host that cannot take it is refused, never moved. */
async function expectExplicitRefused(prefix, hostId, { skip = [] } = {}) {
  const refused = await xrpcSignup(config, access, {
    label: accountLabel(prefix),
    pdsId: hostId,
  });
  // The service's generic error handler answers a refusal that has no
  // dedicated XRPC mapping with the name RequestFailed and the refusal's own
  // sentence, so the sentence identifies this refusal.
  expect({ status: refused.status, message: refused.message }).toEqual({
    status: 409,
    message: refusedMessage,
  });
  await expectNoRepositoryForHandle(
    config,
    refused.handle,
    config.pds.map(({ id }) => id).filter((id) => !skip.includes(id)),
  );
}

/** The browser signup form after a verified email sign-in. */
async function openSignupForm(page, label) {
  const email = `${label}@example.com`;
  const shown = await signInByEmail(page, config, email);
  await expect(shown.heading).toHaveText("Create your account");
  const options = await page
    .locator("#pdsId option:not([disabled])")
    .evaluateAll((items) => items.map((item) => item.value));
  return { email, options };
}

if (phase === "accounts") {
  test("the signup form lists the hosts in configured order", async ({
    page,
  }) => {
    const { options } = await openSignupForm(page, accountLabel("order"));
    expect(options).toEqual(["pds1", "pds2"]);
  });

  test("an implicit signup lands on the first host in configured order", async () => {
    const created = await expectImplicitSignup("first", "pds1");
    writeFileSync(
      statePath,
      JSON.stringify({
        handle: created.handle,
        password: created.password,
      }),
      { mode: 0o600, flag: "wx" },
    );
  });

  test("an explicit browser signup on the second host lands there, and deleting it removes its repository", async ({
    page,
  }) => {
    const label = accountLabel("second");
    const { email, options } = await openSignupForm(page, label);
    expect(options).toContain("pds2");
    const handle = `${label}${config.handleDomains[0]}`;
    await page.getByLabel("Handle", { exact: true }).fill(handle);
    await page.getByLabel("Personal data server").selectOption("pds2");
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
    const did = await page.getByTestId("account-did").textContent();
    expect(did).toMatch(/^did:plc:/);
    expect(await hostsHolding(config, did)).toEqual(["pds2"]);
    await expectPlcHost(config, access, did, "pds2");

    await page.goto(`${config.issuer}/account`);
    await openAccountView(page, "Account");
    await openAccountSection(page, "Account status and deletion");
    await page
      .getByLabel("Type your handle to delete this test account")
      .fill(handle);
    const since = Date.now();
    await page.getByRole("button", { name: "Delete test account" }).click();
    await expect(
      page.getByRole("heading", { name: "Confirm account deletion" }),
    ).toBeVisible();
    const { code } = await waitForMailpitCode({
      recipient: email,
      since,
      baseUrl: access.mailpitUrl,
    });
    await page.getByLabel("Deletion code").fill(code);
    await page
      .getByRole("button", { name: "Permanently delete account", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Test account deleted" }),
    ).toBeVisible();
    // The repository is gone from the host, not merely deactivated.
    expect(await destinationRepoStatus(config.pds[1].url, did)).toEqual({
      status: 400,
      error: "RepoNotFound",
    });
    expect(await hostsHolding(config, did)).toEqual([]);
  });
}

if (phase === "drained") {
  test("a drained host is skipped by implicit placement", async () => {
    await expectImplicitSignup("drn", "pds2");
  });

  test("an explicit request for the drained host is refused by the API, not redirected", async () => {
    await expectExplicitRefused("apiref", "pds1");
  });

  test("the browser form offers only the eligible host, and a forged post for the drained one is refused", async ({
    page,
  }) => {
    const label = accountLabel("formref");
    const { options } = await openSignupForm(page, label);
    expect(options).toEqual(["pds2"]);
    await page
      .getByLabel("Handle", { exact: true })
      .fill(`${label}${config.handleDomains[0]}`);
    await page.getByLabel("Personal data server").evaluate((select) => {
      select.add(new Option("pds1", "pds1"));
      select.value = "pds1";
    });
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.url().endsWith("/auth/account") &&
          candidate.request().method() === "POST",
      ),
      page.getByRole("button", { name: "Create account" }).click(),
    ]);
    expect(response.status()).toBe(409);
    await expect(page.getByText(refusedMessage)).toBeVisible();
    await expectNoRepositoryForHandle(
      config,
      `${label}${config.handleDomains[0]}`,
      ["pds1", "pds2"],
    );
  });

  test("an account created earlier on the drained host still signs in", async () => {
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    const session = await createSession(config, saved);
    expect(session.status).toBe(200);
    expect(await hostsHolding(config, session.did)).toEqual(["pds1"]);
  });
}

if (phase === "unhealthy") {
  // The controller stopped pds1, the preferred host, so skipping it is visible.
  test("an unhealthy preferred host is skipped by implicit placement", async () => {
    await expectImplicitSignup("unh", "pds2", { skip: ["pds1"] });
  });

  test("an explicit request for the unhealthy host is refused, not redirected", async () => {
    await expectExplicitRefused("unhref", "pds1", {
      skip: ["pds1"],
    });
  });
}

if (phase === "recovered") {
  test("with no operator command the recovered host takes implicit placement again", async () => {
    const created = await expectImplicitSignup("rec", "pds1");
    expect(
      (await plcData(access, created.body.did)).services.atproto_pds.endpoint,
    ).toBe(config.pds[0].url);
  });
}
