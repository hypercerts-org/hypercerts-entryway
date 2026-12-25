import { test, expect } from "@playwright/test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { readCarWithRoot } from "@atproto/repo";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  call,
  errorName,
  expectDestinationServes,
  json,
  pixel,
  snapshotPublicRepo,
} from "../support/helpers/incoming-journey.mjs";
import { assertSpacesInventoryEqual } from "../support/helpers/outgoing-moover.mjs";
import {
  createIndependentPeer,
  exportOutwardSpaces,
  externalSpacePixel,
  importOutwardSpaces,
  seedOutwardSpaces,
  writeSpaceBlobRecord,
} from "../support/helpers/outgoing-source.mjs";
import {
  creationMethod,
  freshIncomingCode,
  handoffMethod,
  incomingCall,
  incomingPost,
  inviteFields,
  plcAudit,
  plcData,
  serviceAuth,
  signAtSource,
  signInByEmail,
  signUpOrdinary,
  wellKnownDid,
} from "../support/helpers/incoming-failures.mjs";
import { expectSourceCutover } from "../support/helpers/incoming-post-move.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import { createAccountOnHost } from "../support/helpers/xrpc-account.mjs";
import { openRegistryCli } from "../support/registry-cli.mjs";
import {
  openAccountSection,
  openAccountView,
} from "./support/account-navigation.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

const databasePath =
  process.env.TEST_ACCOUNT_DATABASE_PATH ??
  "/entryway-data/account-authority.sqlite";

// Distinct 1x1 PNG bytes written externally while hosted outside Entryway.
const externalPixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

async function sandbox() {
  const access = JSON.parse(
    await readFile(process.env.INCOMING_ACCESS_PATH, "utf8"),
  );
  expect(access.project).toBe(process.env.INCOMING_PROJECT);
  const config = await readSandboxConfig();
  return { access, config };
}

async function xrpc(origin, method, options) {
  const response = await call(origin, `com.atproto.${method}`, options);
  expect(response.status, `${method} ${errorName(response) ?? ""}`).toBe(200);
  return response;
}

function readAccountAuthorityState(did) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db
      .prepare(
        "SELECT status, pds_id, hosting_generation, email, handle FROM accounts WHERE did = ?",
      )
      .get(did);
  } finally {
    db.close();
  }
}

async function waitForDepartedStatus(did, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = readAccountAuthorityState(did);
    if (row?.status === "departed") return row;
    await delay(500);
  }
  throw new Error(`Timed out waiting for departed settlement of ${did}`);
}

async function waitForSpacesKemSettled(did, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    let row;
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      row = db
        .prepare("SELECT state FROM spaces_kem_migrations WHERE did = ?")
        .get(did);
    } finally {
      db.close();
    }
    if (!row || row.state === "published") return row?.state ?? "absent";
    await delay(500);
  }
  throw new Error(
    `Timed out waiting for spaces_kem_migrations settlement: ${did}`,
  );
}

async function writePostWithBlob(origin, { token, did, bytes, text }) {
  const uploaded = json(
    await xrpc(origin, "repo.uploadBlob", {
      token,
      bytes,
      type: "image/png",
    }),
  );
  const record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt: new Date().toISOString(),
    embed: {
      $type: "app.bsky.embed.images",
      images: [{ alt: text, image: uploaded.blob }],
    },
  };
  const created = json(
    await xrpc(origin, "repo.createRecord", {
      token,
      body: { repo: did, collection: record.$type, record },
    }),
  );
  return {
    uri: created.uri,
    cid: created.cid,
    blobCid: uploaded.blob.ref.$link,
  };
}

async function transferRepoAndBlobs({
  sourceOrigin,
  targetOrigin,
  targetToken,
  did,
}) {
  const exported = await xrpc(sourceOrigin, "sync.getRepo", {
    params: { did },
  });
  const { root } = await readCarWithRoot(exported.content);
  await xrpc(targetOrigin, "repo.importRepo", {
    token: targetToken,
    bytes: exported.content,
    type: "application/vnd.ipld.car",
  });
  const missing = json(
    await xrpc(targetOrigin, "repo.listMissingBlobs", { token: targetToken }),
  );
  for (const { cid } of missing.blobs) {
    const blob = await xrpc(sourceOrigin, "sync.getBlob", {
      params: { did, cid },
    });
    const uploaded = json(
      await xrpc(targetOrigin, "repo.uploadBlob", {
        token: targetToken,
        bytes: blob.content,
        type: "image/png",
      }),
    );
    expect(uploaded.blob.ref.$link).toBe(cid);
  }
  return root.toString();
}

