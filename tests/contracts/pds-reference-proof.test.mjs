import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsPlacement } from "../../dist/src/database/drizzle/pds-placement.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { assertCompletedSignupReferences } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { hostFreeState } from "../../dist/src/database/drizzle/pds-reference-proof.js";
import { approvalVersion } from "../../dist/src/database/oauth-approval.mjs";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const UNMAPPED = /PdsEnrollmentReferencesUnmapped/;
const EXISTS = /PdsEnrollmentReferencesExist/;
const hosts = ["one", "two", "three"];

/**
 * Two real, completed and observed signups on hosts `one` and `two`, beside an
 * associated, empty host `three`. Built through the product registration path.
 */
async function world(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-reference-proof-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "public",
    plcRotationKeyDid: "did:key:fixture",
  };
  const verifier = {
    targets: new Map(
      hosts.map((id) => [`https://${id}.example`, ["127.0.0.1"]]),
    ),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const registry = createPdsRegistry(
    db,
    parsePdsRegistryKeyring({
      activeKeyId: "key",
      keys: { key: randomBytes(32).toString("base64") },
    }),
    () => trust,
  );
  const checks = createPdsOutboundCheckStore(db, () => trust, policyFor);
  const health = createPdsHealthStore(db);
  const enrollment = createPdsEnrollment(db, registry, checks);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => trust,
    policyFor,
  );
  for (const id of hosts) {
    await registry.stageHostWithCredentials(
      {
        host: {
          hostId: id,
          serviceDid: `did:web:${id}.example`,
          publicUrl: `https://${id}.example`,
          internalUrl: `https://${id}.example`,
          order: 1,
        },
        credentials: {
          outboundPassword: randomBytes(32).toString("base64url"),
          inboundToken: randomBytes(32).toString("base64url"),
        },
      },
      0,
      `stage-${id}`,
    );
    const attempt = await checks.begin(id, 1);
    const receipt = await checks.complete(id, 1, attempt.attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
    const attestation = await enrollment.attest(id, {
      revision: 1,
      receiptId: receipt.receiptId,
      idempotencyKey: `attest-${id}`,
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    await enrollment.associate(id, {
      revision: 1,
      attestationId: attestation.attestationId,
      idempotencyKey: `associate-${id}`,
    });
    if (id === "three") continue;
    for (let i = 0; i < 2; i++)
      await health.complete(
        await health.claim(
          id,
          1,
          30_000,
          0,
          policyFor(await registry.readHostRevision(id, 1)),
        ),
        { publicOk: true, internalOk: true },
      );
    await lifecycle.transition(id, "enable", 1, 0, `enable-${id}`);
  }
  const signingKey = await Secp256k1Keypair.create();
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () =>
      queueMicrotask(() => {
        const response = Readable.from([
          JSON.stringify(
            new URL(url).pathname.endsWith("reserveSigningKey")
              ? { signingKey: signingKey.did() }
              : {},
          ),
        ]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      });
    return request;
  });
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const accounts = await createAccounts({
    db,
    config: {
      plcRecoveryKeyDid: offline.did(),
      plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
    placement: createPdsPlacement(db, () => trust, policyFor),
    registryVerifier: verifier,
  });
  // The directory publishes exactly the signed genesis the registration saved.
  accounts.plcClient.getAuditableLog = async (did) => {
    const operation = (await db.get("registration:host-references", did))
      .signedGenesis;
    return [
      {
        did,
        operation,
        cid: String(await cidForCbor(operation)),
        nullified: false,
        createdAt: new Date().toISOString(),
      },
    ];
  };
  const signups = {};
  for (const id of ["one", "two"]) {
    const account = await accounts.create({
      email: `${id}@example.test`,
      handle: `${id}-user.example`,
      pdsId: id,
      pdsSelection: "explicit",
    });
    assert.equal(account.pdsId, id);
    const reservation = (await db.read("pds_placement_reservations")).find(
      (row) => row.host_id === id,
    );
    signups[id] = { did: account.did, operationId: reservation.operation_id };
  }
  const guard = (hostId) =>
    db.transact(() => assertNoPdsHostReferences(db, hostId));
  const proof = (hostId, dids = [], endpoints = []) =>
    db.transact(() =>
      assertCompletedSignupReferences(
        db,
        hostId,
        new Set(dids),
        new Set(endpoints),
        (value) => value,
        (value) => value,
      ),
    );
  /** Run `change` inside a transaction that is always rolled back. */
  const rolledBack = async (change, verdict, host = "three") => {
    await assert.rejects(
      db.transact(async () => {
        await change();
        await assert.rejects(assertNoPdsHostReferences(db, host), verdict);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  };
  const run = (statement) => db.execute(statement, "run");
  /** Run `change` in a transaction that is always rolled back; the guard must pass. */
  const accepted = (change, host = "three") =>
    assert.rejects(
      db.transact(async () => {
        await change();
        await assertNoPdsHostReferences(db, host);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  return { db, accounts, signups, guard, proof, rolledBack, accepted, run };
}

test("a host holding no signup passes and each signup host is refused", async (t) => {
  const { guard, proof } = await world(t);
  await guard("three");
  await proof("three");
  for (const id of ["one", "two"]) {
    await assert.rejects(guard(id), EXISTS);
    // The proof alone, without the account step of the guard.
    await assert.rejects(proof(id), EXISTS);
  }
});

test("one signup missing or altered in any piece stays unmapped beside a valid one", async (t) => {
  const { db, signups, guard, rolledBack, run } = await world(t);
  await guard("three");
  const { did, operationId } = signups.one;
  const other = signups.two;
  const signed = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  const pieces = {
    "reservation is removed": () =>
      run(
        sql`DELETE FROM pds_placement_reservations WHERE operation_id = ${operationId}`,
      ),
    "reservation is not a registration": () =>
      run(
        sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
      ),
    "attempt is removed": () =>
      run(
        sql`DELETE FROM external_operation_attempts WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation is not complete": () =>
      run(
        sql`UPDATE authority_operations SET state = 'running' WHERE id = ${operationId}`,
      ),
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "journal is altered": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        phase: "dispatched",
      }),
    "host reference is removed": () =>
      db.delete("registration:host-references", did),
    "host reference is altered": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        revision: 2,
      }),
    "signed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "custody record is removed": () =>
      run(sql`DELETE FROM custody_operations WHERE did = ${did}`),
    "custody record is altered": () =>
      run(
        sql`UPDATE custody_operations SET operation = '{}' WHERE did = ${did}`,
      ),
    "observation is altered": () =>
      run(
        sql`UPDATE custody_observations SET directory = 'https://elsewhere.example' WHERE did = ${did}`,
      ),
    "target steps are altered": () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    "inventory is removed": () =>
      run(sql`DELETE FROM migration_custody_inventory WHERE did = ${did}`),
    "a second signed event is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "second-signed-event",
      }),
    "an event of another kind is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "extra-event",
        kind: "observed",
        provenance: "directory-observed-publication",
      }),
    "an event with no operation is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "unowned-event",
        operation_id: null,
      }),
    "a custody record with no event is added": () =>
      db.insert("custody_operations", {
        did,
        cid: "bafyreiextra",
        operation: "{}",
      }),
    "a pending custody refresh is keyed to another account": () =>
      db.set("custody:refresh-pending", "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
        error: "CustodyEvidenceUnavailable",
        operationId,
      }),
    "a pending custody refresh is malformed": () =>
      db.set("custody:refresh-pending", did, {
        error: "SomethingElse",
        operationId,
      }),
    "signed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "observed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
    "attempt is re-pointed to the other signup": () =>
      run(
        sql`UPDATE external_operation_attempts SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "journal is re-pointed to the other signup": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        authorityOperationId: other.operationId,
      }),
    "host reference is re-pointed to the other signup": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        operationId: other.operationId,
      }),
    "observed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
  };
  for (const [name, change] of Object.entries(pieces))
    await t.test(name, () => rolledBack(change, UNMAPPED));
});

test("a signup whose custody refresh is pending is still accepted", async (t) => {
  const { db, signups, guard } = await world(t);
  const { did, operationId } = signups.one;
  await assert.rejects(
    db.transact(async () => {
      await db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId,
      });
      await assertNoPdsHostReferences(db, "three");
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );
  await guard("three");
});

test("evidence that no decoder or class accounts for is unmapped", async (t) => {
  const { db, signups, rolledBack, run } = await world(t);
  const { operationId } = signups.one;
  const [operation] = (await db.read("authority_operations")).filter(
    (row) => row.id === operationId,
  );
  const stray = (kind) => ({ ...operation, id: `stray-${kind}`, kind });
  await t.test("an operation of a kind with no decoder", () =>
    rolledBack(
      () =>
        run(
          sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
        ),
      UNMAPPED,
    ),
  );
  await t.test("an operation with no reservation", () =>
    rolledBack(
      () => db.insert("authority_operations", stray("create")),
      UNMAPPED,
    ),
  );
  await t.test("an attempt whose operation has no reservation", () =>
    rolledBack(async () => {
      await db.insert("authority_operations", stray("create"));
      const [attempt] = (await db.read("external_operation_attempts")).filter(
        (row) => row.operation_id === operationId,
      );
      await db.insert("external_operation_attempts", {
        ...attempt,
        id: "stray-attempt",
        operation_id: "stray-create",
      });
    }, UNMAPPED),
  );
  await t.test("an operation admission", () =>
    rolledBack(
      () =>
        db.insert("operation_admissions", {
          resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
          operation_id: operationId,
        }),
      UNMAPPED,
    ),
  );
  await t.test("a row in an unknown state namespace", () =>
    rolledBack(
      () => db.set("unclassified-workflow", "entry", { opaque: true }),
      UNMAPPED,
    ),
  );
  await t.test("a journal naming an operation that has no reservation", () =>
    rolledBack(
      () =>
        db.set("operations", "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
          id: "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          kind: "create",
          phase: "complete",
          authorityOperationId: "no-such-operation",
        }),
      UNMAPPED,
    ),
  );
});

test("a host reference is refused before later evidence is read", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { did, operationId } = signups.one;
  // Reservation purpose, state and revision come first, then the candidate
  // check, then the operation, journal and custody checks.
  for (const [name, change] of Object.entries({
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation has no decoder": () =>
      run(
        sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
      ),
  }))
    await t.test(name, async () => {
      await assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), EXISTS);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      );
    });
  await t.test("reservation of another purpose is unmapped first", () =>
    assert.rejects(
      db.transact(async () => {
        await run(
          sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
        );
        await assert.rejects(proof("one"), UNMAPPED);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    ),
  );
});

test("refusals made after the reservation loop never replace a host reference", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { operationId } = signups.one;
  const refused = (name, change, verdict) =>
    t.test(name, () =>
      assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), verdict);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      ),
    );
  const signedEvent = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  // Answered after every reservation passed: the host reference still wins.
  await refused(
    "a history event that belongs to no operation",
    async () =>
      db.insert("custody_history", {
        ...(await signedEvent()),
        id: "unowned-event",
        operation_id: null,
      }),
    EXISTS,
  );
  await refused(
    "a journal row that is not JSON",
    () =>
      run(
        sql`INSERT INTO key_value_state (namespace, key, value) VALUES ('operations', 'broken', '{')`,
      ),
    EXISTS,
  );
  await refused(
    "a custody record no signed event claims",
    () =>
      db.insert("custody_operations", {
        did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
        cid: "bafyreiextra",
        operation: "{}",
      }),
    EXISTS,
  );
  await refused(
    "an operation admission",
    () =>
      db.insert("operation_admissions", {
        resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        operation_id: operationId,
      }),
    EXISTS,
  );
  await refused(
    "a row in an unknown state namespace",
    () => db.set("unclassified-workflow", "entry", { opaque: true }),
    EXISTS,
  );
  await refused(
    "target steps of the reservation are wrong",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    EXISTS,
  );
  // Answered before the host reference is compared: these win.
  await refused(
    "an operation with no reservation",
    async () =>
      db.insert("authority_operations", {
        ...(await db.read("authority_operations")).find(
          (row) => row.id === operationId,
        ),
        id: "unreserved-operation",
      }),
    UNMAPPED,
  );
  await refused(
    "a reservation that is not dispatched",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET state = 'refused' WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
  await refused(
    "a reservation on a revision that was never associated",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET revision = 2 WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
});

