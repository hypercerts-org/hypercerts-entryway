import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { readManagedReturnProjection } from "../support/managed-return-projection.mjs";
import { observeManagedReturnDisconnect } from "../support/managed-return-browser-cut.mjs";
import { fillManagedReturnSecret } from "../support/managed-return-secret-input.mjs";
import { createHash, randomUUID } from "node:crypto";
import { verifyRepoCar } from "@atproto/repo";
import {
  formatDidKey,
  multibaseToBytes,
  SECP256K1_JWT_ALG,
  P256_JWT_ALG,
} from "@atproto/crypto";
import {
  openAccountSection,
  openAccountView,
} from "./support/account-navigation.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";

const config = await readSandboxConfig();
const hosts = ["pds1", "pds2", "pds-history-c"].map((id) =>
  config.pds.find((host) => host.id === id),
);
const phase = process.env.TRANSFER_HISTORY_PHASE;
const run = process.env.TRANSFER_HISTORY_RUN;
const form = (page, action) =>
  page.locator(`form[action="/account/${action}"]`);
const receipt = (shape) =>
  `/app/artifacts/transfer-history-${run}-${shape}.json`;

async function signIn(page, email, create, handle, pending = false) {
  await page.goto(`${config.issuer}/login`);
  await page.getByLabel("Email address", { exact: true }).fill(email);
  const since = Date.now();
  await page.getByRole("button", { name: "Send sign-in code" }).click();
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await page.getByLabel("Sign-in code").evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, code);
  await page.getByRole("button", { name: "Verify code" }).click();
  if (create) {
    await page.getByLabel("Handle", { exact: true }).fill(handle);
    await page.getByLabel("Personal data server").selectOption(hosts[0].id);
    const creation = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.includes("account"),
    );
    await page
      .getByRole("button", { name: "Create account", exact: true })
      .click();
    console.log(`transfer-history signup-status=${(await creation).status()}`);
    const alert = page.getByRole("alert");
    if (await alert.count())
      console.log(
        `transfer-history signup-alert=${(await alert.first().textContent()).replaceAll(email, "[email]").replaceAll(handle, "[handle]")}`,
      );
  }
  if (pending) {
    await expect(
      page.getByRole("heading", { name: "Account unavailable", exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Open account settings" }).click();
  }
  await expect(
    page.getByRole("heading", { name: "Home", exact: true }),
  ).toBeVisible();
  await openAccountView(page, "Account");
  await openAccountSection(page, "Email and identity");
}
async function verifyPlacement(page, did, host) {
  await expect(page.getByTestId("account-did")).toHaveText(did);
  await expect(page.locator("#identity")).toContainText(host.url);
  const response = await page.request.get(`${config.plcUrl}/${did}`);
  expect(response.ok()).toBeTruthy();
  const document = await response.json();
  expect(
    document.service.some((service) => service.serviceEndpoint === host.url),
  ).toBeTruthy();
}
async function move(page, email, did, host) {
  await openAccountView(page, "Account");
  await openAccountSection(page, "Data server");
  await form(page, "migration-request")
    .getByLabel("Destination data server")
    .selectOption(host.id);
  const since = Date.now();
  await form(page, "migration-request").getByRole("button").click();
  await expect(
    page.getByRole("heading", { name: "Confirm data server migration" }),
  ).toBeVisible();
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await page.getByLabel("Migration code").evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, code);
  const confirmation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/account/migration-confirm" &&
      response.request().method() === "POST",
  );
  await form(page, "migration-confirm").getByRole("button").click();
  expect((await confirmation).status(), `migration to ${host.id}`).toBe(200);
  await expect(
    page.getByRole("heading", { name: "Data server migration complete" }),
  ).toBeVisible();
  await signIn(page, email, false);
  await verifyPlacement(page, did, host);
  const status = await page.request.post(
    `${config.issuer}/xrpc/org.hypercerts.entryway.migration.getStatus`,
    {
      headers: { origin: config.issuer },
      data: {
        did,
        csrf: await page.locator('input[name="csrf"]').first().inputValue(),
      },
    },
  );
  expect(
    status.ok(),
    `migration status HTTP ${status.status()} error=${(await status.json()).error}`,
  ).toBeTruthy();
  const operation = await status.json();
  expect(operation).toMatchObject({
    did,
    phase: "complete",
    targetPdsId: host.id,
  });
  expect(operation.id).toBeTruthy();
  return operation;
}
// `staleBlobs` names blobs of records deleted elsewhere. Stock importRepo
// deletes such a record but leaves its record_blob row, so a retained host may
// still list the blob; the repository records stay exact either way.
async function verifyInventory(page, did, host, fixtures, staleBlobs = []) {
  const exported = await page.request.get(
    `${host.url}/xrpc/com.atproto.sync.getRepo`,
    { params: { did } },
  );
  expect(exported.ok()).toBeTruthy();
  const identity = await page.request.get(`${config.plcUrl}/${did}`);
  expect(identity.ok()).toBeTruthy();
  const document = await identity.json();
  expect(document.id).toBe(did);
  const methods = document.verificationMethod.filter(
    (method) =>
      ["#atproto", `${did}#atproto`].includes(method.id) &&
      method.controller === did,
  );
  expect(methods).toHaveLength(1);
  const algorithms = {
    EcdsaSecp256k1VerificationKey2019: SECP256K1_JWT_ALG,
    EcdsaSecp256r1VerificationKey2019: P256_JWT_ALG,
  };
  const algorithm = algorithms[methods[0].type];
  expect(
    algorithm || methods[0].type === "Multikey",
    `verification key type ${methods[0].type}`,
  ).toBeTruthy();
  const key =
    methods[0].type === "Multikey"
      ? `did:key:${methods[0].publicKeyMultibase}`
      : formatDidKey(
          algorithm,
          multibaseToBytes(methods[0].publicKeyMultibase),
        );
  const verified = await verifyRepoCar(await exported.body(), did, key);
  const cids = [];
  const seen = new Set();
  let cursor;
  do {
    const blobs = await page.request.get(
      `${host.url}/xrpc/com.atproto.sync.listBlobs`,
      { params: { did, ...(cursor ? { cursor } : {}) } },
    );
    expect(blobs.ok()).toBeTruthy();
    const inventory = await blobs.json();
    cids.push(...inventory.cids);
    cursor = inventory.cursor;
    if (cursor) {
      expect(seen.has(cursor)).toBe(false);
      seen.add(cursor);
    }
  } while (cursor);
  expect(
    verified.creates
      .map((record) => ({
        uri: `at://${did}/${record.collection}/${record.rkey}`,
        cid: String(record.cid),
      }))
      .sort((a, b) => a.uri.localeCompare(b.uri)),
  ).toEqual(
    fixtures
      .map(({ uri, cid }) => ({ uri, cid }))
      .sort((a, b) => a.uri.localeCompare(b.uri)),
  );
  expect(cids.sort()).toEqual(
    [...fixtures.map((fixture) => fixture.blob), ...staleBlobs].sort(),
  );
  for (const fixture of fixtures) {
    const blob = await page.request.get(
      `${host.url}/xrpc/com.atproto.sync.getBlob`,
      { params: { did, cid: fixture.blob } },
    );
    expect(blob.ok()).toBeTruthy();
    expect(await blob.text()).toBe(fixture.bytes);
  }
  return { signingKey: key, repoCommit: String(verified.commit.cid) };
}

