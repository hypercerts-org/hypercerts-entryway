import {
  openAccountSection,
  openAccountView,
} from "./support/account-navigation.mjs";
import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { createPublicKey, randomUUID } from "node:crypto";
import { SignJWT, importJWK, exportJWK } from "jose";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import { createAccountOnHost } from "../support/helpers/xrpc-account.mjs";
import {
  NoMailpitMessageError,
  waitForMailpitCode,
} from "../support/helpers/mailpit.mjs";

const config = await readSandboxConfig();
const mailbox = new DatabaseSync(
  process.env.TEST_ACCOUNT_DATABASE_PATH ??
    "/entryway-data/account-authority.sqlite",
  { readOnly: true },
);
const read = mailbox.prepare(
  "SELECT value FROM key_value_state WHERE namespace=? AND key=?",
);
const kv = (namespace, key) => {
  const row = read.get(namespace, key);
  return row ? JSON.parse(row.value) : null;
};
const runId = Date.now().toString(36);
const identities = ["pds1", "pds2", "disposable", "protocol"].map(
  (name, index) => ({
    email: `spike-${runId}-${name}@example.com`,
    handle: `web-${randomUUID().replaceAll("-", "").slice(0, 14)}.entryway.atmosbox.test`,
    pdsId: index === 1 ? "pds2" : "pds1",
  }),
);
let context;
let page;

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ ignoreHTTPSErrors: false });
  page = await context.newPage();
  mkdirSync("artifacts", { recursive: true });
});
// eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture parameter.
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus && page && !page.isClosed()) {
    await info.attach("browser-page", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await info.attach("page-url", {
      body: Buffer.from(page.url()),
      contentType: "text/plain",
    });
  }
});
test.afterAll(async () => {
  writeFileSync(
    "artifacts/browser-accounts.json",
    JSON.stringify(
      identities.slice(0, 2).filter((x) => x.did),
      null,
      2,
    ) + "\n",
  );
  mailbox.close();
  await context?.close();
});

async function begin({
  client = "primary",
  identifier = config.issuer,
  prompt,
} = {}) {
  const url = new URL("/client/login", config.clientUrl);
  url.searchParams.set("identifier", identifier);
  url.searchParams.set("client", client);
  if (prompt) url.searchParams.set("prompt", prompt);
  await page.goto(url.href);
}
const consent = (did) =>
  page
    .locator('form[action="/auth/consent"]')
    .filter({ has: page.locator(`input[name="did"][value="${did}"]`) });
async function completeConsent(did) {
  await consent(did)
    .getByRole("button", { name: "Authorize", exact: true })
    .click();
  await expect(page.getByTestId("signed-in-did")).toHaveText(did);
}
const chooserRow = (did) =>
  page.locator(
    `form[action="/auth/remembered-login"] button[name="did"][value="${did}"]`,
  );
