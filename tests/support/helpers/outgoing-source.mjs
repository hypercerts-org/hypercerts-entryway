import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
  openAccountSection,
  openAccountView,
} from "../../browser/support/account-navigation.mjs";
import {
  call,
  errorName,
  json,
  pixel,
  snapshotPublicRepo,
} from "./incoming-journey.mjs";

export function responseBody(response) {
  assert.equal(response.status, 200);
  return json(response);
}

export function login(origin, did, password) {
  return call(origin, "com.atproto.server.createSession", {
    body: { identifier: did, password },
  });
}

export function post(text) {
  return {
    $type: "app.bsky.feed.post",
    text,
    createdAt: new Date().toISOString(),
  };
}

export function write(origin, did, token, rkey, value) {
  return call(origin, "com.atproto.repo.putRecord", {
    token,
    body: { repo: did, collection: value.$type, rkey, record: value },
  });
}

export function recordReceipt(did, rkey, value, response) {
  const { uri, cid } = responseBody(response);
  assert.equal(uri, `at://${did}/${value.$type}/${rkey}`);
  assert.ok(typeof cid === "string" && cid.length > 0);
  return { uri, cid, value };
}

export async function repoStatus(origin, did) {
  const response = await call(origin, "com.atproto.sync.getRepoStatus", {
    params: { did },
  });
  if (response.status !== 200) {
    if (response.status === 400 && errorName(response) === "RepoNotFound")
      return "not-found";
    return `http-${response.status}`;
  }
  const report = json(response);
  assert.equal(report.did, did);
  if (report.active === true) return "active";
  if (report.active === false && report.status === "deactivated")
    return "deactivated";
  return "not-active";
}

export async function signupOutwardSource(issuer, sourcePassword) {
  const { createAccount } = await import("./browser-oauth.mjs");
  // Keep browser calls out of Playwright report steps; errors may contain a
  // rendered mailbox/OTP or credentials. Use the configured sandbox CA.
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Fail fast: without a default, a missing control waits for the whole
    // 900-second journey and spends the one-shot sandbox.
    page.setDefaultTimeout(30_000);
    const identity = await createAccount(page, "outward-source");
    // The console opens on Home; the password link lives in the Account view.
    await openAccountView(page, "Account");
    await openAccountSection(page, "Account password");
    await page.getByRole("link", { name: "Set account password" }).click();
    const form = page.locator('form[action="/account/password-set"]');
    await form.getByLabel("New account password").evaluate((input, value) => {
      input.value = value;
    }, sourcePassword);
    const [submitted] = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.url() === new URL("/account/password-set", issuer).href &&
          candidate.request().method() === "POST",
      ),
      form.getByRole("button").click(),
    ]);
    assert.equal(submitted.status(), 200);
    await page
      .getByRole("heading", { name: "Account password updated" })
      .waitFor();
    return identity;
  } finally {
    await browser.close();
  }
}

export async function seedOutwardSource({
  source,
  did,
  sourcePassword,
  sourceEmail,
}) {
  const sourceSession = responseBody(await login(source, did, sourcePassword));
  assert.ok(
    sourceSession.did === did &&
      sourceSession.email === sourceEmail &&
      sourceSession.active === true,
  );
  assert.ok(sourceSession.accessJwt && sourceSession.refreshJwt);
  assert.equal(await repoStatus(source, did), "active");
  const token = sourceSession.accessJwt;
  const { blob } = responseBody(
    await call(source, "com.atproto.repo.uploadBlob", {
      token,
      bytes: pixel,
      type: "image/png",
    }),
  );
  assert.ok(blob.mimeType === "image/png" && blob.size === pixel.length);
  assert.ok(typeof blob.ref.$link === "string" && blob.ref.$link.length > 0);
  const profile = {
    $type: "app.bsky.actor.profile",
    displayName: "Outward migration",
    avatar: blob,
  };
  const second = post("Independent seed record");
  const records = [];
  for (const [rkey, value] of [
    ["self", profile],
    ["3mznesxxhic2e", second],
  ])
    records.push(
      recordReceipt(
        did,
        rkey,
        value,
        await write(source, did, token, rkey, value),
      ),
    );
  const inventory = {
    records,
    blobs: [{ cid: blob.ref.$link, bytes: pixel }],
  };
  assert.deepEqual(await snapshotPublicRepo(source, did), inventory);
  return { sourceSession, inventory };
}