async function addBlobRecord(
  page,
  host,
  did,
  handle,
  bytes,
  progress = () => {},
) {
  progress("blob-apps-view");
  await openAccountView(page, "Apps");
  await page.getByRole("link", { name: "Create app password" }).click();
  await form(page, "app-password-create")
    .getByLabel("App password name")
    .fill(
      `transfer ${host.id} ${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`,
    );
  progress("blob-password-submit");
  await form(page, "app-password-create").getByRole("button").click();
  const password = await page.getByTestId("app-password").textContent();
  progress("blob-password-shown");
  const session = await page.request.post(
    `${host.url}/xrpc/com.atproto.server.createSession`,
    { data: { identifier: handle, password } },
  );
  expect(session.ok()).toBeTruthy();
  const auth = { authorization: `Bearer ${(await session.json()).accessJwt}` };
  const uploaded = await page.request.post(
    `${host.url}/xrpc/com.atproto.repo.uploadBlob`,
    { headers: { ...auth, "content-type": "text/plain" }, data: bytes },
  );
  expect(uploaded.ok()).toBeTruthy();
  progress("blob-uploaded");
  const { blob } = await uploaded.json();
  const created = await page.request.post(
    `${host.url}/xrpc/com.atproto.repo.createRecord`,
    {
      headers: auth,
      data: {
        repo: did,
        collection: "org.hypercerts.spike.note",
        validate: false,
        record: {
          $type: "org.hypercerts.spike.note",
          text: bytes,
          attachment: blob,
          createdAt: new Date().toISOString(),
        },
      },
    },
  );
  expect(created.ok()).toBeTruthy();
  progress("blob-record-created");
  await page.goto(`${config.issuer}/account`);
  const { uri, cid } = await created.json();
  return { uri, cid, blob: blob.ref.$link, bytes };
}

