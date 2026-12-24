import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { signInAccount } from "../support/helpers/browser-oauth.mjs";
import {
  accountLabel,
  createSession,
  hostsHolding,
  prepareXrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { createAccountOnHost } from "../support/helpers/xrpc-account.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import { newDelegate, openGrant } from "../support/ucan-client.mjs";
import {
  adminApi,
  createSandboxAccount,
  createSandboxAdmin,
  hasAdminCookie,
  openAdminConsole,
  shareMailbox,
} from "./support/admin-session.mjs";
import {
  expectServedBy,
  uploadTextRecord,
} from "./support/registry-drain-helpers.mjs";

// The administrator console in a real browser, on real hosts. The sessions are
// stored by the test, because no provider in the sandbox accepts the console as
// an OAuth client; `support/admin-session.mjs` has the reason.

test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

let config;
let access;
let admin;
let page;
// Accounts that only this run's searches match: one on each host, and one more.
const run = accountLabel("adm");
const accounts = {};

const consoleUrl = (path) => new URL(path, config.issuer).href;
const accountUrl = ({ did }) =>
  consoleUrl(`/admin/accounts/${encodeURIComponent(did)}`);
const rowOf = ({ did }) => page.getByTestId(`account-row-${did}`);
const statusOf = async (account) => {
  await page.goto(accountUrl(account));
  return page.getByTestId("account-status");
};
const notice = (text) => expect(page.getByText(text)).toBeVisible();

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  config = await readSandboxConfig();
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  admin = await createSandboxAdmin(config, access);
  const [first, second] = config.pds;
  for (const [name, pdsId] of Object.entries({
    one: first.id,
    two: second.id,
    leaver: second.id,
  }))
    accounts[name] = await createAccountOnHost(config, access, {
      email: `${run}${name}@example.com`,
      handle: `${run}${name}${config.handleDomains[0]}`,
      pdsId,
    });
  page = await openAdminConsole(browser, config, admin);
});
test.afterAll(() => page?.context().close());

test("without a session the console asks to sign in and the API refuses", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const visitor = await context.newPage();
    for (const path of ["/admin", "/admin/accounts", `/admin/accounts/x`]) {
      await visitor.goto(consoleUrl(path));
      await expect(visitor).toHaveURL(consoleUrl("/admin/login"));
    }
    const listed = await visitor.request.get(
      consoleUrl("/xrpc/org.hypercerts.entryway.admin.listAccounts"),
    );
    expect(listed.status()).toBe(401);
  } finally {
    await context.close();
  }
});

