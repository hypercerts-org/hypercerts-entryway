import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import {
  bootstrapPdsRegistryKeyring,
  pdsRegistryKeyStatus,
} from "../../dist/src/database/pds-registry-bootstrap.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { authorizeRegistryTarget } from "../../dist/src/pds/registry-policy.mjs";
import { unfinishedModeWork } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  passingRegistryObservation,
  seedRegistry,
} from "../support/registry-fixture.mjs";

const trust = {
  issuer: "https://entryway.example",
  serviceDid: "did:web:entryway.example",
  jwtPublicKeyHex: "fixture-public-key",
  plcRotationKeyDid: "did:key:fixture",
};
const token = () => randomBytes(32).toString("base64url");
const identity = (hostId, order) => ({
  hostId,
  serviceDid: `did:web:${hostId}.example`,
  publicUrl: `https://${hostId}.example`,
  internalUrl: `https://${hostId}.internal`,
  order,
});

/** Three credential revisions across two hosts, all stored under key "a". */
async function rotationFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-rotation-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "registry.sqlite"),
  );
  const first = await openDatabase(configuration);
  const second =
    first.backend === "postgresql" ? await openDatabase(configuration) : first;
  t.after(async () => {
    if (second !== first) await second.close();
    await first.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const keyA = randomBytes(32).toString("base64"),
    keyB = randomBytes(32).toString("base64");
  const before = parsePdsRegistryKeyring({
    activeKeyId: "a",
    keys: { a: keyA },
  });
  const rotating = parsePdsRegistryKeyring({
    activeKeyId: "b",
    keys: { a: keyA, b: keyB },
  });
  const original = createPdsRegistry(first, before, () => trust);
  const secrets = new Map();
  const stage = async (hostId, order, expected, key) => {
    const outboundPassword = `password-${hostId}-${expected + 1}-${token()}`;
    const inboundToken = token();
    const request = {
      host: identity(hostId, order),
      credentials: { outboundPassword, inboundToken },
    };
    const staged = await original.stageHostWithCredentials(
      request,
      expected,
      key,
    );
    secrets.set(`${hostId}:${staged.revision}`, {
      outboundPassword,
      inboundToken,
      request,
      expected,
      key,
    });
    return staged;
  };
  await stage("alpha", 1, 0, "alpha-one");
  // An unassociated host may be restaged: a second revision of its own.
  await stage("alpha", 1, 1, "alpha-two");
  await stage("beta", 2, 0, "beta-one");
  return {
    first,
    second,
    keyA,
    keyB,
    rotating,
    secrets,
    stage,
    directory,
    original,
    rotatedOn: (db) => createPdsRegistry(db, rotating, () => trust),
  };
}
const credentialKeys = async (db) =>
  (await db.read("pds_host_credentials")).map((row) => row.key_id);
const requestKeys = async (db) =>
  (await db.read("pds_host_credential_requests")).map((row) => row.key_id);
const sum = (results, name) =>
  results.reduce((total, result) => total + result[name], 0);

test("rewrapAll moves every revision's credential and replay row and is repeatable", async (t) => {
  const { first, rotatedOn, secrets } = await rotationFixture(t);
  const rotated = rotatedOn(first);
  assert.deepEqual(await credentialKeys(first), ["a", "a", "a"]);
  assert.deepEqual(await rotated.rewrapAll("b"), {
    rewrapped: 3,
    alreadyCurrent: 0,
    conflicts: 0,
    retiredReplays: 3,
  });
  assert.deepEqual(await credentialKeys(first), ["b", "b", "b"]);
  assert.deepEqual(await requestKeys(first), ["b", "b", "b"]);
  for (const [name, secret] of secrets) {
    const [hostId, revision] = name.split(":");
    assert.equal(
      await rotated.readOutbound(hostId, Number(revision)),
      secret.outboundPassword,
    );
    assert.equal(
      await rotated.verifyInbound(
        hostId,
        Number(revision),
        secret.inboundToken,
      ),
      true,
    );
  }
  // No plaintext reaches a stored row.
  const stored = JSON.stringify([
    await first.read("pds_host_credentials"),
    await first.read("pds_host_credential_requests"),
  ]);
  for (const secret of secrets.values()) {
    assert.equal(stored.includes(secret.outboundPassword), false);
    assert.equal(stored.includes(secret.inboundToken), false);
  }
  // A repeat finds nothing to do.
  assert.deepEqual(await rotated.rewrapAll("b"), {
    rewrapped: 0,
    alreadyCurrent: 3,
    conflicts: 0,
    retiredReplays: 0,
  });
});

test("concurrent rewrapAll runs lose no update and finish every row once", async (t) => {
  const { first, second, rotatedOn, secrets } = await rotationFixture(t);
  const results = await Promise.all([
    rotatedOn(first).rewrapAll("b"),
    rotatedOn(second).rewrapAll("b"),
  ]);
  assert.equal(sum(results, "rewrapped"), 3);
  assert.equal(sum(results, "retiredReplays"), 3);
  assert.deepEqual(await credentialKeys(first), ["b", "b", "b"]);
  assert.deepEqual(await requestKeys(first), ["b", "b", "b"]);
  const rotated = rotatedOn(first);
  for (const [name, secret] of secrets) {
    const [hostId, revision] = name.split(":");
    assert.equal(
      await rotated.readOutbound(hostId, Number(revision)),
      secret.outboundPassword,
    );
  }
});

test("a node whose active key differs refuses and changes nothing", async (t) => {
  const { first, rotatedOn } = await rotationFixture(t);
  const before = JSON.stringify([
    await first.read("pds_host_credentials"),
    await first.read("pds_host_credential_requests"),
  ]);
  await assert.rejects(rotatedOn(first).rewrapAll("a"), {
    message: "PdsRegistryKeyringMismatch",
  });
  await assert.rejects(rotatedOn(first).rewrapAll("missing"), {
    message: "PdsRegistryKeyringMismatch",
  });
  assert.equal(
    JSON.stringify([
      await first.read("pds_host_credentials"),
      await first.read("pds_host_credential_requests"),
    ]),
    before,
  );
});

test("the old key can be retired once no row references it", async (t) => {
  const { first, rotating, keyB, rotatedOn, secrets, directory } =
    await rotationFixture(t);
  assert.deepEqual(await pdsRegistryKeyStatus(first, rotating), {
    configured: true,
    ready: true,
    missingCount: 0,
    activeKeyId: "b",
    referencedKeyIds: ["a"],
  });
  await rotatedOn(first).rewrapAll("b");
  assert.deepEqual(await pdsRegistryKeyStatus(first, rotating), {
    configured: true,
    ready: true,
    missingCount: 0,
    activeKeyId: "b",
    referencedKeyIds: ["b"],
  });
  const file = join(directory, "only-new.json");
  writeFileSync(file, JSON.stringify({ activeKeyId: "b", keys: { b: keyB } }), {
    mode: 0o600,
  });
  const { keyring, status } = await bootstrapPdsRegistryKeyring(first, file);
  assert.equal(status.ready, true);
  const reopened = createPdsRegistry(first, keyring, () => trust);
  for (const [name, secret] of secrets) {
    const [hostId, revision] = name.split(":");
    assert.equal(
      await reopened.readOutbound(hostId, Number(revision)),
      secret.outboundPassword,
    );
  }
});

test("an exact replay of a pre-rotation stage request fails closed", async (t) => {
  const { first, original, rotatedOn, secrets } = await rotationFixture(t);
  const { request, expected, key } = secrets.get("alpha:2");
  // Before rotation the exact replay returns the staged revision.
  assert.equal(
    (await original.stageHostWithCredentials(request, expected, key)).revision,
    2,
  );
  await rotatedOn(first).rewrapAll("b");
  await assert.rejects(
    rotatedOn(first).stageHostWithCredentials(request, expected, key),
    { message: "PdsHostIdempotencyConflict" },
  );
  // The key stays burned: the same request under a new key is not a replay.
  assert.equal((await first.read("pds_host_stage_requests")).length >= 3, true);
});

const hostUrl = "https://host.example";
const seededHosts = [
  {
    id: "host",
    did: "did:web:host.example",
    url: hostUrl,
    internalUrl: "https://internal.host.example",
  },
];

/** A seeded, serving host whose credentials rotate through successors. */
async function serving(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-credential-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(db, seededHosts);
  const rotate = async (credentials, expected = 1, key = "rotate") => {
    const staged = await seeded.registry.stageHostWithCredentials(
      {
        host: {
          hostId: "host",
          serviceDid: seededHosts[0].did,
          publicUrl: seededHosts[0].url,
          internalUrl: seededHosts[0].internalUrl,
          order: 0,
        },
        credentials,
      },
      expected,
      key,
    );
    const { attemptId } = await seeded.checks.begin("host", staged.revision);
    await seeded.checks.complete(
      "host",
      staged.revision,
      attemptId,
      passingRegistryObservation,
    );
    const promote = () =>
      seeded.enrollment.promote("host", {
        revision: staged.revision,
        receiptId: attemptId,
        idempotencyKey: `promote-${key}`,
        configurationApplied: true,
        restartedBeforeCheck: true,
      });
    return { staged, promote };
  };
  const sample = async (revision) => {
    const row = await seeded.registry.readHostRevision("host", revision);
    for (let pass = 0; pass < 2; pass++)
      await seeded.health.complete(
        await seeded.health.claim(
          "host",
          revision,
          30_000,
          0,
          seeded.policyFor(row),
        ),
        { publicOk: true, internalOk: true },
      );
  };
  return { db, seeded, rotate, sample };
}

test("outbound rotation keeps the old row and serves the new password after promotion", async (t) => {
  const { seeded, rotate } = await serving(t);
  const placement = seeded.placement();
  const old = seeded.credentials.host.adminPassword;
  const replacement = token();
  const { promote } = await rotate({ outboundPassword: replacement });
  // Before promotion nothing changes for callers.
  assert.equal(
    (await placement.resolveMigration("host", 1)).adminPassword,
    old,
  );
  const promoted = await promote();
  assert.deepEqual(promoted.changes, ["outbound"]);
  // The superseded row still decrypts for the revision that was saved on it.
  assert.equal(await seeded.registry.readOutbound("host", 1), old);
  assert.equal(
    (await placement.resolveMigration("host", 1)).adminPassword,
    old,
  );
  // An account saved on revision 1 follows the host to revision 2, and an
  // admin call on that revision uses the new password.
  const current = await placement.resolveCurrent("host", 1);
  assert.equal(current.revision, 2);
  assert.equal(
    (await placement.resolveMigration("host", current.revision)).adminPassword,
    replacement,
  );
  // The inbound token did not change.
  assert.equal(
    await seeded.registry.verifyInbound(
      "host",
      2,
      seeded.credentials.host.inboundToken,
    ),
    true,
  );
});

test("inbound rotation verifies the old token until promotion and the new one after", async (t) => {
  const { seeded, rotate } = await serving(t);
  const placement = seeded.placement();
  const old = seeded.credentials.host.inboundToken;
  const replacement = token();
  const { promote } = await rotate({ inboundToken: replacement });
  const served = (await seeded.registry.readHostRevision("host", 1)).publicUrl;
  assert.equal(await placement.verifyCallback("host", 1, served, old), true);
  assert.equal(
    await placement.verifyCallback("host", 1, served, replacement),
    false,
  );
  // The candidate does not serve before promotion.
  assert.equal(
    await placement.verifyCallback("host", 2, served, replacement),
    false,
  );
  assert.deepEqual((await promote()).changes, ["inbound"]);
  assert.equal(
    await placement.verifyCallback("host", 2, served, replacement),
    true,
  );
  assert.equal(await placement.verifyCallback("host", 2, served, old), false);
  assert.equal(await placement.verifyCallback("host", 1, served, old), false);
  // Revoking either revision's token revokes only that token.
  await seeded.registry.revokeInbound("host", 1);
  assert.equal(
    await placement.verifyCallback("host", 2, served, replacement),
    true,
  );
  await seeded.registry.revokeInbound("host", 2);
  assert.equal(
    await placement.verifyCallback("host", 2, served, replacement),
    false,
  );
  assert.equal(await seeded.registry.verifyInbound("host", 1, old), false);
});

const claimedArrival = async (db) => {
  const now = await db.databaseTime();
  const did = `did:plc:${"a".repeat(24)}`;
  await db.insert("arrivals", {
    operation_id: "arrival",
    did,
    did_root: did,
    claim_operation_id: "claim",
    active: 1,
    user_id: "user",
    email: "arrival@example.test",
    handle: "arrival.example.test",
    pds_id: "host",
    pds_revision: 1,
    staged_incoming_migration: false,
    endpoint: hostUrl,
    plc_endpoint: null,
    source_plc_head: "head",
    source_endpoint: null,
    source_predecessor: "{}",
    source_facts: "{}",
    approved_rotation_keys: "[]",
    version: 1,
    generation: 1,
    created_at: now,
    updated_at: now,
  });
};

test("the operator view lists pinned work and the pending candidate before promotion", async (t) => {
  const { db, seeded, rotate } = await serving(t);
  const idle = await seeded.enrollment.successor("host");
  assert.equal(idle.candidate, null);
  assert.equal(idle.unfinished.claimedArrivals, 0);
  await claimedArrival(db);
  await rotate({ outboundPassword: token() });
  const view = await seeded.enrollment.successor("host");
  assert.deepEqual(view.candidate, { revision: 2, changes: ["outbound"] });
  assert.equal(view.unfinished.claimedArrivals, 1);
  assert.deepEqual(view.unfinished, await unfinishedModeWork(db, "host"));
});

test("C1: a claimed arrival on the old revision stays pending after an outbound rotation and sends nothing", async (t) => {
  const { db, seeded, rotate, sample } = await serving(t);
  const requests = [];
  const { default: https } = await import("node:https");
  t.mock.method(https, "request", (...args) => {
    requests.push(String(args[0]));
    throw new Error("unexpected destination request");
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(String(url));
    throw new Error("unexpected destination request");
  });
  await claimedArrival(db);
  const before = (await db.read("arrivals"))[0];
  const { promote } = await rotate({ outboundPassword: token() });
  // A credential-only promotion is not refused by pinned work.
  assert.deepEqual((await promote()).changes, ["outbound"]);
  await sample(2);
  const old = await seeded.registry.readHostRevision("host", 1);
  await assert.rejects(
    authorizeRegistryTarget(seeded.placement(), seeded.verifier, {
      id: "host",
      revision: 1,
      url: old.publicUrl,
      internalUrl: old.internalUrl,
      did: old.serviceDid,
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  // No release path: the arrival is untouched and still counts as unfinished.
  assert.deepEqual((await db.read("arrivals"))[0], before);
  assert.equal(
    (await seeded.enrollment.successor("host")).unfinished.claimedArrivals,
    1,
  );
  assert.deepEqual(requests, []);
});
