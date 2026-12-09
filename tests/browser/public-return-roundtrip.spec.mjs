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
  await xrpc(targetOrigin, "server.activateAccount", {
    token: targetToken,
    body: {},
  });
  await xrpc(config.issuer, "server.deactivateAccount", {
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

async function prepareAndStageReturn(
  page,
  { access, config, source, returnEmail, returnHandle, returnPassword },
) {
  const { did } = source;
  const beforeReturn = await plcData(access, did);
  const historyBeforeReturn = await plcAudit(access, did);
  expect(beforeReturn.services.atproto_pds.endpoint).toBe(access.sourceUrl);

  await signInByEmail(page, config, returnEmail);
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

test("public round trip leaves Entryway for an independent PDS, writes external records and blobs, and returns via staged #5831 reuse", async ({
  page,
}) => {
  const { access, config } = await sandbox();
  const unique = randomUUID().replaceAll("-", "").slice(0, 14);
  const initialEmail = `roundtrip-${unique}@example.com`;
  const initialHandle = `rt${unique}${config.handleDomains[0]}`;
  const externalEmail = `ext-${unique}@example.com`;
  const externalServer = json(
    await xrpc(access.sourceUrl, "server.describeServer"),
  );
  const externalDomain =
    externalServer.availableUserDomains?.[0] ?? ".pds3.test";
  const externalHandle = `ext${unique}${externalDomain}`;
  const externalPassword = `External-${randomUUID()}`;
  const initialPassword = `Initial-${randomUUID()}`;
  const returnPassword = `Return-${randomUUID()}`;

  // 1. Create an Entryway-managed account on the staged host (pds1).
  const initial = await signUpOrdinary(page, {
    access,
    config,
    email: initialEmail,
    handle: initialHandle,
    pdsId: "pds1",
  });
  const { did } = initial;
  const originalEndpoint = access.destinationUrls[0];
  expect((await plcData(access, did)).services.atproto_pds.endpoint).toBe(
    originalEndpoint,
  );
  await setInitialAccountPassword(page, config.issuer, initialPassword);
  const sourceSession = json(
    await xrpc(config.issuer, "server.createSession", {
      body: { identifier: initialHandle, password: initialPassword },
    }),
  );
  await writePostWithBlob(originalEndpoint, {
    token: sourceSession.accessJwt,
    did,
    bytes: pixel,
    text: "Initial Entryway record before departure",
  });

  // 2. Migrate outward to independent pds3 and await settled departure.
  const external = await createExternalSession({
    access,
    config,
    sourceOrigin: originalEndpoint,
    sourceToken: sourceSession.accessJwt,
    did,
    email: initialEmail,
    externalEmail,
    externalHandle,
    externalPassword,
  });
  const departedRow = await waitForDepartedStatus(did);
  expect(departedRow.status).toBe("departed");
  expect(departedRow.hosting_generation).toBe(1);

  // 3. Write new records and upload a new blob externally on pds3.
  await writePostWithBlob(access.sourceUrl, {
    token: external.accessJwt,
    did,
    bytes: externalPixel,
    text: "External record written while hosted independently",
  });
  const externalInventory = await snapshotPublicRepo(access.sourceUrl, did);
  expect(externalInventory.records.length).toBeGreaterThanOrEqual(2);
  expect(externalInventory.blobs.length).toBeGreaterThanOrEqual(2);

  // 4. Return to Entryway via the staged #5831 path (same-host reuse on pds1).
  const staged = await prepareAndStageReturn(page, {
    access,
    config,
    source: external,
    returnEmail: initialEmail,
    returnHandle: initialHandle,
    returnPassword,
  });
  const provisioningRow = readAccountAuthorityState(did);
  expect(provisioningRow.status).toBe("provisioning");
  expect(provisioningRow.hosting_generation).toBe(2);

  // 5. Transfer updated repository and external blobs to the retained destination.
  const importedRoot = await transferRepoAndBlobs({
    sourceOrigin: access.sourceUrl,
    targetOrigin: staged.endpoint,
    targetToken: staged.token,
    did,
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

  // 6. Sign PLC cutover naming destination endpoint, #atproto, and #atproto_kem.
  const recommended = json(
    await xrpc(staged.endpoint, "identity.getRecommendedDidCredentials", {
      token: staged.token,
    }),
  );
  expect(recommended.services.atproto_pds.endpoint).toBe(staged.endpoint);
  const destinationKemKey = recommended.verificationMethods.atproto_kem;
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
        `at://${initialHandle}`,
        ...sourceIdentity.alsoKnownAs.filter(
          (_, index) => index !== primaryHandle,
        ),
      ],
      verificationMethods: {
        ...retainedMethods,
        atproto: recommended.verificationMethods.atproto,
        ...(destinationKemKey ? { atproto_kem: destinationKemKey } : {}),
      },
      services: { ...sourceIdentity.services, ...recommended.services },
    },
  });
  const signedCid = String(await cidForCbor(operation));
  const submitted = await staged.admitted(handoffMethod, { operation });
  expect(submitted.status, submitted.error ?? "submitPlcOperation").toBe(200);

  // 7. Verify canonical DID document matches destination keys & endpoint, then activate.
  const moved = await plcData(access, did);
  expect(moved.services.atproto_pds.endpoint).toBe(staged.endpoint);
  expect(moved.verificationMethods.atproto).toBe(
    recommended.verificationMethods.atproto,
  );
  if (destinationKemKey)
    expect(moved.verificationMethods.atproto_kem).toBe(destinationKemKey);
  expect(moved.rotationKeys).toEqual(rotationKeys);
  const audit = await plcAudit(access, did);
  expect(audit.at(-1).cid).toBe(signedCid);

  await xrpc(staged.endpoint, "server.activateAccount", {
    token: staged.token,
  });
  const activeRow = readAccountAuthorityState(did);
  expect(activeRow.status).toBe("active");
  expect(activeRow.hosting_generation).toBe(2);

  // 8. Verify every original + external record and blob survived on Entryway.
  await expectDestinationServes(access, {
    did,
    endpoint: staged.endpoint,
    handle: initialHandle,
    inventory: externalInventory,
  });
  expect(await wellKnownDid(initialHandle)).toEqual({ status: 200, did });

  const returnedSession = json(
    await xrpc(config.issuer, "server.createSession", {
      body: { identifier: initialHandle, password: returnPassword },
    }),
  );
  expect(returnedSession.did).toBe(did);
  expect(returnedSession.active).not.toBe(false);

  await xrpc(access.sourceUrl, "server.deactivateAccount", {
    token: external.accessJwt,
    body: {},
  });
  await expectSourceCutover(access.sourceUrl, external);
});