test("a candidate sharing only a service identity or only an endpoint is refused", async (t) => {
  const { proof } = await world(t);
  await proof("three");
  await assert.rejects(proof("candidate", ["did:web:one.example"]), EXISTS);
  await assert.rejects(
    proof("candidate", [], ["https://two.example/"]),
    EXISTS,
  );
  await proof(
    "candidate",
    ["did:web:other.example"],
    ["https://other.example"],
  );
});

/**
 * Ordinary state of a deployment that has served for a while, written through
 * the product code that owns it where the fixture can reach it. Every row
 * belongs to the account of host `one`; host `three` has nothing.
 */
async function ordinaryState({ db, accounts, signups }) {
  const { did } = signups.one;
  const written = new Set();
  const client = "https://client.example/metadata.json";
  const oauth = createOAuthStores(db, accounts);
  await oauth.createDevice("device-1", {
    sessionId: "session-1",
    ipAddress: "127.0.0.1",
    userAgent: "fixture",
    lastSeenAt: new Date(),
  });
  await oauth.upsertDeviceAccount("device-1", did);
  await oauth.setAuthorizedClient(did, client, {
    authorizedScopes: ["atproto"],
  });
  const request = async (id, extra) =>
    oauth.createRequest(id, {
      clientId: client,
      deviceId: "device-1",
      parameters: {
        scope: "atproto",
        redirect_uri: "https://client.example/cb",
      },
      expiresAt: new Date(Date.now() + 60_000),
      ...extra,
    });
  await oauth.runExchange(async () => {
    await request("request-used", {
      did,
      code: "code-1",
      approvalVersion: await approvalVersion(db, did, client),
    });
    await oauth.consumeRequestCode("code-1");
    await oauth.createToken(
      "token-1",
      {
        did,
        clientId: client,
        code: "code-1",
        scope: "atproto",
        deviceId: "device-1",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      "refresh-1",
    );
  });
  await request("request-open", {});
  for (const namespace of [
    "devices",
    "device-accounts",
    "grants",
    "requests",
    "tokens",
  ])
    written.add(`oauth:${namespace}`);

  // A legacy password session whose family names the account's own host.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  accounts.plcClient.getDocument = async () => ({});
  const legacy = await createLegacy({
    db,
    accounts,
    config: {
      jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
      issuer: "https://entryway.example",
      serviceDid: "did:web:entryway.example",
    },
  });
  await legacy.setPassword(did, "a long enough password");
  await legacy.createAccountSession(did);
  const [family] = await db.list("legacy:sessions");
  assert.equal(family.value.pdsDid, "did:web:one.example");
  for (const namespace of ["passwords", "sessions", "refresh"])
    written.add(`legacy:${namespace}`);

  // A migration proof, already consumed, that names a destination host.
  await db.set("security:challenges", "challenge-1", {
    id: "challenge-1",
    purpose: "account-migrate",
    did,
    email: "one@example.test",
    hash: "00",
    expiresAt: Date.now() + 60_000,
    attempts: 1,
    version: 1,
    consumedAt: Date.now(),
    data: { pdsId: "three", operationId: "operation-1" },
  });
  await db.set("security:versions", did, 1);
  await db.set("security:limits", "request/one@example.test/1", 1);
  for (const namespace of ["challenges", "versions", "limits"])
    written.add(`security:${namespace}`);

  const invites = await createInvites({
    db,
    accounts,
    config: { inviteCodeRequired: true },
  });
  const { code } = await invites.createInviteCode({ useCount: 2 });
  await invites.reserveInvite(code, "invitee@example.test");
  written.add("entryway:invites").add("entryway:invite-reservations");

  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: { deliver: async () => assert.fail("nothing is delivered") },
  });
  await mail.queueProof({
    email: "one@example.test",
    token: "challenge-selector-0001.12345678",
    purpose: "account-migrate",
  });
  const [queued] = await db.read("mail_outbox");
  assert.notEqual(queued.purpose, "sign-in");
  return written;
}