async function setInitialAccountPassword(page, issuer, password) {
  // The console opens on Home; the password link lives in the Account view.
  await openAccountView(page, "Account");
  await openAccountSection(page, "Account password");
  await page.getByRole("link", { name: "Set account password" }).click();
  const form = page.locator('form[action="/account/password-set"]');
  await form.getByLabel("New account password").evaluate((input, value) => {
    input.value = value;
  }, password);
  const [submitted] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.url() === new URL("/account/password-set", issuer).href &&
        candidate.request().method() === "POST",
    ),
    form.getByRole("button").click(),
  ]);
  expect(submitted.status()).toBe(200);
  await expect(
    page.getByRole("heading", { name: "Account password updated" }),
  ).toBeVisible();
}

async function createExternalSession({
  access,
  config,
  sourceOrigin,
  sourceToken,
  preDepartureSpaces,
  did,
  email,
  externalEmail,
  externalHandle,
  externalPassword,
}) {
  const targetOrigin = access.sourceUrl;
  const targetServer = json(await xrpc(targetOrigin, "server.describeServer"));
  const serviceJwt = json(
    await xrpc(sourceOrigin, "server.getServiceAuth", {
      token: sourceToken,
      params: {
        aud: targetServer.did,
        lxm: creationMethod,
      },
    }),
  ).token;
  const created = json(
    await xrpc(targetOrigin, "server.createAccount", {
      token: serviceJwt,
      body: {
        did,
        email: externalEmail,
        handle: externalHandle,
        password: externalPassword,
      },
    }),
  );
  expect(created.did).toBe(did);
  const targetToken = created.accessJwt;

  await transferRepoAndBlobs({
    sourceOrigin,
    targetOrigin,
    targetToken,
    did,
  });
  await importOutwardSpaces({
    targetOrigin,
    targetToken,
    exported: preDepartureSpaces,
  });

  const recommended = json(
    await xrpc(targetOrigin, "identity.getRecommendedDidCredentials", {
      token: targetToken,
    }),
  );
  const since = Date.now();
  await xrpc(config.issuer, "identity.requestPlcOperationSignature", {
    token: sourceToken,
    body: {},
  });
  const { code: plcToken } = await waitForMailpitCode({
    recipient: email,
    since,
    baseUrl: config.mailpitUrl,
  });
  const signed = json(
    await xrpc(config.issuer, "identity.signPlcOperation", {
      token: sourceToken,
      body: {
        token: plcToken,
        rotationKeys: recommended.rotationKeys,
        alsoKnownAs: recommended.alsoKnownAs,
        verificationMethods: recommended.verificationMethods,
        services: recommended.services,
      },
    }),
  );
  await xrpc(targetOrigin, "identity.submitPlcOperation", {
    token: targetToken,
    body: { operation: signed.operation },
  });
  // activateAccount takes no input; a stock PDS refuses any request body.
  await xrpc(targetOrigin, "server.activateAccount", { token: targetToken });
  // The DID now names the outside host, whose key signs this token. This
  // method starts no departure check that could race the deactivation below.
  const outside = await call(config.issuer, handoffMethod, {
    token: await serviceAuth(
      access,
      config,
      { accessJwt: targetToken },
      handoffMethod,
    ),
    body: { operation: signed.operation },
  });
  expect(outside.status).toBe(401);
  // A wrong signature has the same error name; only the message differs.
  expect(json(outside).message).toBe(
    "The DID document does not name a PDS of this Entryway",
  );
  // Migration tools send this to the old PDS, which forwards it signed with
  // the former key.
  await xrpc(sourceOrigin, "server.deactivateAccount", {
    token: sourceToken,
    body: {},
  });
  return {
    did,
    handle: externalHandle,
    accessJwt: targetToken,
    refreshJwt: created.refreshJwt,
  };
}