test("a PDS refuses the console's client_id here, and a sign-in that cannot start creates no session", async ({
  browser,
}) => {
  const metadata = await fetch(consoleUrl("/admin/oauth/client-metadata.json"));
  expect(metadata.status).toBe(200);
  const { client_id, redirect_uris } = await metadata.json();
  // A well-formed request, so the client_id is all there is to refuse.
  const pushed = await fetch(new URL("/oauth/par", access.sourceUrl), {
    method: "POST",
    body: new URLSearchParams({
      client_id,
      redirect_uri: redirect_uris[0],
      response_type: "code",
      scope: "atproto",
      state: "state",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    }),
  });
  expect({ status: pushed.status, body: await pushed.json() }).toEqual({
    status: 400,
    body: {
      error: "invalid_client_id",
      error_description: "The client_id's TLD must not be a local hostname",
    },
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const visitor = await context.newPage();
    await visitor.goto(consoleUrl("/admin/login"));
    await visitor.getByLabel("AT Protocol handle").fill(admin.did);
    await visitor
      .getByRole("button", { name: "Continue with AT Protocol" })
      .click();
    await expect(
      visitor.getByText(
        "Could not find or reach the account's sign-in service. Check the handle or DID, and that its PDS is reachable.",
      ),
    ).toBeVisible();
    expect(await hasAdminCookie(visitor, config)).toBe(false);
    await visitor.goto(consoleUrl("/admin/accounts"));
    await expect(visitor).toHaveURL(consoleUrl("/admin/login"));
  } finally {
    await context.close();
  }
});

test("a session ends when its DID is no longer an administrator", async ({
  browser,
}) => {
  const former = await createSandboxAdmin(config, access);
  const theirs = await openAdminConsole(browser, config, former);
  try {
    await theirs.goto(consoleUrl("/admin/accounts"));
    await expect(theirs).toHaveURL(consoleUrl("/admin/accounts"));
    const removed = await adminApi(config, "removeAdmin", {
      body: { did: former.did },
    });
    expect(removed.status).toBe(200);
    // The first answer says why the session ended.
    await theirs.reload();
    await expect(
      theirs.getByText("This account no longer has administrator access."),
    ).toBeVisible();
    await theirs.reload();
    await expect(theirs).toHaveURL(consoleUrl("/admin/login"));
    const listed = await theirs.request.get(
      consoleUrl("/xrpc/org.hypercerts.entryway.admin.listAccounts"),
    );
    expect(listed.status()).toBe(401);
  } finally {
    await theirs.context().close();
  }
});

test("filters and a search narrow the list, stay in the URL and survive back and forward", async () => {
  const { one, two, leaver } = accounts;
  const [first, second] = config.pds;
  // Gives one account an unconfirmed address and another one a second status.
  for (const [method, body] of [
    [
      "updateAccountEmail",
      { did: leaver.did, email: `${run}changed@example.com` },
    ],
    ["setAccountStatus", { did: two.did, status: "deactivated" }],
  ])
    expect((await adminApi(config, method, { body })).status).toBe(200);

  const form = page.getByTestId("accounts-filter");
  const search = async (fields) => {
    await page.goto(consoleUrl("/admin/accounts"));
    await form.getByRole("textbox").fill(run);
    for (const [label, value] of Object.entries(fields))
      await form.getByLabel(label, { exact: true }).selectOption(value);
    await form.getByRole("button", { name: "Search" }).click();
    await expect(page).toHaveURL(new RegExp(`[?&]q=${run}(?:&|$)`));
  };
  const expectRows = async (shown) => {
    for (const account of Object.values(accounts))
      await expect(rowOf(account)).toHaveCount(shown.includes(account) ? 1 : 0);
  };

  await search({});
  await expectRows([one, two, leaver]);
  await search({ PDS: first.id });
  await expectRows([one]);
  await search({ Status: "deactivated" });
  await expectRows([two]);
  await search({ PDS: second.id, Email: "false" });
  await expectRows([leaver]);
  const filtered = new URL(page.url()).searchParams;
  expect(filtered.get("hostId")).toBe(second.id);
  expect(filtered.get("emailConfirmed")).toBe("false");

  await rowOf(leaver).getByRole("link").first().click();
  await expect(page).toHaveURL(accountUrl(leaver));
  await page.goBack();
  await expectRows([leaver]);
  await expect(form.getByRole("textbox")).toHaveValue(run);
  await expect(form.getByLabel("PDS", { exact: true })).toHaveValue(second.id);
  await expect(form.getByLabel("Email", { exact: true })).toHaveValue("false");
  await page.goForward();
  await expect(page).toHaveURL(accountUrl(leaver));

  await page.goto(consoleUrl(`/admin/pds/${first.id}`));
  await page
    .locator(`a[href="/admin/accounts?hostId=${first.id}"]`)
    .first()
    .click();
  await expect(rowOf(one)).toHaveCount(1);
  await expect(rowOf(two)).toHaveCount(0);
});

test("an email changes only with the account's handle typed", async () => {
  const { leaver } = accounts;
  const email = `${run}typed@example.com`;
  const identity = page.getByTestId("account-identity");
  const change = async (typed) => {
    await page.goto(accountUrl(leaver));
    const section = page.getByTestId("account-email");
    await section.getByLabel("New email address").fill(email);
    await section.getByLabel("Type the handle to confirm").fill(typed);
    await section.getByRole("button", { name: "Change email" }).click();
  };
  await change(accounts.one.handle);
  await notice("Type the account's handle exactly as shown to confirm.");
  await expect(identity).not.toContainText(email);

  await change(leaver.handle);
  await notice(/^Email changed\./);
  await expect(identity).toContainText(email);
  await expect(identity).toContainText("unconfirmed");
});

test("deactivating and revoking end the user's own browser session", async ({
  browser,
}) => {
  const { one } = accounts;
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const user = await context.newPage();
    const expectSignedOut = async () => {
      await user.goto(consoleUrl("/account"));
      await expect(user).toHaveURL(/\/login/);
    };
    await signInAccount(user, one);

    await expect(await statusOf(one)).toHaveText("active");
    const change = page.getByTestId("account-status-change");
    const deactivate = change.getByRole("button", { name: "Deactivate" });
    // The browser holds the form back until its box is checked.
    await deactivate.click();
    await expect(page).toHaveURL(accountUrl(one));
    await expect(await statusOf(one)).toHaveText("active");
    await change.getByLabel("Deactivate this account").check();
    await deactivate.click();
    await notice("Account deactivated. Its sessions were ended.");
    await expect(page.getByTestId("account-status")).toHaveText("deactivated");
    await expectSignedOut();

    await change.getByLabel("Reactivate this account").check();
    await change.getByRole("button", { name: "Reactivate" }).click();
    await notice("Account reactivated.");
    await expect(page.getByTestId("account-status")).toHaveText("active");

    await signInAccount(user, one);
    await page.goto(accountUrl(one));
    const sessions = page.getByTestId("account-sessions");
    await sessions.getByLabel("End the sessions of this account").check();
    await sessions.getByRole("button", { name: "Revoke all sessions" }).click();
    await notice(
      "Sessions ended. The main password and app passwords still work.",
    );
    await expectSignedOut();
    expect((await createSession(config, one)).status).toBe(200);
  } finally {
    await context.close();
  }
});