async function session(client = "primary") {
  const response = await page.request.get(
    `${config.clientUrl}/client/session?client=${client}`,
  );
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}
async function postClient(path, body = {}, client = "primary") {
  const current = await session(client);
  return page.request.post(`${config.clientUrl}${path}`, {
    data: { ...body, client },
    headers: { origin: config.clientUrl, "x-csrf-token": current.csrf },
  });
}
let grantNonce;
async function rawGrant(dpopJwk, parameters) {
  const url = `${config.issuer}/oauth/token`;
  const clientId = `${config.clientUrl}/client-metadata.json`;
  const clientJwk = kv("client:keys", "primary");
  const clientKey = await importJWK(clientJwk, "ES256");
  const algorithm =
    dpopJwk.alg ??
    (dpopJwk.crv === "P-256"
      ? "ES256"
      : dpopJwk.crv === "secp256k1"
        ? "ES256K"
        : "RS256");
  const dpopKey = await importJWK(dpopJwk, algorithm);
  const publicDpop = await exportJWK(createPublicKey(dpopKey));
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({
      iss: clientId,
      sub: clientId,
      aud: config.issuer,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
    })
      .setProtectedHeader({ alg: "ES256", kid: clientJwk.kid, typ: "JWT" })
      .sign(clientKey);
    const proof = await new SignJWT({
      jti: randomUUID(),
      iat: now,
      htm: "POST",
      htu: url,
      ...(grantNonce ? { nonce: grantNonce } : {}),
    })
      .setProtectedHeader({ typ: "dpop+jwt", alg: algorithm, jwk: publicDpop })
      .sign(dpopKey);
    // Node fetch keeps test credentials out of the browser's captured traffic.
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: proof,
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
        ...parameters,
      }),
    });
    const body = await response.json();
    if (response.headers.has("dpop-nonce"))
      grantNonce = response.headers.get("dpop-nonce");
    if (body.error === "use_dpop_nonce" && attempt === 0) continue;
    return { status: response.status, body };
  }
  throw new Error("DPoP nonce negotiation did not complete");
}
async function captureCode(identity) {
  let callback;
  const pattern = `${config.issuer}/auth/consent`;
  const intercept = async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    expect(response.status()).toBe(303);
    callback = new URL(response.headers().location);
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<h1>Callback held for protocol validation</h1>",
    });
  };
  await page.route(pattern, intercept);
  try {
    await begin({ identifier: identity.handle, prompt: "consent" });
    await consent(identity.did)
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect.poll(() => Boolean(callback)).toBe(true);
  } finally {
    await page.unroute(pattern, intercept);
  }
  const state = kv(
    "client:primary:states",
    callback.searchParams.get("state"),
  )?.value;
  expect(typeof state?.verifier).toBe("string");
  return {
    state,
    parameters: {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code"),
      redirect_uri: `${config.clientUrl}/client/callback`,
    },
  };
}
async function signup(identity, { negativeOtp = false } = {}) {
  // The signup form always places an account on the registry default host
  // (the first configured one). An account on another host is created through
  // XRPC, and the browser then signs in to it and authorizes the client.
  const placedByForm = identity.pdsId === config.pds[0].id;
  if (!placedByForm) {
    const created = await createAccountOnHost(config, undefined, {
      email: identity.email,
      handle: identity.handle,
      pdsId: identity.pdsId,
    });
    identity.did = created.did;
  }
  if (negativeOtp) {
    await page.goto(`${config.clientUrl}/client`);
    await page
      .getByLabel("Handle, DID or authorization server")
      .fill(config.issuer);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  } else await begin(placedByForm ? { prompt: "create" } : {});
  // This browser may remember an earlier account, in which case the page opens
  // on the chooser alone; "Another account" leads to the email form.
  const anotherAccount = page.getByRole("button", { name: "Another account" });
  await expect(
    page.getByLabel("Email", { exact: true }).or(anotherAccount),
  ).toBeVisible();
  if (await anotherAccount.isVisible()) await anotherAccount.click();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(identity.email);
  const since = Date.now();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Enter your code" }),
  ).toBeVisible();
  const { code: otp } = await waitForMailpitCode({
    recipient: identity.email,
    since,
  });
  if (negativeOtp) {
    // Each answer to the code is counted, so a refused page is seen to submit
    // nothing by itself once it re-renders.
    const verifications = [];
    const count = (response) => {
      if (
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/auth/verify"
      )
        verifications.push(response.status());
    };
    page.on("response", count);
    try {
      // The complete code submits the page by itself.
      await page
        .getByLabel("Sign-in code")
        .fill(otp === "00000000" ? "11111111" : "00000000");
      // The code page also holds the PAR heartbeat's alert region, empty until
      // the sign-in expires, so name the code's own error, between the boxes
      // and the button.
      await expect(
        page.locator('form[action="/auth/verify"] [role="alert"]'),
      ).toHaveText("Invalid or expired code. Please try again.");
      expect(verifications).toEqual([400]);
    } finally {
      page.off("response", count);
    }
  }
  await page.getByLabel("Sign-in code").fill(otp);
  if (placedByForm)
    await expect(
      page.getByRole("heading", { name: "Choose your handle" }),
    ).toBeVisible();
  if (negativeOtp) {
    // The signup page also carries the random-handle form with its own copy.
    const signupForm = page.locator('form[action="/auth/account"]');
    const flow = await signupForm.locator('input[name="flow"]').inputValue();
    const csrf = await signupForm.locator('input[name="csrf"]').inputValue();
    const replay = await page.request.post(`${config.issuer}/auth/verify`, {
      form: { flow, csrf, otp },
      headers: { origin: config.issuer },
    });
    expect(replay.status()).toBe(400);
  }
  if (placedByForm) {
    await page.getByLabel("Handle", { exact: true }).fill(identity.handle);
    await page.getByRole("button", { name: "Create", exact: true }).click();
  }
  await expect(
    page.getByRole("heading", { name: "Authorize", exact: true }),
  ).toBeVisible();
  const consented = await page.locator('input[name="did"]').inputValue();
  if (placedByForm) identity.did = consented;
  else expect(consented).toBe(identity.did);
  await completeConsent(identity.did);
  const current = await session();
  expect(current.did).toBe(identity.did);
  expect(current.session.handle).toBe(identity.handle);
  const pds = config.pds.find((p) => p.id === identity.pdsId);
  // The client library's TokenInfo normalizes its resource audience to the
  // resolved PDS URL. The underlying signed JWT separately carries the PDS DID.
  expect(new URL(current.tokenInfo.aud).href).toBe(new URL(pds.url).href);
  expect(current.session.active).toBe(true);
  const record = await postClient("/client/write", {
    text: `Validated ${identity.pdsId} OAuth write`,
  });
  expect(record.ok(), await record.text()).toBeTruthy();
  expect((await record.json()).uri).toContain(
    `at://${identity.did}/org.hypercerts.spike.note/`,
  );
  const refresh = await postClient("/client/refresh");
  expect(refresh.ok(), await refresh.text()).toBeTruthy();
  expect((await refresh.json()).did).toBe(identity.did);
}