async function expectRepoActive(page, did, host, active) {
  const response = await page.request.get(
    `${host.url}/xrpc/com.atproto.sync.getRepoStatus`,
    { params: { did } },
  );
  expect(response.status(), `${host.id} repository status`).toBe(200);
  expect(await response.json()).toMatchObject(
    active ? { did, active } : { did, active, status: "deactivated" },
  );
}

async function plcAudit(page, did) {
  const response = await page.request.get(`${config.plcUrl}/${did}/log/audit`);
  expect(response.ok()).toBeTruthy();
  return await response.json();
}

for (const shape of ["empty", "populated", "retained-host-return"]) {
  test(`${shape} transfer history ${phase}`, async ({ page }) => {
    test.setTimeout(240000);
    expect(hosts.every(Boolean)).toBeTruthy();
    expect(new Set(hosts.map((host) => host.url)).size).toBe(3);
    for (const host of hosts) {
      const response = await page.request.get(
        `${host.url}/xrpc/com.atproto.server.describeServer`,
      );
      expect(response.ok()).toBeTruthy();
      expect((await response.json()).did).toBe(host.did);
    }
    const returning = shape === "retained-host-return";
    const [a, b, c] = hosts;
    const finalHost = returning ? a : c;
    if (phase === "after") {
      const saved = JSON.parse(readFileSync(receipt(shape), "utf8"));
      await signIn(page, saved.email, false);
      await verifyPlacement(page, saved.did, finalHost);
      const repo = await verifyInventory(
        page,
        saved.did,
        finalHost,
        saved.fixtures,
      );
      if (returning) {
        expect(repo).toEqual(saved.retainedReturn.returnedRepo);
        await expectRepoActive(page, saved.did, a, true);
        await expectRepoActive(page, saved.did, b, false);
        expect(await plcAudit(page, saved.did)).toEqual(
          saved.retainedReturn.audit,
        );
      }
      console.log(
        `transfer-history shape=${shape} restart-placement-and-inventory=verified`,
      );
      return;
    }
    const email = `transfer-${run}-${shape}@example.com`;
    const label = createHash("sha256")
      .update(`${run}-${shape}`)
      .digest("hex")
      .slice(0, 10);
    const handle = `move-${label}.entryway.atmosbox.test`;
    await signIn(page, email, true, handle);
    const did = await page.getByTestId("account-did").textContent();
    await verifyPlacement(page, did, a);
    const fixtures = [];
    if (shape !== "empty")
      fixtures.push(
        await addBlobRecord(
          page,
          a,
          did,
          handle,
          `transfer history ${run} ${shape} on A`,
        ),
      );
    const originalRepo = await verifyInventory(page, did, a, fixtures);
    const first = await move(page, email, did, b);
    await verifyInventory(page, did, b, fixtures);
    let retainedReturn;
    let second;
    if (returning) {
      await expectRepoActive(page, did, a, false);
      fixtures.push(
        await addBlobRecord(
          page,
          b,
          did,
          handle,
          `transfer history ${run} on B`,
        ),
      );
      const sourceRepo = await verifyInventory(page, did, b, fixtures);
      expect(sourceRepo.signingKey).not.toBe(originalRepo.signingKey);
      const beforeAudit = await plcAudit(page, did);
      const previous = beforeAudit.at(-1);
      expect(previous).toMatchObject({
        did,
        nullified: false,
        operation: { verificationMethods: { atproto: sourceRepo.signingKey } },
      });
      second = await move(page, email, did, a);
      const returnedRepo = await verifyInventory(page, did, a, fixtures);
      expect(returnedRepo.signingKey).toBe(originalRepo.signingKey);
      expect(returnedRepo.repoCommit).not.toBe(originalRepo.repoCommit);
      await expectRepoActive(page, did, a, true);
      await expectRepoActive(page, did, b, false);
      const audit = await plcAudit(page, did);
      expect(audit.slice(0, -1)).toEqual(beforeAudit);
      expect(audit.at(-1)).toMatchObject({
        did,
        nullified: false,
        operation: {
          prev: previous.cid,
          services: { atproto_pds: { endpoint: a.url } },
          verificationMethods: { atproto: originalRepo.signingKey },
        },
      });
      expect(audit.at(-1).operation.rotationKeys).toEqual(
        previous.operation.rotationKeys,
      );
      retainedReturn = { originalRepo, sourceRepo, returnedRepo, audit };
    } else {
      second = await move(page, email, did, c);
      await verifyInventory(page, did, c, fixtures);
    }
    expect(first.id).not.toBe(second.id);
    expect(first.sourcePdsId).toBe(a.id);
    expect(second.sourcePdsId).toBe(b.id);
    writeFileSync(
      receipt(shape),
      JSON.stringify({
        email,
        did,
        fixtures,
        operations: [first, second],
        retainedReturn,
      }),
    );
    console.log(
      `transfer-history shape=${shape} moves=complete distinct-operations=verified`,
    );
  });
}

