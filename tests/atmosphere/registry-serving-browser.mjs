import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import { openRegistryCli } from "../support/registry-cli.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";

const config = JSON.parse(await readFile("/config/bootstrap.json", "utf8"));
validateRegistryOrigin(config.issuer);
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  ignoreHTTPSErrors: false,
  extraHTTPHeaders: { "x-bootstrap-node": "bootstrap-a" },
});
const page = await context.newPage();
try {
  const email = `registry-${randomUUID()}@example.test`;
  const handle = `reg-${randomUUID().replaceAll("-", "").slice(0, 12)}.entryway.atmosbox.test`;
  await page.goto(new URL("/login", config.issuer).href);
  await page.getByLabel("Email", { exact: true }).fill(email);
  const since = Date.now();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("heading", { name: "Enter your code" }).waitFor();
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await page.getByLabel("Sign-in code").evaluate((input, value) => {
    input.value = value;
  }, code);
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page
    .getByRole("heading", { name: "Choose your handle", exact: true })
    .waitFor();
  await page.getByLabel("Handle", { exact: true }).fill(handle);
  // The form has no host choice; pds-serving is the only enrolled host.
  assert.equal(await page.getByLabel("Personal data server").count(), 0);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page
    .getByRole("heading", { name: "Home", exact: true })
    .waitFor({ timeout: 30000 });
  const did = await page.getByTestId("account-did").textContent();
  assert.match(did, /^did:plc:/);
  // Exercise serving-authority enrollment after a real completed signup.
  const configured = JSON.parse(
    await readFile("/config/outbound-pds1.json", "utf8"),
  );
  const second = configured.pds.find((item) => item.id === "pds2");
  assert.ok(second);
  const authorization = adminAuthorization(config.adminPassword);
  const admin = async (path, body) => {
    const response = await registryRequest(config.issuer, path, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        "x-bootstrap-node": "bootstrap-b",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    return { status: response.status, body: await response.json() };
  };
  const candidate = "/admin/pds-registry/hosts/pds-second";
  assert.equal(
    (
      await admin("/admin/pds-registry/hosts", {
        host: {
          hostId: "pds-second",
          serviceDid: second.did,
          publicUrl: second.url,
          internalUrl: second.url,
          order: 2,
        },
        credentials: {
          outboundPassword: second.adminPassword,
          inboundToken: second.callbackToken,
        },
        expectedRevision: 0,
        idempotencyKey: "second-stage",
      })
    ).status,
    200,
  );
  const check = await admin(`${candidate}/check`, { expectedRevision: 1 });
  assert.equal(check.status, 200);
  assert.equal(check.body.outbound.last.reason, "ok");
  const attestation = await admin(`${candidate}/attest`, {
    revision: 1,
    receiptId: check.body.outbound.last.receiptId,
    idempotencyKey: "second-attest",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  assert.equal(attestation.status, 200);
  assert.equal(
    (
      await admin(`${candidate}/associate`, {
        revision: 1,
        attestationId: attestation.body.attestationId,
        idempotencyKey: "second-associate",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await admin(`${candidate}/lifecycle`, {
        command: "retire",
        revision: 1,
        expectedLifecycleVersion: 0,
        commandKey: "second-retire",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await admin("/admin/pds-registry/hosts/pds-serving/lifecycle", {
        command: "retire",
        revision: 1,
        expectedLifecycleVersion: 1,
        commandKey: "referenced-retire",
      })
    ).status,
    409,
  );
  const proof = spawnSync(
    process.execPath,
    ["tests/atmosphere/registry-signup-references.mjs"],
    { encoding: "utf8", timeout: 30000, env: process.env },
  );
  assert.equal(proof.status, 0, "Signup reference adversarial checks failed");
  const cli = await openRegistryCli({
    issuer: config.issuer,
    adminPassword: config.adminPassword,
  });
  try {
    const drained = await cli.run("lifecycle", {
      host: "pds-serving",
      body: {
        command: "drain",
        revision: 1,
        expectedLifecycleVersion: 1,
        commandKey: "drain",
      },
    });
    assert.equal(drained.lifecycle, "draining");
  } finally {
    await cli.close();
  }
  await context.setExtraHTTPHeaders({ "x-bootstrap-node": "bootstrap-b" });
  await page.reload();
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  assert.equal(await page.getByTestId("account-did").textContent(), did);
  // The node-selection header is an ingress test control, not an OAuth client header.
  await context.setExtraHTTPHeaders({});
  await page.goto("https://browser.atmosbox.internal");
  await page.getByLabel("Handle", { exact: true }).fill(handle);
  await page.getByRole("button", { name: "Continue" }).click();
  const consent = page.locator('form[action="/auth/consent"]').filter({
    has: page.locator(`input[name="did"][value="${did}"]`),
  });
  await consent.getByRole("button", { name: "Authorize", exact: true }).click();
  await page
    .locator("#verified-did")
    .getByText(did)
    .waitFor({ timeout: 30000 });
  assert.equal(await page.locator("#issuer").textContent(), config.issuer);
  const post = `registry-${randomUUID()}`;
  await page.getByLabel("Post").fill(post);
  await page.getByRole("button", { name: "Create post" }).click();
  const recordLink = page.getByRole("link", {
    name: "View the record on this PDS",
  });
  await recordLink.waitFor({ timeout: 15000 });
  const recordUrl = new URL(await recordLink.getAttribute("href"));
  assert.equal(recordUrl.searchParams.get("repo"), did);
  const recordResponse = await page.request.get(recordUrl.href);
  assert.equal(recordResponse.ok(), true);
  assert.equal((await recordResponse.json()).value.text, post);
  console.log(
    "registry browser: OTP signup, cross-node access and OAuth post after drain passed",
  );
} finally {
  await context.close();
  await browser.close();
}