test("email OTP onboarding, invalid code, replay, real PDS1 write and OAuth refresh", async () => {
  await signup(identities[0], { negativeOtp: true });
  await page.screenshot({
    path: "artifacts/browser-pds1-login.png",
    fullPage: true,
  });
});

test("second stock PDS onboarding and independent resource audience", async () => {
  await signup(identities[1]);
  await page.screenshot({
    path: "artifacts/browser-pds2-login.png",
    fullPage: true,
  });
});

test("existing device session reuses login across two real OAuth clients", async () => {
  const alice = identities[0];
  const since = Date.now();
  await begin({ identifier: alice.handle });
  await expect(page.getByTestId("signed-in-did")).toHaveText(alice.did);
  await begin({ identifier: alice.handle, client: "secondary" });
  await expect(consent(alice.did)).toBeVisible();
  await completeConsent(alice.did);
  expect((await session("secondary")).did).toBe(alice.did);
  await expect(
    waitForMailpitCode({ recipient: alice.email, since, timeoutMs: 2_000 }),
  ).rejects.toThrow(NoMailpitMessageError);
});

test("an email hint for a remembered account goes straight to consent for a new client without a code", async () => {
  // This browser remembers bob from signup and the untrusted client has never
  // been approved: like a stock PDS, Entryway selects the remembered session and
  // shows consent instead of sending a code.
  const bob = identities[1];
  const since = Date.now();
  const url = new URL("/client/login", config.clientUrl);
  url.searchParams.set("identifier", config.issuer);
  url.searchParams.set("email", bob.email);
  url.searchParams.set("client", "untrusted");
  await page.goto(url.href);
  await expect(
    page.getByRole("heading", { name: "Authorize", exact: true }),
  ).toBeVisible();
  await completeConsent(bob.did);
  expect((await session("untrusted")).did).toBe(bob.did);
  await expect(
    waitForMailpitCode({ recipient: bob.email, since, timeoutMs: 2_000 }),
  ).rejects.toThrow(NoMailpitMessageError);
});

test("a returning account that approved a client still sees consent after a code sign-in", async ({
  browser,
}) => {
  // alice approved the secondary client above. A browser that remembers nobody
  // goes straight to the code step for her handle, and then shows consent as a
  // stock PDS does after sign-in; the consent form's redirect reaches the client.
  const alice = identities[0];
  const fresh = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const hinted = await fresh.newPage();
    const url = new URL("/client/login", config.clientUrl);
    url.searchParams.set("identifier", alice.handle);
    url.searchParams.set("client", "secondary");
    const since = Date.now();
    await hinted.goto(url.href);
    await expect(
      hinted.getByRole("heading", { name: "Enter your code" }),
    ).toBeVisible();
    const html = await hinted.content();
    expect(html).not.toContain(alice.email);
    expect(html).not.toContain(alice.email.split("@")[0]);
    const { code } = await waitForMailpitCode({
      recipient: alice.email,
      since,
    });
    // The complete code submits the page by itself.
    await hinted.getByLabel("Sign-in code").fill(code);
    const approval = hinted.locator('form[action="/auth/consent"]').filter({
      has: hinted.locator(`input[name="did"][value="${alice.did}"]`),
    });
    await approval
      .getByRole("button", { name: "Authorize", exact: true })
      .click();
    await expect(hinted.getByTestId("signed-in-did")).toHaveText(alice.did);
    expect(new URL(hinted.url()).origin).toBe(new URL(config.clientUrl).origin);
  } finally {
    await fresh.close();
  }
});