test("a moved account is on the other PDS, and its user signs in again and writes there", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const [from, to] = config.pds;
  // Not one of `accounts`, which the list tests count.
  const label = accountLabel("mov");
  const mover = await createAccountOnHost(config, access, {
    email: `${label}@example.com`,
    handle: `${label}${config.handleDomains[0]}`,
    pdsId: from.id,
  });
  const before = await createSession(config, mover);
  const account = {
    ...mover,
    text: "written before the move",
  };
  Object.assign(
    account,
    await uploadTextRecord({
      origin: from.url,
      did: mover.did,
      token: before.accessJwt,
      text: account.text,
    }),
  );
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const user = await context.newPage();
    await signInAccount(user, mover);

    await page.goto(accountUrl(mover));
    const form = page.getByTestId("account-move-form");
    const destination = form.getByLabel("Destination PDS");
    await expect(destination.getByRole("option")).toHaveText([to.id]);
    await destination.selectOption(to.id);
    await form.getByLabel("Type the handle to confirm").fill(mover.handle);
    await form
      .getByRole("button", { name: "Move account" })
      .click({ timeout: 180_000 });
    await expect(page.getByText(`Account moved to ${to.id}.`)).toBeVisible({
      timeout: 180_000,
    });
    await expect(
      page.getByTestId("account-identity").getByRole("link", { name: to.id }),
    ).toBeVisible();
    await expect(page.getByTestId("account-move")).toContainText("complete");
    await expectServedBy({ config, access, account, hostId: to.id });

    await user.goto(consoleUrl("/account"));
    await expect(user).toHaveURL(/\/login/);
    await signInAccount(user, mover);
  } finally {
    await context.close();
  }
  const after = await createSession(config, mover);
  expect(after.status).toBe(200);
  await uploadTextRecord({
    origin: to.url,
    did: mover.did,
    token: after.accessJwt,
    text: "written after the move",
  });
});