test("ordinary sign-in, OAuth, session, security, invite and mail state does not block an unrelated host", async (t) => {
  const f = await world(t);
  const written = await ordinaryState(f);
  // The rows exist, so the test cannot pass by having written nothing.
  const present = new Set(
    (await f.db.read("key_value_state")).map(({ namespace }) => namespace),
  );
  for (const namespace of written) assert.ok(present.has(namespace), namespace);
  assert.equal((await f.db.read("mail_outbox")).length, 1);
  await f.guard("three");
  // The account's own host is still refused as referenced, not as unmapped.
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("every host-free namespace is skipped without being read", async (t) => {
  const { db, accepted, run } = await world(t);
  const names = [
    ...Object.keys(hostFreeState.exact),
    ...Object.keys(hostFreeState.prefixes).map((prefix) => `${prefix}sample`),
  ];
  assert.ok(names.length >= 20);
  for (const [name, reason] of [
    ...Object.entries(hostFreeState.exact),
    ...Object.entries(hostFreeState.prefixes),
  ])
    assert.ok(reason.length > 10, `${name} states its reason`);
  for (const name of names) {
    await t.test(name, async () => {
      await accepted(async () => {
        await db.set(name, "arbitrary", {
          nested: [1, { pdsId: "three", url: "https://three.example" }],
          opaque: true,
        });
        // Not even JSON: a skipped row is never parsed.
        await run(
          sql`INSERT INTO key_value_state (namespace, key, value) VALUES (${name}, 'broken', '{')`,
        );
      });
    });
  }
});

test("state outside the host-free list stays unmapped", async (t) => {
  const { db, rolledBack, run } = await world(t);
  const verdict = (name, change) =>
    t.test(name, () => rolledBack(change, UNMAPPED));
  await verdict("a row in a namespace that is on no list", () =>
    db.set("unclassified-workflow", "entry", { opaque: true }),
  );
  // Near misses of the exact names and the two prefixes; `constructor` is an
  // inherited object property, not a listed name.
  for (const namespace of [
    "constructor",
    "oauth",
    "legacy",
    "oauthx:tokens",
    "legacy-x:sessions",
    "security:unknown-member",
    "browsers",
  ])
    await verdict(`the near miss ${namespace}`, () =>
      db.set(namespace, "entry", {}),
    );
  await verdict("a signup intent", () =>
    db.set("registration:intents", "someone@example.test", { pdsId: "one" }),
  );
  for (const namespace of [
    "migration:history",
    "migration:operations",
    "migration:snapshots",
  ])
    await verdict(`a row of ${namespace}`, () =>
      db.set(namespace, "entry", { phase: "complete" }),
    );
  await verdict("a pending deletion", () =>
    db.set(
      "security:deletion-authorizations",
      "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      {
        operationId: "operation-1",
      },
    ),
  );
  await verdict("a row of an undecoded product table", () =>
    db.insert("active_did_transfers", {
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      operation_id: "operation-1",
      transfer_kind: "arrival",
    }),
  );
  await verdict("an operation of an unknown kind", () =>
    run(sql`UPDATE authority_operations SET kind = 'no-such-kind'`),
  );
  for (const namespace of [
    "operations",
    "registration:host-references",
    "custody:refresh-pending",
  ])
    await verdict(`a ${namespace} row that names no operation`, () =>
      db.set(namespace, "entry", { id: "entry" }),
    );
});

test("a legacy session family that names the candidate's service DID is not a reference", async (t) => {
  const f = await world(t);
  await ordinaryState(f);
  const [family] = await f.db.list("legacy:sessions");
  // A copied value only: no account is placed on host `three`.
  await f.db.set("legacy:sessions", family.key, {
    ...family.value,
    pdsDid: "did:web:three.example",
  });
  await f.guard("three");
  // The same row says nothing about the host that really serves the account.
  await assert.rejects(f.guard("one"), EXISTS);
});
