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
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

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