test("a code for one PDS places its account there until it is disabled", async () => {
  const [first, second] = config.pds;
  const signUp = async (inviteCode, pdsId) => {
    const prepared = await prepareXrpcSignup(config, access, {
      label: accountLabel("inv"),
    });
    return await prepared.submit({ inviteCode, pdsId });
  };
  await page.goto(consoleUrl(`/admin/pds/${second.id}`));
  await page.getByRole("link", { name: "Invite codes for this PDS" }).click();
  const create = page.getByTestId("invites-create");
  await expect(create.getByLabel("PDS", { exact: true })).toHaveValue(
    second.id,
  );
  await create.getByLabel(/^Uses per code/).fill("3");
  await create.getByRole("button", { name: "Create codes" }).click();
  await notice("1 code created.");
  const code = await page
    .getByTestId("invites-table")
    .locator("tbody code")
    .first()
    .innerText();
  expect(page.url().includes(code), "the code is in the URL").toBe(false);

  const elsewhere = await signUp(code, first.id);
  expect(elsewhere.error).toBe("InvalidInviteCode");
  // Without a named PDS the default would be the first one.
  const created = await signUp(code);
  expect({ status: created.status, error: created.error }).toEqual({
    status: 200,
    error: null,
  });
  expect(await hostsHolding(config, created.body.did)).toEqual([second.id]);

  const row = page.getByTestId(`invite-row-${code}`);
  await page.reload();
  await expect(row).toContainText("1 of 3");
  await row.getByText("Accounts").click();
  await expect(row.getByRole("link", { name: created.body.did })).toBeVisible();
  await row.getByRole("button", { name: "Disable" }).click();
  await notice(/^The code can no longer start a sign-up\./);
  await expect(row).toContainText("disabled");
  await expect(row.getByRole("button")).toHaveCount(0);
  expect((await signUp(code)).error).toBe("InvalidInviteCode");
});

test("an operator group keeps its member and its PDS until they are removed", async () => {
  const [{ id: hostId }] = config.pds;
  const { did } = accounts.one;
  const name = `Operators ${run}`;
  await page.goto(consoleUrl("/admin"));
  await page.getByRole("link", { name: "Operator Groups" }).first().click();
  const create = page.getByTestId("operator-group-create");
  await create.getByLabel("Name").fill(name);
  await create.getByRole("button", { name: "Create group" }).click();
  await notice("Group created.");
  await expect(page.getByTestId("operator-group-access")).toBeVisible();
  const groupUrl = new URL(page.url()).pathname;

  await page.getByLabel("AT Protocol handle or DID").fill(did);
  await page.getByRole("button", { name: "Add member" }).click();
  await expect(page.getByTestId("operator-member-preview")).toContainText(did);
  await page.getByRole("button", { name: "Confirm & add member" }).click();
  await notice("Member added.");
  const grant = page.getByTestId("operator-grant-add");
  await grant.getByLabel("PDS").selectOption(hostId);
  await grant.getByRole("button", { name: "Grant" }).click();
  await notice("PDS granted to the group.");

  await page.goto(consoleUrl(groupUrl));
  const member = page.getByTestId(`operator-member-${did}`);
  const granted = page.getByTestId(`operator-grant-${hostId}`);
  await expect(member).toContainText(did);
  await expect(granted).toContainText(`by ${admin.did}`);
  await granted.getByRole("button", { name: `Revoke ${hostId}` }).click();
  await notice("PDS grant revoked.");
  await expect(granted).toHaveCount(0);
  await expect(member).toHaveCount(1);

  await page.getByLabel(`Delete the group ${name}`).check();
  await page.getByRole("button", { name: "Delete group" }).click();
  await notice("Group deleted.");
  await expect(page.getByRole("link", { name })).toHaveCount(0);
  const gone = await page.goto(consoleUrl(groupUrl));
  expect(gone.status()).toBe(404);
});

/** A console page of an operator who holds one PDS, and the group's id. */
async function openOperatorConsole(browser, name, hostId) {
  const { did } = await createSandboxAccount(access);
  const api = async (method, body) => {
    const answer = await adminApi(config, method, { body });
    expect(answer.status, method).toBe(200);
    return answer.body;
  };
  const { group } = await api("createOperatorGroup", { name });
  const groupId = group.id;
  await api("addOperatorGroupMember", { groupId, did });
  await api("grantOperatorGroupPds", { groupId, hostId });
  return { groupId, theirs: await openAdminConsole(browser, config, { did }) };
}