test("multiple accounts can be selected without sharing entryway cookies with PDSs", async () => {
  // select_account offers every remembered account as its own row, alone.
  await begin({ prompt: "select_account" });
  await expect(
    page.getByRole("heading", { name: "Continue with an existing account" }),
  ).toBeVisible();
  for (const identity of identities.slice(0, 2))
    await expect(chooserRow(identity.did)).toHaveAccessibleName(
      `Sign in as @${identity.handle}`,
    );
  await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);
  await expect(page.locator('form[action="/auth/consent"]')).toHaveCount(0);
  await page.screenshot({
    path: "artifacts/browser-multiple-accounts.png",
    fullPage: true,
  });
  // Bob already holds every scope for this trusted client, so his choice
  // signs him straight in.
  await chooserRow(identities[1].did).click();
  await expect(page.getByTestId("signed-in-did")).toHaveText(identities[1].did);
  const cookies = await context.cookies();
  const providerCookies = cookies.filter((c) =>
    ["dev-id", "ses-id"].includes(c.name),
  );
  expect(providerCookies.length).toBe(2);
  for (const cookie of providerCookies) {
    expect(cookie.domain).toBe("entryway.atmosbox.test");
    expect(cookie.secure).toBe(true);
    expect(cookie.httpOnly).toBe(true);
  }
});

test("consent can be denied and the callback preserves an existing client session", async () => {
  await begin({
    identifier: identities[0].handle,
    client: "secondary",
    prompt: "consent",
  });
  await consent(identities[0].did)
    .getByRole("button", { name: "Deny access" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Application request failed" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    /denied|declined|access_denied/i,
  );
  expect((await session("secondary")).did).toBe(identities[0].did);
});

test("CSRF, hostile Origin and unvalidated callback parameters are rejected", async () => {
  await page.goto(`${config.issuer}/login`);
  const flow = await page.locator('input[name="flow"]').inputValue();
  const csrf = await page.locator('input[name="csrf"]').inputValue();
  const since = Date.now();
  const wrongToken = await page.request.post(`${config.issuer}/auth/email`, {
    form: { flow, csrf: "wrong", email: "not-sent@example.com" },
    headers: { origin: config.issuer },
  });
  expect(wrongToken.status()).toBe(400);
  const wrongOrigin = await page.request.post(`${config.issuer}/auth/email`, {
    form: { flow, csrf, email: "not-sent@example.com" },
    headers: { origin: "https://attacker.example" },
  });
  expect(wrongOrigin.status()).toBe(400);
  await expect(
    waitForMailpitCode({
      recipient: "not-sent@example.com",
      since,
      timeoutMs: 2_000,
    }),
  ).rejects.toThrow(NoMailpitMessageError);
  const unpushed = await page.request.get(
    `${config.issuer}/oauth/authorize?client_id=https://attacker.example/client.json&redirect_uri=https://attacker.example/callback`,
    { maxRedirects: 0 },
  );
  expect(unpushed.status()).toBe(400);
  expect(unpushed.headers().location).toBeUndefined();
});

test("email codes stop accepting guesses and sending is rate limited", async () => {
  await page.goto(`${config.issuer}/login`);
  const flow = await page.locator('input[name="flow"]').inputValue();
  const csrf = await page.locator('input[name="csrf"]').inputValue();
  const email = `locked-${runId}@example.com`;
  const send = () =>
    page.request.post(`${config.issuer}/auth/email`, {
      form: { flow, csrf, email },
      headers: { origin: config.issuer },
    });
  const since = Date.now();
  expect((await send()).status()).toBe(200);
  const { code: otp } = await waitForMailpitCode({ recipient: email, since });
  const wrong = otp === "00000000" ? "11111111" : "00000000";
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await page.request.post(`${config.issuer}/auth/verify`, {
      form: { flow, csrf, otp: wrong },
      headers: { origin: config.issuer },
    });
    expect(response.status()).toBe(400);
  }
  const exhausted = await page.request.post(`${config.issuer}/auth/verify`, {
    form: { flow, csrf, otp },
    headers: { origin: config.issuer },
  });
  expect(exhausted.status()).toBe(400);
  expect(
    mailbox.prepare("SELECT id FROM user WHERE email=?").get(email),
  ).toBeUndefined();
  expect((await send()).status()).toBe(429);
  await page.waitForTimeout(5_100);
  for (let attempt = 1; attempt < 5; attempt++) {
    expect((await send()).status()).toBe(200);
    if (attempt < 4) await page.waitForTimeout(5_100);
  }
  await page.waitForTimeout(5_100);
  expect((await send()).status()).toBe(429);
});

