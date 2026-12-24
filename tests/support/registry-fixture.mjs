import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createAuthorityPhase } from "../../dist/src/database/drizzle/authority-phase.js";
import { createPdsPlacement } from "../../dist/src/database/drizzle/pds-placement.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";

/** Passing outbound stock-check observation shared by every seeded host. */
export const passingRegistryObservation = {
  publicDidOk: true,
  internalDidOk: true,
  publicMetadataOk: true,
  internalMetadataOk: true,
  adminAttempted: true,
  adminOk: true,
  reason: "ok",
};

export { placementClaimVerifier } from "../../dist/src/database/drizzle/pds-placement.js";

/** Insert a synthetic account row through the real placement authority — the
 * claim, reservation and first dispatch that registration itself performs —
 * so a placement-guarded account storage admits a test-written row. `ports`
 * is { db, placement, ownership, storage }; `row.pdsId` must name a seeded,
 * enabled host. Storage failures propagate after settling the fixture marker;
 * no external PDS request is made by this helper. */
export async function insertPlacedAccount(ports, row) {
  return withPlacedAccountWrite(ports, row, (placed) =>
    ports.storage.insertAccount({ ...row, ...placed }),
  );
}

/** Test maintainers exercising storage writes can use this admitted placement
 * context for insert or import finalization. It dispatches a fixture marker,
 * not a PDS request; the callback receives the reserved host tuple. Call the
 * raw storage instead when testing absent or mismatched placement authority. */
export async function withPlacedAccountWrite(ports, row, write) {
  if (!row.pdsId) throw new Error("Fixture account requires a pinned pdsId");
  const { db, placement, ownership } = ports;
  return ownership.run(
    `account:${row.did}`,
    { kind: "fixture-account", request: {}, completeOnReturn: true },
    async () => {
      const claim = ownership.currentClaim;
      const reservation = await placement.reserve(
        claim,
        "registration",
        createHash("sha256").update(row.did).digest("hex"),
        ["create-account"],
        row.pdsId,
      );
      const outcome = await placement.beginFirstDispatch(
        claim,
        reservation.id,
        {
          step: "create-account",
          target: reservation.public_target,
          method: "com.atproto.server.createAccount",
          intent: {},
          intentDigest: createHash("sha256")
            .update(`fixture:${row.did}`)
            .digest("hex"),
        },
      );
      if (outcome.kind !== "dispatched")
        throw new Error(`Fixture placement ${outcome.kind}`);
      // No request leaves the fixture. Acknowledge the dispatch marker before
      // the local storage transaction, including when that transaction fails.
      await createOperationOwnershipStore(db).acknowledgeExternal(
        claim,
        outcome.attempt,
        null,
      );
      try {
        return await write({
          pdsId: reservation.host_id,
          pdsUrl: reservation.public_target,
          pdsRevision: reservation.revision,
        });
      } catch (error) {
        // Storage owns its rollback. There is no uncertain PDS work to resume;
        // settle this test admission while preserving the original failure.
        try {
          await ownership.checkpoint("complete", null, false);
        } catch {
          // Preserve the storage error even if the fixture lease was lost.
        }
        throw error;
      }
    },
  );
}

/** Trust recorded in the seeded host manifests. Placements built through the
 * returned factory reuse it, so stored fingerprints stay verifiable. */
const fixtureTrust = {
  issuer: "https://entryway.example",
  serviceDid: "did:web:entryway.example",
  jwtPublicKeyHex: "public",
  plcRotationKeyDid: "did:key:fixture",
};

/**
 * Seed an empty registry authority with associated, enabled hosts.
 *
 * Must run on a `registry-bootstrap` database before any product row is
 * written: association in the bootstrap phase requires an empty product
 * authority. Each host goes through stage → outbound check → attest →
 * associate (or the fixture-only staged association below), then the phase
 * activates and two passing health samples enable the host.
 *
 * hosts: [{ id, did, url, internalUrl, order?, adminPassword?,
 *           stagedIncomingMigration? }]. `adminPassword` becomes the host's
 * outbound credential so fixtures can assert the sent Basic authorization.
 *
 * options: trust (public manifest trust; defaults to synthetic fixture trust),
 * enable (health samples + lifecycle enable, default true),
 * activate (authority phase to registry-serving, default true), verifier
 * ({ targets, ca }; defaults to the host origins dialled at 127.0.0.1 with a
 * fixture CA), policy ((revision) => fingerprint override), keyring (parsed
 * registry keyring; defaults to a fresh random key), outboundCheck
 * ((revision, outboundPassword) => observation; defaults to a passing
 * synthetic observation) and healthProbe ((revision) => { publicOk,
 * internalOk }; defaults to passing samples). Live harnesses pass the product
 * check and probe so the seeded rows record real observations; a check that
 * does not report `ok` fails the seed.
 *
 * Returns { keyring, trust, verifier, policyFor, registry, checks, enrollment,
 * health, lifecycle, phase, credentials, sampleHealth, placement }, where
 * `credentials` maps host id to the effective { adminPassword, inboundToken },
 * `sampleHealth(hostId, observation, samples)` records that many health samples
 * and `placement(connection = db)` builds a matching createPdsPlacement.
 */