// Bound each browser action so a missing control fails with Playwright's own
// locator detail before the controller's checkpoint expires.
if (process.env.MANAGED_RETURN_RESTART === "1")
  test.use({ actionTimeout: 30_000 });

// A controller owns the private directory and supplies the armed/restarted/final
// evidence; this test never manufactures recovery isolation or drain claims.
if (process.env.MANAGED_RETURN_RESTART === "1")
  test("managed return interrupted after PLC apply", async ({ page }) => {
    test.setTimeout(600000);
    const directory = process.env.MANAGED_RETURN_HANDOFF;
    expect(directory && isAbsolute(directory)).toBeTruthy();
    expect(run).toMatch(/^[a-z0-9-]+$/);
    expect(hosts.every(Boolean)).toBeTruthy();
    const [a, b, c] = hosts;
    const step = (name) => console.log(`managed-return step=${name}`);
    const marker = (name) => join(directory, `${name}.json`);
    const publish = async (name, value) => {
      const temporary = join(directory, `.browser-${randomUUID()}`);
      await writeFile(temporary, JSON.stringify(value), {
        mode: 0o600,
        flag: "wx",
      });
      try {
        await link(temporary, marker(name));
      } finally {
        await unlink(temporary);
      }
    };
    const wait = async (name) => {
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        try {
          return JSON.parse(await readFile(marker(name), "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        await delay(250);
      }
      throw new Error(`ManagedReturnMarkerTimeout:${name}`);
    };
    const email = `return-${run}@example.com`;
    const label = createHash("sha256")
      .update(`return-${run}`)
      .digest("hex")
      .slice(0, 10);
    const handle = `move-${label}.entryway.atmosbox.test`;
    await signIn(page, email, true, handle);
    step("signed-in");
    const did = await page.getByTestId("account-did").textContent();
    const kept = await addBlobRecord(
      page,
      a,
      did,
      handle,
      `retained original ${run}`,
    );
    const deleted = await addBlobRecord(
      page,
      a,
      did,
      handle,
      `delete away ${run}`,
    );
    const original = await verifyInventory(page, did, a, [kept, deleted]);
    step("original-inventory");
    const first = await move(page, email, did, b);
    step("moved-b");
    const second = await move(page, email, did, c);
    step("moved-c");
    expect(first.id).not.toBe(second.id);
    await openAccountView(page, "Apps");
    await page.getByRole("link", { name: "Create app password" }).click();
    await form(page, "app-password-create")
      .getByLabel("App password name")
      .fill(`return edits ${run}`);
    await form(page, "app-password-create").getByRole("button").click();
    const password = await page.getByTestId("app-password").textContent();
    step("app-password");
    // The one-time result page has no account navigation; return to Home as
    // addBlobRecord does before the next navigation.
    await page.goto(`${config.issuer}/account`);
    const session = await page.request.post(
      `${c.url}/xrpc/com.atproto.server.createSession`,
      { data: { identifier: handle, password } },
    );
    expect(session.ok()).toBeTruthy();
    step("session-c");
    const auth = {
      authorization: `Bearer ${(await session.json()).accessJwt}`,
    };
    const keyOf = (uri) => uri.split("/").at(-1);
    const get = await page.request.get(
      `${c.url}/xrpc/com.atproto.repo.getRecord`,
      {
        params: {
          repo: did,
          collection: "org.hypercerts.spike.note",
          rkey: keyOf(kept.uri),
        },
      },
    );
    expect(get.ok()).toBeTruthy();
    const existing = await get.json();
    step("got-record");
    const updated = await page.request.post(
      `${c.url}/xrpc/com.atproto.repo.putRecord`,
      {
        headers: auth,
        data: {
          repo: did,
          collection: "org.hypercerts.spike.note",
          rkey: keyOf(kept.uri),
          validate: false,
          record: { ...existing.value, text: `edited on C ${run}` },
        },
      },
    );
    expect(updated.ok()).toBeTruthy();
    kept.cid = (await updated.json()).cid;
    step("put-record");
    const removal = await page.request.post(
      `${c.url}/xrpc/com.atproto.repo.deleteRecord`,
      {
        headers: auth,
        data: {
          repo: did,
          collection: "org.hypercerts.spike.note",
          rkey: keyOf(deleted.uri),
        },
      },
    );
    expect(removal.ok()).toBeTruthy();
    step("deleted-record");
    const added = await addBlobRecord(
      page,
      c,
      did,
      handle,
      `added on C ${run}`,
      step,
    );
    const fixtures = [kept, added];
    step("added-blob");
    const source = await verifyInventory(page, did, c, fixtures);
    step("source-inventory");
    const beforeAudit = await plcAudit(page, did);
    const previous = beforeAudit.at(-1);
    expect(previous.operation.verificationMethods.atproto).toBe(
      source.signingKey,
    );
    await expectRepoActive(page, did, a, false);
    step("repo-inactive");
    await publish("ready", {
      did,
      predecessor: previous.cid,
      signingKey: original.signingKey,
      endpoint: new URL(a.url).origin,
    });
    const armed = await wait("armed");
    expect(armed).toMatchObject({
      did,
      predecessor: previous.cid,
      armed: true,
    });
    await openAccountView(page, "Account");
    await openAccountSection(page, "Data server");
    await form(page, "migration-request")
      .getByLabel("Destination data server")
      .selectOption(a.id);
    const since = Date.now();
    await form(page, "migration-request").getByRole("button").click();
    const { code } = await waitForMailpitCode({ recipient: email, since });
    await fillManagedReturnSecret(page.getByLabel("Migration code"), code);
    await observeManagedReturnDisconnect(page, config.issuer, () =>
      form(page, "migration-confirm").evaluate((element) =>
        element.requestSubmit(),
      ),
    );
    const restarted = await wait("restarted");
    expect(restarted).toMatchObject({
      did,
      predecessor: previous.cid,
      responseDrained: true,
      dispatcherStopped: true,
      sameNode: true,
      sendCount: 1,
      fixtureSendCount: 1,
    });
    expect(restarted.canonicalCid).toBe(restarted.operationCid);
    expect(restarted.before.operation).toMatchObject({
      did,
      sourcePdsId: c.id,
      targetPdsId: a.id,
      predecessor: previous.cid,
      plcOpCid: restarted.operationCid,
    });
    expect(restarted.before.authority.id).toBe(
      restarted.before.operation.authorityOperationId,
    );
    expect(restarted.before.transfer).toMatchObject({
      did,
      operation_id: restarted.before.operation.id,
      transfer_kind: "managed",
    });
    expect(restarted.before.placement).toMatchObject({
      operation_id: restarted.before.operation.authorityOperationId,
      host_id: a.id,
    });
    expect(restarted.after.authority.id).toBe(restarted.before.authority.id);
    expect(restarted.after.operation).toEqual(restarted.before.operation);
    expect(restarted.after.placement).toEqual(restarted.before.placement);
    expect(restarted.after.transfer).toEqual(restarted.before.transfer);
    expect(restarted.before.attemptCount).toBe(1);
    expect(restarted.after.attemptCount).toBe(1);
    expect(restarted.after.attempts[0]).toEqual(restarted.before.attempts[0]);
    const appliedAudit = await plcAudit(page, did);
    expect(appliedAudit.slice(0, -1)).toEqual(beforeAudit);
    expect(appliedAudit.at(-1).cid).toBe(restarted.operationCid);
    await signIn(page, email, false, undefined, true);
    await openAccountView(page, "Account");
    await openAccountSection(page, "Data server");
    await expect(
      page.getByRole("button", { name: "Waiting for operator recovery" }),
    ).toBeDisabled();
    const retryResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/account/migration-confirm" &&
        response.request().method() === "POST",
    );
    await form(page, "migration-confirm").evaluate((element) =>
      element.requestSubmit(),
    );
    expect((await retryResponse).status()).toBe(409);
    const headers = {
      authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
    };
    const status = await page.request.post(
      `${config.issuer}/_operations/status`,
      { headers, data: { resource: did } },
    );
    expect(status.status()).toBe(200);
    const pending = await status.json();
    expect(pending.status).toBe("recovery-required");
    const attempt = pending.attempt;
    expect(attempt.externalAttemptId).toBe(restarted.before.attempts[0].id);
    expect(attempt.operationId).toBe(
      restarted.before.operation.authorityOperationId,
    );
    expect(attempt.executionAttemptId).toBe(
      restarted.before.attempts[0].execution_attempt_id,
    );
    expect(attempt.method).toBe("plc.sendOperation");
    expect(attempt.target).toBe(restarted.before.attempts[0].target);
    expect(restarted.dispatcherIsolationReference).toBe(
      `managed-return:${run}:worker-stopped`,
    );
    expect(restarted.upstreamDrainReference).toBe(
      `managed-return:${run}:upstream-drained`,
    );
    const approved = await page.request.post(
      `${config.issuer}/_operations/recovery`,
      {
        headers,
        data: {
          operationId: attempt.operationId,
          externalAttemptId: attempt.externalAttemptId,
          executionAttemptId: attempt.executionAttemptId,
          target: attempt.target,
          action: "observe",
          dispatcherIsolationReference: restarted.dispatcherIsolationReference,
          upstreamDrainReference: restarted.upstreamDrainReference,
        },
      },
    );
    expect(approved.status()).toBe(200);
    expect((await approved.json()).pending).toBe(true);
    await page.goto(`${config.issuer}/account`);
    await openAccountView(page, "Account");
    await openAccountSection(page, "Data server");
    const resume = page.getByRole("button", {
      name: "Resume data server migration",
    });
    if (await resume.count()) await resume.click();
    const projection = () => {
      const db = new DatabaseSync(
        process.env.TEST_ACCOUNT_DATABASE_PATH ??
          "/entryway-data/account-authority.sqlite",
        { readOnly: true },
      );
      try {
        return readManagedReturnProjection(db, did);
      } finally {
        db.close();
      }
    };
    await expect
      .poll(() => projection().operation.phase, { timeout: 120000 })
      .toBe("complete");
    await signIn(page, email, false);
    const returned = await verifyInventory(page, did, a, fixtures, [
      deleted.blob,
    ]);
    expect(returned.signingKey).toBe(original.signingKey);
    expect(fixtures.some((fixture) => fixture.uri === deleted.uri)).toBe(false);
    await expectRepoActive(page, did, a, true);
    await expectRepoActive(page, did, c, false);
    const audit = await plcAudit(page, did);
    expect(audit.slice(0, -1)).toEqual(beforeAudit);
    expect(audit.at(-1)).toMatchObject({
      cid: restarted.operationCid,
      operation: {
        prev: previous.cid,
        verificationMethods: { atproto: original.signingKey },
        services: { atproto_pds: { endpoint: new URL(a.url).origin } },
      },
    });
    expect(audit.at(-1).operation.rotationKeys).toEqual(
      previous.operation.rotationKeys,
    );
    await publish("completed", {
      did,
      operationCid: restarted.operationCid,
      operationId: restarted.before.operation.id,
    });
    const final = await wait("final");
    expect(final).toMatchObject({
      did,
      sendCount: 1,
      fixtureSendCount: 1,
      canonicalCid: restarted.operationCid,
      custodyCid: restarted.operationCid,
    });
    expect(final.projection).toEqual(projection());
    expect(final.projection.operation.id).toBe(restarted.before.operation.id);
    expect(final.projection.operation.phase).toBe("complete");
    expect(final.projection.attemptCount).toBe(1);
    expect(final.projection.attempts[0].id).toBe(
      restarted.before.attempts[0].id,
    );
    expect(final.projection.transfer).toBeNull();
    expect(final.projection.account).toMatchObject({
      pds_id: a.id,
      status: "active",
    });
    expect(final.historyIds).toEqual([
      first.id,
      second.id,
      restarted.before.operation.id,
    ]);
  });