async function createAndDepartAccount(
  page,
  { access, config, initialPdsId, initialEndpoint, label },
) {
  const unique = randomUUID().replaceAll("-", "").slice(0, 12);
  const initialEmail = `${label}-${unique}@example.com`;
  const initialHandle = `${label}${unique}${config.handleDomains[0]}`;
  const externalEmail = `ext-${label}-${unique}@example.com`;
  const externalServer = json(
    await xrpc(access.sourceUrl, "server.describeServer"),
  );
  const externalDomain =
    externalServer.availableUserDomains?.[0] ?? ".pds3.test";
  const externalHandle = `ext${unique}${externalDomain}`;
  const externalPassword = `External-${randomUUID()}`;
  const returnPassword = `Return-${randomUUID()}`;

  // The signup form places an account on the registry default host, the first
  // configured one. An account on another host is created through XRPC and the
  // browser then signs in to it.
  let did;
  let initialPassword;
  if (initialPdsId === config.pds[0].id) {
    ({ did } = await signUpOrdinary(page, {
      access,
      config,
      email: initialEmail,
      handle: initialHandle,
    }));
    initialPassword = `Initial-${randomUUID()}`;
  } else {
    // An account created through XRPC already has a password.
    ({ did, password: initialPassword } = await createAccountOnHost(
      config,
      access,
      { email: initialEmail, handle: initialHandle, pdsId: initialPdsId },
    ));
    const shown = await signInByEmail(page, config, initialEmail);
    await expect(shown.heading).toHaveText("Home");
  }
  const initialPlc = await plcData(access, did);
  expect(initialPlc.services.atproto_pds.endpoint).toBe(initialEndpoint);
  const initialAtprotoKey = initialPlc.verificationMethods.atproto;
  expect(initialAtprotoKey).toMatch(/^did:key:/);

  if (initialPdsId === config.pds[0].id)
    await setInitialAccountPassword(page, config.issuer, initialPassword);
  const sourceSession = json(
    await xrpc(config.issuer, "server.createSession", {
      body: { identifier: initialHandle, password: initialPassword },
    }),
  );
  await writePostWithBlob(initialEndpoint, {
    token: sourceSession.accessJwt,
    did,
    bytes: pixel,
    text: `Initial Entryway record on ${initialPdsId}`,
  });
  const peer = await createIndependentPeer(access.sourceUrl, `${label}peer`);
  const seededSpaces = await seedOutwardSpaces({
    source: initialEndpoint,
    did,
    sourceToken: sourceSession.accessJwt,
    peerOrigin: peer.origin,
    peerDid: peer.did,
    peerToken: peer.accessJwt,
    label,
  });
  const preDepartureSpaces = await exportOutwardSpaces({
    origin: initialEndpoint,
    did,
    token: sourceSession.accessJwt,
  });

  const external = await createExternalSession({
    access,
    config,
    sourceOrigin: initialEndpoint,
    sourceToken: sourceSession.accessJwt,
    preDepartureSpaces,
    did,
    email: initialEmail,
    externalEmail,
    externalHandle,
    externalPassword,
  });
  const departedRow = await waitForDepartedStatus(did);
  expect(departedRow.status).toBe("departed");
  expect(departedRow.pds_id).toBe(initialPdsId);
  expect(departedRow.hosting_generation).toBe(1);

  await writePostWithBlob(access.sourceUrl, {
    token: external.accessJwt,
    did,
    bytes: externalPixel,
    text: `External record written independently for ${label}`,
  });
  const externalSpaceRecord = await writeSpaceBlobRecord({
    origin: access.sourceUrl,
    did,
    token: external.accessJwt,
    space: seededSpaces.authoritySpace,
    bytes: externalSpacePixel,
    text: `External space record written on pds3 for ${label}`,
  });
  const externalInventory = await snapshotPublicRepo(access.sourceUrl, did);
  const externalSpacesInventory = await exportOutwardSpaces({
    origin: access.sourceUrl,
    did,
    token: external.accessJwt,
  });
  expect(externalInventory.records.length).toBeGreaterThanOrEqual(2);
  expect(externalInventory.blobs.length).toBeGreaterThanOrEqual(2);
  expect(externalSpacesInventory.authoritySpaces.length).toBe(1);
  expect(externalSpacesInventory.memberSpaces.length).toBe(1);

  return {
    did,
    initialEmail,
    initialHandle,
    initialAtprotoKey,
    external,
    externalEmail,
    externalInventory,
    externalSpacesInventory,
    externalSpaceRecord,
    returnPassword,
  };
}