test("an operator sees one PDS and its accounts until the grant is revoked", async ({
  browser,
}) => {
  const { one, two } = accounts;
  const [granted, other] = config.pds;
  const { groupId, theirs } = await openOperatorConsole(
    browser,
    `Readers ${run}`,
    granted.id,
  );
  const rowFor = (account) => theirs.getByTestId(`account-row-${account.did}`);
  try {
    await theirs.goto(consoleUrl("/admin"));
    const listed = theirs.getByTestId("operator-pds-list").getByRole("link");
    await expect(listed).toHaveCount(1);
    await expect(listed).toContainText(granted.id);
    await expect(
      theirs
        .getByRole("navigation", { name: "Administrator navigation" })
        .first()
        .getByRole("link"),
    ).toHaveText(["Your PDSes", "Accounts", "Invites"]);
    await listed.click();
    await expect(theirs.getByTestId("pds-operator-status")).toBeVisible();
    await theirs.getByTestId("pds-accounts-link").click();
    const search = theirs.getByTestId("accounts-filter");
    await search.getByRole("textbox").fill(run);
    await search.getByRole("button", { name: "Search" }).click();
    await expect(rowFor(one)).toHaveCount(1);
    await expect(rowFor(two)).toHaveCount(0);
    await expect(theirs.locator("body")).not.toContainText(other.id);
    await rowFor(one).getByRole("link").first().click();
    await expect(theirs.getByTestId("account-identity")).toContainText(one.did);
    // There is no other PDS of theirs to move it to.
    await expect(theirs.getByTestId("account-delete")).toBeVisible();
    await expect(theirs.getByTestId("account-move-form")).toHaveCount(0);

    const refused = await theirs.goto(accountUrl(two));
    expect(refused.status()).toBe(403);
    await expect(
      theirs.getByText("This account is not on a PDS you administer"),
    ).toBeVisible();
    await expect(theirs.locator("body")).not.toContainText(two.handle);
    await theirs.goto(consoleUrl("/admin/invites"));
    await expect(
      theirs
        .getByTestId("invites-create")
        .getByLabel("PDS", { exact: true })
        .getByRole("option"),
    ).toHaveText([granted.id]);
    const groups = await theirs.goto(consoleUrl("/admin/operators"));
    expect(groups.status()).toBe(403);

    // The administrator revokes the grant in the other browser.
    await theirs.goto(consoleUrl("/admin"));
    await page.goto(consoleUrl(`/admin/operators/${groupId}`));
    await page
      .getByTestId(`operator-grant-${granted.id}`)
      .getByRole("button", { name: `Revoke ${granted.id}` })
      .click();
    await notice("PDS grant revoked.");
    await theirs.getByRole("link", { name: "Accounts" }).first().click();
    await expect(
      theirs.getByText("This account no longer has administrator access."),
    ).toBeVisible();
    expect(await hasAdminCookie(theirs, config)).toBe(false);
  } finally {
    await theirs.context().close();
  }
});

test("an operator creates an admin key on the PDS page, sees it once and revokes it", async ({
  browser,
}) => {
  const [granted] = config.pds;
  const { theirs } = await openOperatorConsole(
    browser,
    `Keepers ${run}`,
    granted.id,
  );
  const panel = theirs.getByTestId("admin-keys");
  try {
    await theirs.goto(consoleUrl(`/admin/pds/${granted.id}`));
    const form = theirs.getByTestId("admin-key-create");
    await form.getByLabel("Label").fill(`Status ${run}`);
    await form.getByLabel("What the key can do").selectOption("read");
    const expires = form.getByLabel("Expires on this day, at 00:00 UTC");
    await expires.fill(await expires.getAttribute("min"));
    await form.getByRole("button", { name: "Create key" }).click();

    const created = theirs.getByLabel("The new key");
    await expect(created).toHaveValue(/^ewk1\.[\w-]{22}\.[\w-]{43}$/);
    await expect(created).not.toBeEditable();
    const key = await created.inputValue();
    const [, id, secret] = key.split(".");
    expect(theirs.url()).not.toContain(id);
    const row = panel.getByTestId(`admin-key-${id}`);
    await expect(row).toContainText("Never");

    const readStatus = async () => {
      const url = new URL(
        "/xrpc/com.atproto.admin.getSubjectStatus",
        config.issuer,
      );
      url.searchParams.set("did", accounts.one.did);
      const credentials = Buffer.from(`admin:${key}`).toString("base64");
      const answer = await fetch(url, {
        headers: { authorization: `Basic ${credentials}` },
      });
      return answer.status;
    };
    expect(await readStatus()).toBe(200);

    await theirs.goto(consoleUrl(`/admin/pds/${granted.id}`));
    await expect(row).toContainText(`Status ${run}`);
    await expect(row).not.toContainText("Never");
    await expect(created).toHaveCount(0);
    expect(await theirs.content()).not.toContain(secret);

    await row.getByRole("button", { name: "Revoke" }).click();
    await expect(row).toContainText("revoked");
    expect(await readStatus()).toBe(401);
  } finally {
    await theirs.context().close();
  }
});

