import { expect } from "@playwright/test";
import { waitForMailpitCode } from "./mailpit.mjs";
import { prepareXrpcSignup } from "./registry-gates.mjs";

// The browser console no longer lets a user choose a data server or start a
// move. A test that needs a specific host, or a move between hosts, uses the
// XRPC methods below and then continues its journey in the browser. Only
// statuses and error names are reported for a refused call, never a body.

/**
 * Creates an account on the fixture host `pdsId` through XRPC `createAccount`
 * after an emailed signup code, for a test that then signs in at `/login` as
 * `email` (a new account on the registry default host needs no helper: the
 * browser signup form places it). `access` is optional (its `mailpitUrl`
 * overrides MAILPIT_URL); `headers` pin a node. Returns the account's DID,
 * handle, email and password.
 */
export async function createAccountOnHost(
  config,
  access,
  { email, handle, pdsId, headers },
) {
  const prepared = await prepareXrpcSignup(config, access, {
    email,
    handle,
    headers,
  });
  const created = await prepared.submit({ pdsId });
  expect(
    { status: created.status, error: created.error },
    `createAccount on ${pdsId}`,
  ).toEqual({ status: 200, error: null });
  return {
    did: created.body.did,
    email: created.email,
    handle: created.handle,
    password: created.password,
  };
}

const requestMigrationPath =
  "/xrpc/org.hypercerts.entryway.migration.requestMigration";
const createAccountPath = "/xrpc/com.atproto.server.createAccount";

/**
 * `requestMigration` for the account the browser `page` is signed in to (a
 * page showing any account form supplies the session's CSRF token). Returns
 * the Playwright response, without judging its status, and the CSRF value
 * that `confirmMoveByXrpc` sends.
 */
export async function postMoveRequest(page, config, { pdsId, headers = {} }) {
  const csrf = await page.locator('input[name="csrf"]').first().inputValue();
  const response = await page.request.post(
    new URL(requestMigrationPath, config.issuer).href,
    {
      headers: { origin: config.issuer, ...headers },
      data: { pdsId, csrf },
      maxRedirects: 0,
    },
  );
  return { response, csrf };
}

/**
 * Starts a move to the host `pdsId` as `postMoveRequest` does, requires it to
 * be accepted and reads the emailed migration token from the mailbox. Returns
 * the token, its mailbox message ID and the CSRF value for `confirmMoveByXrpc`. `access`, as for
 * `createAccountOnHost`, is optional; `headers` pin a node.
 */
export async function requestMoveByXrpc(
  page,
  config,
  access,
  { email, pdsId, headers },
) {
  const since = Date.now();
  const { response, csrf } = await postMoveRequest(page, config, {
    pdsId,
    headers,
  });
  expect(response.status(), `requestMigration to ${pdsId}`).toBe(200);
  const { token, messageId } = await waitForMailpitCode({
    recipient: email,
    since,
    baseUrl: access?.mailpitUrl,
  });
  expect(token, "emailed migration token").toBeTruthy();
  return { token, messageId, csrf };
}

/**
 * Spends the emailed token to move `did` to `pdsId` as the browser `page`'s
 * session and returns the Playwright response, without judging its status. A
 * request the server never answers rejects.
 */
export function confirmMoveByXrpc(
  page,
  config,
  { did, pdsId, token, csrf, headers = {}, timeout },
) {
  return page.request.post(new URL(createAccountPath, config.issuer).href, {
    headers: { origin: config.issuer, ...headers },
    data: { did, pdsId, token, csrf },
    maxRedirects: 0,
    ...(timeout === undefined ? {} : { timeout }),
  });
}