export async function seedRegistry(db, hosts, options = {}) {
  const {
    trust = fixtureTrust,
    enable = true,
    activate = true,
    verifier = {
      targets: new Map(
        [
          ...new Set(
            hosts.flatMap((host) =>
              [host.url, host.internalUrl ?? host.url].map(
                (value) => new URL(value).origin,
              ),
            ),
          ),
        ].map((origin) => [origin, ["127.0.0.1"]]),
      ),
      ca: Buffer.from("fixture"),
    },
    policy,
    keyring = parsePdsRegistryKeyring({
      activeKeyId: "seed",
      keys: { seed: randomBytes(32).toString("base64") },
    }),
    outboundCheck = async () => passingRegistryObservation,
    healthProbe = async () => ({ publicOk: true, internalOk: true }),
  } = options;
  const policyFor =
    policy ?? ((revision) => pdsVerifierPolicy(revision, verifier));
  const registry = createPdsRegistry(db, keyring, () => trust);
  const checks = createPdsOutboundCheckStore(db, () => trust, policyFor);
  const enrollment = createPdsEnrollment(db, registry, checks);
  const health = createPdsHealthStore(db);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => trust,
    policyFor,
  );
  const phase = createAuthorityPhase(db, lifecycle, async () => {});
  const credentials = {};
  for (const [index, host] of hosts.entries()) {
    const secret = {
      adminPassword:
        host.adminPassword ?? randomBytes(24).toString("base64url"),
      inboundToken: randomBytes(32).toString("base64url"),
    };
    credentials[host.id] = secret;
    await registry.stageHostWithCredentials(
      {
        host: {
          hostId: host.id,
          serviceDid: host.did,
          publicUrl: host.url,
          internalUrl: host.internalUrl ?? host.url,
          order: host.order ?? index,
          ...(host.stagedIncomingMigration === true
            ? { stagedIncomingMigration: true }
            : {}),
        },
        credentials: {
          outboundPassword: secret.adminPassword,
          inboundToken: secret.inboundToken,
        },
      },
      0,
      `seed-stage-${host.id}`,
    );
    const attempt = await checks.begin(host.id, 1);
    const receipt = await checks.complete(
      host.id,
      1,
      attempt.attemptId,
      await outboundCheck(attempt.revision, secret.adminPassword),
    );
    if (receipt.reason !== "ok")
      throw new Error(
        `Registry check failed for ${host.id}: ${receipt.reason}`,
      );
    if (host.stagedIncomingMigration === true) {
      // Fixture-only: a staged revision cannot pass the operator attest or
      // associate checks, so the association rows are written directly to
      // model a host already associated under a staged contract. The operator
      // path for staged mode is the mode change on an associated host.
      await associateStagedRevision(db, host.id, 1, receipt);
    } else {
      const attestation = await enrollment.attest(host.id, {
        revision: 1,
        receiptId: receipt.receiptId,
        idempotencyKey: `seed-attest-${host.id}`,
        emptyStock: true,
        manifestApplied: true,
        callbackCredentialApplied: true,
        // An attestation declaration, not an observation: seeding measures no
        // restart. Contract fixtures run no PDS; live enrollment attests real
        // hosts through the same path.
        restartedBeforeCheck: true,
      });
      await enrollment.associate(host.id, {
        revision: 1,
        attestationId: attestation.attestationId,
        idempotencyKey: `seed-associate-${host.id}`,
      });
    }
  }
  const sampleHealth = async (hostId, observation, samples) => {
    const revision = await registry.readHostRevision(hostId, 1);
    for (let sample = 0; sample < samples; sample++)
      await health.complete(
        await health.claim(hostId, 1, 30_000, 0, policyFor(revision)),
        await observation(revision),
      );
  };
  if (activate) await phase.activate(1, "seed-activate");
  if (enable)
    for (const host of hosts) {
      await sampleHealth(host.id, healthProbe, 2);
      await lifecycle.transition(
        host.id,
        "enable",
        1,
        0,
        `seed-enable-${host.id}`,
      );
    }
  return {
    keyring,
    trust,
    verifier,
    policyFor,
    registry,
    checks,
    enrollment,
    health,
    lifecycle,
    phase,
    credentials,
    sampleHealth,
    placement: (connection = db) =>
      createPdsPlacement(connection, () => trust, policyFor, keyring),
  };
}

/** Fixture-only association of a staged revision, bypassing the operator
 * attest/associate checks that refuse a staged manifest. */