test("an operator creates an admin key for one method that they tick", async ({
  browser,
}) => {
  const [granted] = config.pds;
  const { theirs } = await openOperatorConsole(
    browser,
    `Choosers ${run}`,
    granted.id,
  );
  try {
    await theirs.goto(consoleUrl(`/admin/pds/${granted.id}`));
    const form = theirs.getByTestId("admin-key-create");
    await form.getByLabel("Label").fill(`Chosen ${run}`);
    await form.getByLabel("What the key can do").selectOption("");
    await form.getByText("Choose single methods").click();
    await form.getByLabel("com.atproto.admin.getSubjectStatus").check();
    const expires = form.getByLabel("Expires on this day, at 00:00 UTC");
    await expires.fill(await expires.getAttribute("min"));
    await form.getByRole("button", { name: "Create key" }).click();

    const key = await theirs.getByLabel("The new key").inputValue();
    const [, id] = key.split(".");
    const row = theirs.getByTestId(`admin-key-${id}`);
    await expect(row).toContainText("/atproto/admin/read/get-subject-status");
    const statusOf = async (method) => {
      const url = new URL(`/xrpc/com.atproto.admin.${method}`, config.issuer);
      url.searchParams.set("did", accounts.one.did);
      const credentials = Buffer.from(`admin:${key}`).toString("base64");
      const headers = { authorization: `Basic ${credentials}` };
      return (await fetch(url, { headers })).status;
    };
    expect(await statusOf("getSubjectStatus")).toBe(200);
    expect(await statusOf("getAccountInfo")).toBe(403);
    await row.getByRole("button", { name: "Revoke" }).click();
    await expect(row).toContainText("revoked");
  } finally {
    await theirs.context().close();
  }
});

test("an operator creates an admin key for a did:key, sees its delegation once and revokes it", async ({
  browser,
}) => {
  const [granted] = config.pds;
  const { theirs } = await openOperatorConsole(
    browser,
    `Delegators ${run}`,
    granted.id,
  );
  const page = consoleUrl(`/admin/pds/${granted.id}`);
  const panel = theirs.getByTestId("admin-keys");
  const delegate = await newDelegate();
  const label = `Signer ${run}`;
  const create = async (audienceDid) => {
    const form = theirs.getByTestId("admin-key-create");
    await form.getByLabel("Label").fill(label);
    await form.getByLabel("What the key can do").selectOption("read");
    const expires = form.getByLabel("Expires on this day, at 00:00 UTC");
    await expires.fill(await expires.getAttribute("min"));
    await form.getByLabel("Delegate key (did:key), optional").fill(audienceDid);
    await form.getByRole("button", { name: "Create key" }).click();
  };
  try {
    await theirs.goto(page);
    await create("did:key:zNotAKey");
    await expect(
      theirs.getByText("Provide the delegate as the did:key of"),
    ).toBeVisible();
    await expect(panel.getByText(label)).toHaveCount(0);

    await create(delegate.did);
    const created = theirs.getByLabel("The new delegations");
    await expect(created).toHaveValue(/^C[\w-]+$/);
    await expect(created).not.toBeEditable();
    const delegations = await created.inputValue();
    expect(theirs.url()).not.toContain(delegations.slice(0, 40));

    const holder = await openGrant(delegate, {
      keys: [{ hostId: granted.id }],
      delegations,
    });
    const readStatus = async () => {
      const input = { did: accounts.one.did };
      const url = new URL(
        "/xrpc/com.atproto.admin.getSubjectStatus",
        config.issuer,
      );
      url.searchParams.set("did", input.did);
      const authorization = await holder.authorize({
        command: "/atproto/admin/read/get-subject-status",
        input,
      });
      return (await fetch(url, { headers: { authorization } })).status;
    };
    expect(await readStatus()).toBe(200);

    await theirs.goto(page);
    const row = panel.getByRole("row").filter({ hasText: label });
    await expect(row).toContainText(delegate.did);
    await expect(row).not.toContainText("Never");
    await expect(created).toHaveCount(0);
    expect(await theirs.content()).not.toContain(delegations);

    await row.getByRole("button", { name: "Revoke" }).click();
    await expect(row).toContainText("revoked");
    expect(await readStatus()).toBe(401);
  } finally {
    await theirs.context().close();
  }
});