async function prepareAndStageReturn(
  page,
  { access, config, source, returnEmail, returnHandle, returnPassword },
) {
  const { did } = source;
  const beforeReturn = await plcData(access, did);
  const historyBeforeReturn = await plcAudit(access, did);
  expect(beforeReturn.services.atproto_pds.endpoint).toBe(access.sourceUrl);

  // The departed account's owner signs in unbound, never into the account,
  // and is pointed at incoming migration instead of a refused signup form.
  const signedIn = await signInByEmail(page, config, returnEmail);
  expect(signedIn.status).toBe(200);
  await expect(signedIn.heading).toHaveText("Return your account");
  await expect(
    page.getByRole("link", { name: "Review your incoming migration" }),
  ).toBeVisible();
  await expect(page.locator('form[action="/auth/account"]')).toHaveCount(0);
  const otp = await freshIncomingCode(page, config, returnEmail);
  const preparation = await incomingPost(page, config, "/incoming/prepare", {
    did,
    handle: returnHandle,
    otp,
    retireRotationKeys: beforeReturn.rotationKeys,
  });
  expect(preparation.status, preparation.error ?? "prepare").toBe(200);
  const prepared = preparation.body;
  expect(prepared.migrationMode).toBe("staged");
  const endpoint = prepared.destinationEndpoint;
  const recoveryKey = (await Secp256k1Keypair.create()).did();
  const admitted = (method, body) =>
    serviceAuth(access, config, source, method).then((jwt) =>
      incomingCall(config, method, { jwt, code: prepared.arrivalCode, body }),
    );
  const staged = await admitted(creationMethod, {
    did,
    handle: returnHandle,
    password: returnPassword,
    recoveryKey,
    ...(await inviteFields(config)),
  });
  expect(staged.status, staged.error ?? "createAccount").toBe(200);
  expect(staged.body.did).toBe(did);
  expect(staged.body.active).toBe(false);
  // Staged return defers PLC cutover until external records and blobs arrive.
  expect(await plcAudit(access, did)).toEqual(historyBeforeReturn);

  return {
    prepared,
    endpoint,
    recoveryKey,
    admitted,
    token: staged.body.accessJwt,
    historyBeforeReturn,
  };
}

async function assertPreCutoverActivationRefused({ endpoint, token, did }) {
  const premature = await call(endpoint, "com.atproto.server.activateAccount", {
    token,
  });
  expect(premature.status).toBeGreaterThanOrEqual(400);
  expect(readAccountAuthorityState(did)?.status).toBe("provisioning");
}

async function submitStagedCutover({
  access,
  staged,
  external,
  externalEmail,
  returnHandle,
  recommended,
  destinationKemKey,
}) {
  const sourceIdentity = staged.historyBeforeReturn.at(-1).operation;
  const { atproto_kem: _oldKem, ...retainedMethods } =
    sourceIdentity.verificationMethods;
  const rotationKeys = [
    staged.recoveryKey,
    ...staged.prepared.approvedRotationKeys,
  ];
  const primaryHandle = sourceIdentity.alsoKnownAs.findIndex((alias) =>
    alias.startsWith("at://"),
  );
  const operation = await signAtSource(access, {
    source: external,
    sourceEmail: externalEmail,
    fields: {
      ...recommended,
      rotationKeys,
      alsoKnownAs: [
        `at://${returnHandle}`,
        ...sourceIdentity.alsoKnownAs.filter(
          (_, index) => index !== primaryHandle,
        ),
      ],
      verificationMethods: {
        ...retainedMethods,
        atproto: recommended.verificationMethods.atproto,
        atproto_kem: destinationKemKey,
      },
      services: { ...sourceIdentity.services, ...recommended.services },
    },
  });
  const signedCid = String(await cidForCbor(operation));
  const submitted = await staged.admitted(handoffMethod, { operation });
  expect(submitted.status, submitted.error ?? "submitPlcOperation").toBe(200);
  return { signedCid, rotationKeys };
}