async function associateStagedRevision(db, hostId, revision, receipt) {
  const snapshot = {
    revision: receipt.revision,
    direction: receipt.direction,
    receiptId: receipt.receiptId,
    generation: receipt.generation,
    manifestFingerprint: receipt.manifestFingerprint,
    verifierVersion: receipt.verifierVersion,
    verifierPolicyFingerprint: receipt.verifierPolicyFingerprint,
    verifierPolicyGeneration: receipt.verifierPolicyGeneration,
    observedAt: receipt.observedAt,
    completedAt: receipt.completedAt,
    expiresAt: receipt.expiresAt,
    expired: receipt.expired,
    publicDidOk: receipt.publicDidOk,
    internalDidOk: receipt.internalDidOk,
    publicMetadataOk: receipt.publicMetadataOk,
    internalMetadataOk: receipt.internalMetadataOk,
    adminAttempted: receipt.adminAttempted,
    adminOk: receipt.adminOk,
    reason: receipt.reason,
  };
  await db.transact(async () => {
    const now = await db.databaseTime();
    const attestationId = randomUUID();
    await db.insert("pds_host_enrollment_events", {
      id: attestationId,
      host_id: hostId,
      revision,
      kind: "attest",
      principal_class: "global-admin",
      idempotency_key: `seed-attest-${hostId}`,
      request: JSON.stringify([
        revision,
        receipt.receiptId,
        true,
        true,
        true,
        true,
      ]),
      receipt_id: receipt.receiptId,
      attestation_id: attestationId,
      generation: receipt.generation,
      policy_generation: receipt.verifierPolicyGeneration,
      manifest_fingerprint: receipt.manifestFingerprint,
      receipt_snapshot: JSON.stringify(snapshot),
      expires_at: receipt.expiresAt,
      created_at: now,
      result: JSON.stringify({
        attestationId,
        hostId,
        revision,
        receiptId: receipt.receiptId,
        expiresAt: receipt.expiresAt,
        association: "unassociated",
        inbound: "unproven",
      }),
    });
    const changed = await db.update(
      "pds_hosts",
      { association: "associated", active_revision: revision },
      and(
        eq(db.tables.pds_hosts.id, hostId),
        eq(db.tables.pds_hosts.revision, revision),
        eq(db.tables.pds_hosts.association, "unassociated"),
      ),
    );
    if (changed !== 1) throw new Error("PdsEnrollmentConflict");
    await db.insert("pds_host_enrollment_events", {
      id: randomUUID(),
      host_id: hostId,
      revision,
      kind: "associate",
      principal_class: "global-admin",
      idempotency_key: `seed-associate-${hostId}`,
      request: JSON.stringify([revision, attestationId]),
      receipt_id: receipt.receiptId,
      attestation_id: attestationId,
      generation: receipt.generation,
      policy_generation: receipt.verifierPolicyGeneration,
      manifest_fingerprint: receipt.manifestFingerprint,
      receipt_snapshot: JSON.stringify(snapshot),
      expires_at: receipt.expiresAt,
      created_at: now,
      result: JSON.stringify({
        hostId,
        revision,
        attestationId,
        association: "associated",
        lifecycle: "disabled",
        inbound: "unproven",
      }),
    });
  });
}

/** Test maintainers pass this synthetic registry context over worker IPC.
 * It contains fixture credentials only; never use it for deployment keyrings. */
export function registryWorkerContext(seeded) {
  return {
    keyring: {
      activeKeyId: seeded.keyring.activeKeyId,
      keys: Object.fromEntries(
        [...seeded.keyring.keys].map(([id, key]) => [
          id,
          key.toString("base64"),
        ]),
      ),
    },
    trust: seeded.trust,
    verifier: {
      targets: [...seeded.verifier.targets],
      ca: seeded.verifier.ca.toString("base64"),
    },
  };
}

/** Rebuild the same placement authority in an independent fixture worker. */
export function restoreRegistryWorkerContext(db, context) {
  const keyring = parsePdsRegistryKeyring(context.keyring);
  const verifier = {
    targets: new Map(context.verifier.targets),
    ca: Buffer.from(context.verifier.ca, "base64"),
  };
  return {
    verifier,
    placement: createPdsPlacement(
      db,
      () => context.trust,
      (revision) => pdsVerifierPolicy(revision, verifier),
      keyring,
    ),
  };
}

/** Test maintainers composing protocol-only account doubles reuse real registry
 * lookups, including the saved revision/URL check; no account storage is faked
 * by this projection. Callers remain responsible for their account rows. */
export function registryAccountResources(placement) {
  const resourceFor = async (row) => {
    const resource = await placement.resolveCurrent(row.pdsId, row.pdsRevision);
    return resource?.url === row.pdsUrl ? resource : undefined;
  };
  return {
    placement,
    resourceFor,
    associatedPds: () => placement.associatedResources(),
    pdsFor: resourceFor,
  };
}
