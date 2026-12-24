import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { createAccountStorage } from "../../../dist/src/database/drizzle/account-storage.js";
import { createAdminStore } from "../../../dist/src/database/drizzle/admin-store.js";
import { openDatabase } from "../../../dist/src/database/connection.js";
import { ADMIN_SESSION_COOKIE } from "../../../dist/src/features/admin/auth.js";
import { call, json } from "../../support/helpers/incoming-journey.mjs";
import { databasePath } from "./oauth-client.mjs";

// The sandbox cannot run the console's real sign-in. Its client_id is a URL of
// this Entryway, `entryway.atmosbox.test`, and every atproto OAuth provider,
// the stock PDS and Entryway alike, refuses a client_id under a reserved
// top-level domain before it fetches anything. So a session is stored here, by
// the store the console itself uses, for an administrator or an operator added
// through the API. The sign-in itself is covered by
// `tests/contracts/admin-interface.test.mjs`.

/** A call to the administrator API with the shared password. */
export async function adminApi(config, method, { params, body } = {}) {
  const basic = Buffer.from(`admin:${config.adminPassword}`).toString("base64");
  const response = await call(
    config.issuer,
    `org.hypercerts.entryway.admin.${method}`,
    { headers: { authorization: `Basic ${basic}` }, params, body },
  );
  return { status: response.status, body: json(response) };
}

/** Creates an account on `pds3`, the stock PDS outside this Entryway. */
export async function createSandboxAccount(access) {
  const { availableUserDomains } = json(
    await call(access.sourceUrl, "com.atproto.server.describeServer"),
  );
  const label = `admin${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  const created = await call(
    access.sourceUrl,
    "com.atproto.server.createAccount",
    {
      body: {
        handle: `${label}${availableUserDomains[0]}`,
        email: `${label}@example.com`,
        password: `Admin-${randomUUID()}`,
      },
    },
  );
  expect(created.status, "createAccount on pds3").toBe(200);
  const { did } = json(created);
  return { did };
}

/** An account of `pds3` on the administrator roster. */
export async function createSandboxAdmin(config, access) {
  const { did } = await createSandboxAccount(access);
  const added = await adminApi(config, "addAdmin", { body: { did } });
  expect(added.status, "addAdmin").toBe(200);
  return { did };
}

/** A page of a new browser context that holds a console session of `did`. The
 * caller closes the context. The token goes to the cookie only. */
export async function openAdminConsole(browser, config, { did }) {
  const db = await openDatabase({ backend: "sqlite", path: databasePath });
  let session;
  try {
    session = await createAdminStore(db).createSession({
      did,
      byEntryway: true,
      pdsUrl: config.issuer,
    });
  } finally {
    await db.close();
  }
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  await context.addCookies([
    {
      name: ADMIN_SESSION_COOKIE,
      value: session.id,
      url: config.issuer,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  return await context.newPage();
}

/** Gives `account` the mailbox and the sign-in identity of `other`, as an import
 * leaves two accounts of one person. No request of a user can. */
export async function shareMailbox(account, other) {
  const db = await openDatabase({ backend: "sqlite", path: databasePath });
  try {
    const storage = createAccountStorage(db, async () => true);
    const { userId, email } = await storage.getVerifiedBinding(other.did);
    const { did } = account;
    await db.transact(async () => {
      const row = await storage.getByDid(did);
      await storage.releaseEmail(row.email, did, "primary");
      await storage.unbindAccount(did);
      await storage.saveAccount({ ...row, email });
      await storage.reserveEmail(email, did, "primary", userId);
      await storage.bindVerifiedIdentity({ did, email, userId });
    });
  } finally {
    await db.close();
  }
}

/** Whether this browser holds a console session cookie. */
export async function hasAdminCookie(page, config) {
  const cookies = await page.context().cookies(config.issuer);
  return cookies.some(({ name }) => name === ADMIN_SESSION_COOKIE);
}