async function completeStagedReturnAndVerify({
  access,
  config,
  did,
  staged,
  external,
  externalEmail,
  returnHandle,
  returnPassword,
  externalInventory,
  externalSpacesInventory,
  externalSpaceRecord,
  expectedAtprotoKey,
  unexpectedAtprotoKey,
}) {
  const importedRoot = await transferRepoAndBlobs({
    sourceOrigin: access.sourceUrl,
    targetOrigin: staged.endpoint,
    targetToken: staged.token,
    did,
  });
  await importOutwardSpaces({
    targetOrigin: staged.endpoint,
    targetToken: staged.token,
    exported: externalSpacesInventory,
  });
  const statusBeforeCutover = json(
    await xrpc(staged.endpoint, "server.checkAccountStatus", {
      token: staged.token,
    }),
  );
  expect(statusBeforeCutover).toMatchObject({
    activated: false,
    repoCommit: importedRoot,
  });

  // Pre-cutover activation must fail closed while authority stays provisioning.
  await assertPreCutoverActivationRefused({
    endpoint: staged.endpoint,
    token: staged.token,
    did,
  });

  const recommended = json(
    await xrpc(staged.endpoint, "identity.getRecommendedDidCredentials", {
      token: staged.token,
    }),
  );
  expect(recommended.services.atproto_pds.endpoint).toBe(staged.endpoint);
  if (expectedAtprotoKey)
    expect(recommended.verificationMethods.atproto).toBe(expectedAtprotoKey);
  if (unexpectedAtprotoKey)
    expect(recommended.verificationMethods.atproto).not.toBe(
      unexpectedAtprotoKey,
    );

  const sourceKemKey =
    staged.historyBeforeReturn.at(-1).operation.verificationMethods.atproto_kem;
  const destinationKemKey = recommended.verificationMethods.atproto_kem;
  expect(destinationKemKey).toMatch(/^did:key:/);
  expect(destinationKemKey).not.toBe(sourceKemKey);

  const { signedCid, rotationKeys } = await submitStagedCutover({
    access,
    staged,
    external,
    externalEmail,
    returnHandle,
    recommended,
    destinationKemKey,
  });

  const moved = await plcData(access, did);
  expect(moved.services.atproto_pds.endpoint).toBe(staged.endpoint);
  expect(moved.verificationMethods.atproto).toBe(
    recommended.verificationMethods.atproto,
  );
  expect(moved.verificationMethods.atproto_kem).toBe(destinationKemKey);
  expect(moved.rotationKeys).toEqual(rotationKeys);
  const audit = await plcAudit(access, did);
  expect(audit.at(-1).cid).toBe(signedCid);

  await xrpc(staged.endpoint, "server.activateAccount", {
    token: staged.token,
  });
  const activeRow = readAccountAuthorityState(did);
  expect(activeRow.status).toBe("active");
  expect(activeRow.pds_id).toBe("pds1");
  expect(activeRow.hosting_generation).toBe(2);

  await expectDestinationServes(access, {
    did,
    endpoint: staged.endpoint,
    handle: returnHandle,
    inventory: externalInventory,
  });
  expect(await wellKnownDid(returnHandle)).toEqual({ status: 200, did });

  const returnedSession = json(
    await xrpc(config.issuer, "server.createSession", {
      body: { identifier: returnHandle, password: returnPassword },
    }),
  );
  expect(returnedSession.did).toBe(did);
  expect(returnedSession.active).not.toBe(false);

  const returnedSpaces = await exportOutwardSpaces({
    origin: staged.endpoint,
    did,
    token: returnedSession.accessJwt,
  });
  assertSpacesInventoryEqual(returnedSpaces, externalSpacesInventory);
  const authRecCids = returnedSpaces.authoritySpaces[0].records.map(
    (r) => r.cid,
  );
  expect(authRecCids).toContain(externalSpaceRecord.cid);
  const authBlobCids = returnedSpaces.authoritySpaces[0].blobs.map(
    (b) => b.cid,
  );
  expect(authBlobCids).toContain(externalSpaceRecord.blobCid);
  await waitForSpacesKemSettled(did);
  const healthRes = await fetch(new URL("/xrpc/_health", staged.endpoint), {
    signal: AbortSignal.timeout(15_000),
  });
  expect(healthRes.status).toBe(200);

  await xrpc(access.sourceUrl, "server.deactivateAccount", {
    token: external.accessJwt,
    body: {},
  });
  await expectSourceCutover(access.sourceUrl, external);
}