test("an operator changes an account of their PDS, and its person stays signed in to one elsewhere", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [granted, other] = config.pds;
  // Not of `accounts`, which the list tests count.
  const label = accountLabel("two");
  const [here, there] = await Promise.all(
    [granted, other].map(({ id }) =>
      createAccountOnHost(config, access, {
        email: `${label}${id}@example.com`,
        handle: `${label}${id}${config.handleDomains[0]}`,
        pdsId: id,
      }),
    ),
  );
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  const { theirs } = await openOperatorConsole(
    browser,
    `Managers ${run}`,
    granted.id,
  );
  const said = (text) => expect(theirs.getByText(text)).toBeVisible();
  try {
    const person = await context.newPage();
    await signInAccount(person, there);
    await shareMailbox(here, there);
    const expectSignedIn = async () => {
      await person.goto(
        consoleUrl(`/account?did=${encodeURIComponent(there.did)}`),
      );
      await expect(person.getByTestId("account-did")).toHaveText(there.did);
    };
    await expectSignedIn();

    await theirs.goto(accountUrl(here));
    // The person's other account has this address as well, and is not shown.
    await expect(theirs.getByTestId("account-identity")).toContainText(
      there.email,
    );
    await expect(theirs.getByTestId("account-shared-email")).toHaveCount(0);
    await expect(theirs.locator("body")).not.toContainText(there.handle);
    await theirs.getByLabel("Take this account down").check();
    await theirs.getByRole("button", { name: "Take down account" }).click();
    await said("Account taken down.");
    expect((await createSession(config, here)).status).not.toBe(200);
    await expectSignedIn();
    await theirs.getByLabel("Reverse the takedown of this account").check();
    await theirs.getByRole("button", { name: "Reverse takedown" }).click();
    await said("Takedown reversed.");
    expect((await createSession(config, here)).status).toBe(200);

    const sessions = theirs.getByTestId("account-sessions");
    await sessions.getByLabel("End the sessions of this account").check();
    await sessions.getByRole("button", { name: "Revoke all sessions" }).click();
    await said(/^The sessions of the account ended, but not the browser/);
    await expectSignedIn();

    const email = `${label}changed@example.com`;
    const change = theirs.getByTestId("account-email");
    await change.getByLabel("New email address").fill(email);
    await change.getByLabel("Type the handle to confirm").fill(here.handle);
    await change.getByRole("button", { name: "Change email" }).click();
    await said(/^Email changed\./);
    await expect(theirs.getByTestId("account-identity")).toContainText(email);
    await expectSignedIn();

    // A post by hand for the other account, with the operator's own token.
    const csrf = await theirs
      .locator('input[name="csrf"]')
      .first()
      .inputValue();
    const refused = await theirs.request.post(
      consoleUrl("/admin/accounts/takedown"),
      {
        form: { csrf, did: there.did, target: there.did, applied: "true" },
        headers: { origin: config.issuer },
      },
    );
    expect(refused.status()).toBe(403);
    expect(await refused.text()).not.toContain(there.handle);
    const { body } = await adminApi(config, "getAccount", {
      params: { did: there.did },
    });
    expect(body.takedown.applied).toBe(false);
    expect(body.email).toBe(there.email);
    await expectSignedIn();
  } finally {
    await theirs.context().close();
    await context.close();
  }
});

test("a deleted account is gone from its PDS and cannot sign in", async () => {
  const { two } = accounts;
  expect((await createSession(config, two)).status).toBe(200);
  expect(await hostsHolding(config, two.did)).toEqual([config.pds[1].id]);
  await page.goto(accountUrl(two));
  const section = page.getByTestId("account-delete");
  await section.getByLabel("Type the handle to confirm").fill(two.handle);
  await section
    .getByRole("button", { name: "Delete account permanently" })
    .click();
  await notice("Account deleted.");
  await expect(page.getByTestId("account-status")).toHaveText("deleted");
  await expect(section).toHaveCount(0);
  expect((await createSession(config, two)).status).not.toBe(200);
  expect(await hostsHolding(config, two.did)).toEqual([]);
});