test("real token endpoint enforces PKCE and revokes code and refresh replay families", async () => {
  const identity = identities[3];
  await signup(identity);
  const saved = kv("client:primary:sessions", identity.did);
  const rotate = await rawGrant(saved.dpopJwk, {
    grant_type: "refresh_token",
    refresh_token: saved.tokenSet.refresh_token,
  });
  expect(rotate.status).toBe(200);
  const replay = await rawGrant(saved.dpopJwk, {
    grant_type: "refresh_token",
    refresh_token: saved.tokenSet.refresh_token,
  });
  expect(replay.status).toBe(400);
  expect(replay.body.error).toBe("invalid_grant");
  expect(replay.body.error_description).toMatch(/replayed/i);
  const family = await rawGrant(saved.dpopJwk, {
    grant_type: "refresh_token",
    refresh_token: rotate.body.refresh_token,
  });
  expect(family.status).toBe(400);
  expect(family.body.error).toBe("invalid_grant");
  for (const verifier of [undefined, "x".repeat(43)]) {
    const code = await captureCode(identity);
    const invalid = await rawGrant(code.state.dpopJwk, {
      ...code.parameters,
      ...(verifier ? { code_verifier: verifier } : {}),
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe("invalid_grant");
    expect(invalid.body.error_description).toMatch(/code_verifier/i);
  }
  const code = await captureCode(identity);
  const valid = await rawGrant(code.state.dpopJwk, {
    ...code.parameters,
    code_verifier: code.state.verifier,
  });
  expect(valid.status).toBe(200);
  const codeReplay = await rawGrant(code.state.dpopJwk, {
    ...code.parameters,
    code_verifier: code.state.verifier,
  });
  expect(codeReplay.status).toBe(400);
  expect(codeReplay.body.error).toBe("invalid_grant");
  const revoked = await rawGrant(code.state.dpopJwk, {
    grant_type: "refresh_token",
    refresh_token: valid.body.refresh_token,
  });
  expect(revoked.status).toBe(400);
  expect(revoked.body.error).toBe("invalid_grant");
});

test("handle update, deactivate, reactivate, revoke and delete use a disposable account", async () => {
  const disposable = identities[2];
  await signup(disposable);
  await page.goto(`${config.issuer}/account`);
  await openAccountView(page, "Account");
  await openAccountSection(page, "Handle");
  await expect(page.locator("#handle")).toContainText("Use a domain you own");
  await expect(page.locator("#handle")).toContainText(`did=${disposable.did}`);
  const updated = `new-${randomUUID().replaceAll("-", "").slice(0, 14)}.entryway.atmosbox.test`;
  await page.getByLabel("New handle").fill(updated);
  await page.getByRole("button", { name: "Update handle" }).click();
  await expect(page.locator("#handle")).toBeVisible();
  await expect(page.locator("#handle")).toContainText(
    `Current handle: ${updated}`,
  );
  const returnUrl = new URL(page.url());
  expect(returnUrl.searchParams.get("did")).toBe(disposable.did);
  expect(returnUrl.searchParams.get("view")).toBe("account");
  expect(returnUrl.hash).toBe("#handle");
  disposable.handle = updated;
  const handleResponse = await page.request.get(
    `https://${updated}/.well-known/atproto-did`,
  );
  expect(await handleResponse.text()).toBe(disposable.did);
  const didDocument = await (
    await fetch(`${config.plcUrl}/${disposable.did}`)
  ).json();
  expect(didDocument.alsoKnownAs).toContain(`at://${updated}`);
  await begin({ identifier: updated });
  await expect(
    page.getByRole("heading", { name: "Application request failed" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "Failed to resolve identity",
  );
  // The second client has never resolved this DID: its fresh lookup proves
  // the new handle works once the stale primary-client cache is absent.
  await begin({ identifier: updated, client: "secondary" });
  await completeConsent(disposable.did);
  expect((await session("secondary")).session.handle).toBe(updated);
  await page.goto(`${config.issuer}/account`);
  await openAccountView(page, "Account");
  await openAccountSection(page, "Account status and deletion");
  await page
    .getByRole("link", { name: "Deactivate account", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Deactivate account", exact: true })
    .click();
  await expect(page.locator("main")).toContainText("Status: deactivated");
  const blocked = await page.request.get(
    `${config.clientUrl}/client/session?client=primary`,
  );
  // getSession intentionally remains available so clients can display account
  // status. Repository mutation must be denied while deactivated.
  expect(blocked.ok()).toBe(true);
  expect((await blocked.json()).session.active).toBe(false);
  expect(
    (
      await postClient("/client/write", { text: "Must fail while deactivated" })
    ).ok(),
  ).toBe(false);
  await page
    .getByRole("link", { name: "Reactivate account", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Reactivate account", exact: true })
    .click();
  await expect(page.locator("main")).toContainText("Status: active");
  // A client's cached DID document may still advertise the old handle just
  // after a rename. Issuer discovery and account selection avoid that cache.
  await begin({ prompt: "select_account" });
  await chooserRow(disposable.did).click();
  // Deactivating withdrew the client's earlier approval, so consent is shown
  // again; the client is not signed in on the strength of the old grant.
  await completeConsent(disposable.did);
  await expect(page.getByTestId("signed-in-did")).toHaveText(disposable.did);
  expect((await session()).session.handle).toBe(updated);
  const current = await session();
  await page.goto(`${config.issuer}/account`);
  await openAccountView(page, "Apps");
  await page.getByRole("button", { name: "Revoke all app sessions" }).click();
  const revoked = await page.request.post(
    `${config.clientUrl}/client/refresh`,
    {
      data: { client: "primary" },
      headers: { origin: config.clientUrl, "x-csrf-token": current.csrf },
    },
  );
  expect(revoked.ok()).toBe(false);
  await openAccountView(page, "Account");
  await openAccountSection(page, "Account status and deletion");
  // Deleting later asks for a mailed code before it deactivates anything.
  const scheduleSince = Date.now();
  await page.getByLabel("Delete the account in").selectOption("30");
  await page
    .getByLabel("Type your handle to schedule the deletion")
    .fill(updated);
  await page
    .getByRole("button", { name: "Schedule deletion", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Confirm scheduled deletion" }),
  ).toBeVisible();
  const scheduleMail = await waitForMailpitCode({
    recipient: disposable.email,
    since: scheduleSince,
  });
  await page
    .getByLabel("Deletion code")
    .fill(scheduleMail.code === "00000000" ? "11111111" : "00000000");
  await page
    .getByRole("button", { name: "Schedule deletion", exact: true })
    .click();
  await expect(page.locator("#deletion-error")).toBeVisible();
  await page.getByLabel("Deletion code").fill(scheduleMail.code);
  await page
    .getByRole("button", { name: "Schedule deletion", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Deletion scheduled" }),
  ).toBeVisible();
  const scheduledFor = await page
    .locator("p", { hasText: "will be deleted after" })
    .locator("strong")
    .innerText();
  await page.getByRole("link", { name: "Open account settings" }).click();
  await openAccountSection(page, "Account status and deletion");
  await expect(page.locator("main")).toContainText("Status: deactivated");
  await expect(page.locator("#lifecycle")).toContainText(
    `This account will be deleted after ${scheduledFor}`,
  );
  await page
    .getByRole("link", { name: "Reactivate account", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Reactivate account", exact: true })
    .click();
  await expect(page.locator("main")).toContainText("Status: active");
  await expect(page.locator("main")).not.toContainText("will be deleted after");
  await openAccountSection(page, "Account status and deletion");
  await page
    .getByLabel("Type your handle to delete this test account")
    .fill(updated);
  const deletionSince = Date.now();
  await page.getByRole("button", { name: "Delete test account" }).click();
  await expect(
    page.getByRole("heading", { name: "Confirm account deletion" }),
  ).toBeVisible();
  const challengeSelector = page.locator(
    'form[action="/account/delete-confirm"] input[name="challengeId"]',
  );
  expect(await challengeSelector.count()).toBe(1);
  const challengeId = await challengeSelector.inputValue();
  expect(challengeId).toBeTruthy();
  const { code } = await waitForMailpitCode({
    recipient: disposable.email,
    since: deletionSince,
    excludeIds: [scheduleMail.messageId],
  });
  expect(await page.content()).not.toContain(`${challengeId}.${code}`);
  await page.getByLabel("Deletion code").fill(code);
  await page
    .getByRole("button", { name: "Permanently delete account", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Test account deleted" }),
  ).toBeVisible();
});