test("same-host public round trip leaves pds1 for pds3, writes external records and blobs, and returns via staged #5831 reuse", async ({
  page,
}) => {
  const { access, config } = await sandbox();
  const originalEndpoint = access.destinationUrls[0];
  const journey = await createAndDepartAccount(page, {
    access,
    config,
    initialPdsId: "pds1",
    initialEndpoint: originalEndpoint,
    label: "same",
  });

  const returnedHandle = journey.initialHandle.replace(/^same-/, "same-ret-");
  const staged = await prepareAndStageReturn(page, {
    access,
    config,
    source: journey.external,
    returnEmail: journey.initialEmail,
    returnHandle: returnedHandle,
    returnPassword: journey.returnPassword,
  });
  expect(staged.endpoint).toBe(originalEndpoint);
  const provisioningRow = readAccountAuthorityState(journey.did);
  expect(provisioningRow.status).toBe("provisioning");
  expect(provisioningRow.pds_id).toBe("pds1");
  expect(provisioningRow.hosting_generation).toBe(2);

  await completeStagedReturnAndVerify({
    access,
    config,
    did: journey.did,
    staged,
    external: journey.external,
    externalEmail: journey.externalEmail,
    returnHandle: returnedHandle,
    returnPassword: journey.returnPassword,
    externalInventory: journey.externalInventory,
    externalSpacesInventory: journey.externalSpacesInventory,
    externalSpaceRecord: journey.externalSpaceRecord,
    expectedAtprotoKey: journey.initialAtprotoKey,
  });
});

test("different-host public round trip leaves pds2 for pds3, returns staged to pds1, and preserves pds2 retainedSources obligation", async ({
  page,
}) => {
  const { access, config } = await sandbox();
  const pds1Endpoint = access.destinationUrls[0];
  const pds2Endpoint = access.destinationUrls[1];
  const journey = await createAndDepartAccount(page, {
    access,
    config,
    initialPdsId: "pds2",
    initialEndpoint: pds2Endpoint,
    label: "diff",
  });

  const staged = await prepareAndStageReturn(page, {
    access,
    config,
    source: journey.external,
    returnEmail: journey.initialEmail,
    returnHandle: journey.initialHandle,
    returnPassword: journey.returnPassword,
  });
  expect(staged.endpoint).toBe(pds1Endpoint);
  const provisioningRow = readAccountAuthorityState(journey.did);
  expect(provisioningRow.status).toBe("provisioning");
  expect(provisioningRow.pds_id).toBe("pds1");
  expect(provisioningRow.hosting_generation).toBe(2);

  await completeStagedReturnAndVerify({
    access,
    config,
    did: journey.did,
    staged,
    external: journey.external,
    externalEmail: journey.externalEmail,
    returnHandle: journey.initialHandle,
    returnPassword: journey.returnPassword,
    externalInventory: journey.externalInventory,
    externalSpacesInventory: journey.externalSpacesInventory,
    externalSpaceRecord: journey.externalSpaceRecord,
    unexpectedAtprotoKey: journey.initialAtprotoKey,
  });

  const cli = await openRegistryCli({
    issuer: config.issuer,
    adminPassword: config.adminPassword,
  });
  try {
    const pds2Show = await cli.run("show", { host: "pds2" });
    expect(
      pds2Show.retirement.retention.retainedSources,
    ).toBeGreaterThanOrEqual(1);
    expect(pds2Show.retirement.samples.retainedSources).toContain(journey.did);
    const pds2Retirement = await cli.run("retirement-status", { host: "pds2" });
    expect(pds2Retirement.obligations.retainedSources).toBeGreaterThanOrEqual(
      1,
    );
  } finally {
    await cli.close();
  }
});
