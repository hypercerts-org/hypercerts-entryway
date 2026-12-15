import type * as plc from "@did-plc/lib";
import { and, eq } from "drizzle-orm";
import { DomainError } from "../../accounts/errors.js";
import type { OperationOwnership } from "../../accounts/operation-ownership.js";
import type { snapshotPdsRegistryVerifier } from "../../pds/registry-targets.mjs";
import { canonicalJson } from "../../plc/canonical.js";
import { isTransientPartialHoldReason } from "../../plc/departure-key-policy.js";
import { PlcError } from "../../plc/errors.js";
import type { CustodyObservation } from "../../plc/types.js";
import type { AuthorityDatabase } from "../connection.js";
import type { StoredRow } from "../executor.js";
import type { OperationClaim } from "../operation-ownership.port.js";
import { revokeDepartedAccountAuthority } from "./account-departure-cutoff.js";
import {
  checkDepartureEvidence,
  copyDepartureEvidence,
  type VerifiedDepartureCustody,
} from "./account-departure-evidence.js";
import {
  assertDepartureAdmission,
  departureFacts,
  departureIntent,
  parseAccountPayload,
  requireQualification,
  UnqualifiedDeparture,
} from "./account-departure-expectation.js";
import { createCustodyInventoryStorage } from "./migration-custody.js";
import type { createPdsPlacement } from "./pds-placement.js";

export {
  createAccountDepartureQueries,
  type AccountDepartureQueries,
  type CooperativeSignedRelease,
  type PreSignObservationRow,
} from "./account-departure-queries.js";

export type DepartureRecord = StoredRow<"account_departures">;
export type DepartureHoldRecord = StoredRow<"account_departure_holds">;

export type DepartureHoldInput = {
  reason: string;
  observedHeadCid?: string | null;
  /** Directory `createdAt` (epoch ms) of the move operation, when known. */
  movedAtMs?: number | undefined;
};

export async function readDepartureHold(
  db: AuthorityDatabase,
  did: string,
  hostingGeneration: number,
): Promise<DepartureHoldRecord | null> {
  if (
    typeof did !== "string" ||
    !Number.isSafeInteger(hostingGeneration) ||
    hostingGeneration < 1
  )
    return null;
  const t = db.tables;
  return (
    (
      await db.read("account_departure_holds", {
        where: and(
          eq(t.account_departure_holds.did, did),
          eq(t.account_departure_holds.hosting_generation, hostingGeneration),
        ),
        limit: 1,
      })
    )[0] ?? null
  );
}

export async function readCurrentDepartureHold(
  db: AuthorityDatabase,
  did: string,
): Promise<DepartureHoldRecord | null> {
  if (typeof did !== "string" || !did) return null;
  const t = db.tables;
  const [row] = await db.read("accounts", {
    where: eq(t.accounts.did, did),
    limit: 1,
  });
  if (!row) return null;
  return readDepartureHold(db, row.did, row.hosting_generation);
}

export type CooperativeDepartureCustody = {
  kind: "cooperative-plc-sign";
  registrationOperationId: string;
  placementAnchorCid: string;
  signingEventId: string;
  signingOperationId: string;
  preSignObservationId: string;
  predecessorCid: string;
  moveCid: string;
  observation: CustodyObservation;
};

export type UserKeySignedDepartureCustody = {
  kind: "user-key-signed";
  registrationOperationId: string;
  placementAnchorCid: string;
  predecessorCid: string;
  moveCid: string;
  signedMove: plc.Operation;
  observation: CustodyObservation;
};

export type DepartureCustody =
  | CooperativeDepartureCustody
  | UserKeySignedDepartureCustody;

export type DepartureEvidence = {
  did: string;
  hostingGeneration: number;
  custody: DepartureCustody;
  inactive: {
    method: "com.atproto.admin.getAccountInfo";
    did: string;
    hostId: string;
    effectiveRevision: number;
    serviceDid: string;
    requestOrigin: string;
    verifierPolicyGeneration: number;
    verifierPolicyFingerprint: string;
    deactivatedAt: string;
  };
  bracket: {
    headBefore: string;
    headAfter: string;
    beforeReadAtMs: number;
    inactiveReadAtMs: number;
    afterReadAtMs: number;
  };
};

export type ReadonlyDepartureExpectation = Readonly<{
  did: string;
  hostingGeneration: number;
  status: "active" | "deactivated";
  managedRotationKeys: readonly string[];
  accountComparison: Readonly<{
    hostId: string;
    email: string;
    handle: string;
    payloadDigest: string;
  }>;
  claimsDigest: string;
  bindingUserId: string | null;
  proofVersion: number;
  oauthApprovalGeneration: string | null;
  legacyPasswordRevision: string | null;
  source: Readonly<{
    hostId: string;
    savedRevision: number;
    effectiveRevision: number;
    serviceDid: string;
    publicUrl: string;
    plcEndpoint: string;
    internalUrl: string;
    lifecycleVersion: number;
    verifierPolicyGeneration: number;
    verifierPolicyFingerprint: string;
  }>;
  custodyBaseline: Readonly<{
    directoryUrl: string;
    observation: Readonly<{ id: string; headCid: string }> | null;
  }>;
  claim: Readonly<OperationClaim>;
  capturedAtMs: number;
  notAfterMs: number;
}>;

type VerifyDeparture = (
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
) => Promise<void>;

export type DepartureDependencies = {
  db: AuthorityDatabase;
  ownership: OperationOwnership;
  directoryUrl: string;
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  managedRotationKeys: readonly string[];
};

export type ObserveDepartureOptions = {
  /** When true (used by automatic background triggers), transient partial-move
   * states return `deferred` instead of persisting a terminal hold row. */
  deferTransientHolds?: boolean | undefined;
  /** Defer only `source-pds-not-deactivated`, and only while the directory's
   * move time is within this many milliseconds of the database clock (either
   * side, so a future-dated move cannot defer indefinitely). */
  deferInFlightMoveForMs?: number | undefined;
};

function defersHold(
  options: ObserveDepartureOptions,
  input: { reason: string; movedAtMs: number | undefined },
  nowMs: number,
): boolean {
  if (!isTransientPartialHoldReason(input.reason)) return false;
  if (options.deferTransientHolds) return true;
  const windowMs = options.deferInFlightMoveForMs;
  return (
    windowMs !== undefined &&
    input.reason === "source-pds-not-deactivated" &&
    input.movedAtMs !== undefined &&
    Math.abs(nowMs - input.movedAtMs) < windowMs
  );
}

type DepartureResult =
  | { kind: "unqualified" }
  | { kind: "deferred"; reason: string; observedHeadCid: string | null }
  | { kind: "held"; hold: DepartureHoldRecord }
  | { kind: "applied" | "already-settled"; record: DepartureRecord };

function cooperativeReceiptRefs(custody: DepartureCustody) {
  if (custody.kind !== "cooperative-plc-sign") {
    return {
      signing_operation_id: null,
      signing_event_id: null,
      pre_sign_observation_id: null,
    };
  }
  return {
    signing_operation_id: custody.signingOperationId,
    signing_event_id: custody.signingEventId,
    pre_sign_observation_id: custody.preSignObservationId,
  };
}

function buildDepartureReceipt(
  expected: ReadonlyDepartureExpectation,
  evidence: DepartureEvidence,
  verified: VerifiedDepartureCustody,
  cutoffAtMs: number,
  proofVersion: number,
): DepartureRecord {
  const { did, hostingGeneration, source, claim } = expected;
  const { custody, bracket, inactive } = evidence;
  return {
    did,
    hosting_generation: hostingGeneration,
    custody_kind: verified.custodyKind,
    signer_key: verified.signerKey,
    source_host_id: source.hostId,
    source_saved_revision: source.savedRevision,
    source_effective_revision: source.effectiveRevision,
    source_service_did: source.serviceDid,
    source_plc_endpoint: source.plcEndpoint,
    inactive_request_origin: inactive.requestOrigin,
    verifier_policy_generation: source.verifierPolicyGeneration,
    verifier_policy_fingerprint: source.verifierPolicyFingerprint,
    inactive_deactivated_at: inactive.deactivatedAt,
    placement_anchor_cid: custody.placementAnchorCid,
    predecessor_cid: custody.predecessorCid,
    move_cid: custody.moveCid,
    registration_operation_id: custody.registrationOperationId,
    ...cooperativeReceiptRefs(custody),
    settlement_operation_id: claim.operationId,
    settlement_attempt_id: claim.attemptId,
    settlement_fence: claim.fence,
    observation_id: custody.observation.id,
    head_before_cid: bracket.headBefore,
    head_after_cid: bracket.headAfter,
    before_read_at_ms: bracket.beforeReadAtMs,
    inactive_read_at_ms: bracket.inactiveReadAtMs,
    after_read_at_ms: bracket.afterReadAtMs,
    cutoff_at_ms: cutoffAtMs,
    proof_version: proofVersion,
  };
}

async function recordDepartureObservation(
  custodyStore: ReturnType<typeof createCustodyInventoryStorage>,
  did: string,
  observation: CustodyObservation,
): Promise<void> {
  try {
    await custodyStore.recordObservation(observation);
  } catch (error) {
    if (error instanceof PlcError && error.code === "CustodyConflict")
      throw new UnqualifiedDeparture();
    throw error;
  }
  const retained = (await custodyStore.getByDid(did))?.observation;
  requireQualification(
    retained?.eventId === observation.id &&
      retained.headCid === observation.snapshot.headCid,
  );
}

/** Internal, unmounted settlement, not detection. Trusted construction must
 * bind ownership and placement to this same database. The verifier alone
 * receives one admission per invocation; it must await it as its final action. */
export function createAccountDepartureSettlement(
  dependencies: DepartureDependencies,
  verify: VerifyDeparture,
): {
  observeAndSettle(
    did: string,
    options?: ObserveDepartureOptions,
  ): Promise<DepartureResult>;
  readDeparture(
    did: string,
    hostingGeneration: number,
  ): Promise<DepartureRecord | null>;
} {
  const deps = { ...dependencies };
  const { db, ownership } = deps;
  const t = db.tables;
  const custodyStore = createCustodyInventoryStorage(db);
  const account = async (did: string) =>
    (
      await db.read("accounts", {
        where: eq(t.accounts.did, did),
        limit: 1,
      })
    )[0];
  const readDeparture = async (did: string, hostingGeneration: number) => {
    if (
      typeof did !== "string" ||
      !Number.isSafeInteger(hostingGeneration) ||
      hostingGeneration < 1
    )
      return null;
    return (
      (
        await db.read("account_departures", {
          where: and(
            eq(t.account_departures.did, did),
            eq(t.account_departures.hosting_generation, hostingGeneration),
          ),
          limit: 1,
        })
      )[0] ?? null
    );
  };

  // Called in a transaction: a currently departed account never authorizes
  // work, even if a fixture or a contradictory row has no matching receipt.
  async function currentReceipt(row: StoredRow<"accounts">) {
    const receipt = await readDeparture(row.did, row.hosting_generation);
    const payload = parseAccountPayload(row);
    if (
      (row.status === "departed" &&
        (!receipt ||
          payload.status !== "departed" ||
          "deleteAfter" in payload ||
          receipt.source_host_id !== row.pds_id ||
          receipt.source_saved_revision !== payload.pdsRevision)) ||
      (row.status !== "departed" && (receipt || payload.status === "departed"))
    )
      throw new DomainError(
        "IdentityConflict",
        409,
        "Account status and departure receipt disagree",
      );
    return receipt;
  }

  async function settle(
    expected: ReadonlyDepartureExpectation,
    evidence: DepartureEvidence,
    assertOpen: () => void,
  ): Promise<DepartureRecord> {
    return db.transact(async () => {
      const {
        did,
        claim,
        capturedAtMs: _captured,
        notAfterMs,
        ...facts
      } = expected;
      assertOpen();
      const row = await account(did);
      requireQualification(
        facts.hostingGeneration === 1 &&
          row?.hosting_generation === facts.hostingGeneration,
      );
      await assertDepartureAdmission(db, did, claim);
      requireQualification(!(await currentReceipt(row)));
      requireQualification(
        !(await readDepartureHold(db, did, facts.hostingGeneration)),
      );
      const current = await departureFacts(deps, row);
      requireQualification(
        canonicalJson(current) === canonicalJson({ did, ...facts }),
      );
      const verified = await checkDepartureEvidence(
        db,
        expected,
        evidence,
        await db.databaseTime(),
      );
      const { custody, bracket } = evidence;
      const { observation } = custody;
      // A prior audit's ID never becomes a new current observation by replay.
      requireQualification(
        !(await custodyStore.getObservation(observation.id)),
      );
      assertOpen();
      await recordDepartureObservation(custodyStore, did, observation);
      const { deleteAfter: _deadline, ...payload } = parseAccountPayload(row);
      const changed = await db.update(
        "accounts",
        {
          status: "departed",
          data: JSON.stringify({ ...payload, status: "departed" }),
        },
        and(
          eq(t.accounts.did, did),
          eq(t.accounts.hosting_generation, facts.hostingGeneration),
          eq(t.accounts.status, facts.status),
        )!,
      );
      requireQualification(changed === 1);
      const proofVersion = await revokeDepartedAccountAuthority(db, did);
      const cutoffAtMs = await db.databaseTime();
      requireQualification(
        bracket.afterReadAtMs <= cutoffAtMs && cutoffAtMs < notAfterMs,
      );
      const receipt = buildDepartureReceipt(
        expected,
        evidence,
        verified,
        cutoffAtMs,
        proofVersion,
      );
      await db.insert("account_departures", receipt);
      await assertDepartureAdmission(db, did, claim);
      requireQualification((await db.databaseTime()) < notAfterMs);
      assertOpen();
      return receipt;
    });
  }

  function copyHoldInput(input: unknown): {
    reason: string;
    observedHeadCid: string | null;
    movedAtMs: number | undefined;
  } {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new UnqualifiedDeparture();
    const {
      reason,
      observedHeadCid = null,
      movedAtMs,
    } = input as Record<string, unknown>;
    if (
      typeof reason !== "string" ||
      reason.trim().length === 0 ||
      reason.length > 128 ||
      (observedHeadCid !== null &&
        (typeof observedHeadCid !== "string" ||
          observedHeadCid.length === 0)) ||
      (movedAtMs !== undefined &&
        (typeof movedAtMs !== "number" || !Number.isFinite(movedAtMs)))
    )
      throw new UnqualifiedDeparture();
    return {
      reason: reason.trim(),
      observedHeadCid,
      movedAtMs: movedAtMs as number | undefined,
    };
  }

  async function recordHold(
    expected: ReadonlyDepartureExpectation,
    input: { reason: string; observedHeadCid: string | null },
    assertOpen: () => void,
  ): Promise<DepartureHoldRecord> {
    return db.transact(async () => {
      const {
        did,
        claim,
        capturedAtMs: _captured,
        notAfterMs,
        ...facts
      } = expected;
      assertOpen();
      const row = await account(did);
      requireQualification(row?.hosting_generation === facts.hostingGeneration);
      await assertDepartureAdmission(db, did, claim);
      requireQualification(!(await currentReceipt(row)));
      const current = await departureFacts(deps, row);
      requireQualification(
        canonicalJson(current) === canonicalJson({ did, ...facts }),
      );
      const now = await db.databaseTime();
      requireQualification(now < notAfterMs);
      const existing = await readDepartureHold(
        db,
        did,
        facts.hostingGeneration,
      );
      const holdRow: DepartureHoldRecord = {
        did,
        hosting_generation: facts.hostingGeneration,
        source_host_id: expected.source.hostId,
        source_revision: expected.source.savedRevision,
        operation_id: claim.operationId,
        reason: input.reason,
        observed_head_cid: input.observedHeadCid,
        created_at_ms: existing ? existing.created_at_ms : now,
        updated_at_ms: existing ? Math.max(existing.updated_at_ms, now) : now,
      };
      if (existing) {
        const changed = await db.update(
          "account_departure_holds",
          {
            source_host_id: holdRow.source_host_id,
            source_revision: holdRow.source_revision,
            operation_id: holdRow.operation_id,
            reason: holdRow.reason,
            observed_head_cid: holdRow.observed_head_cid,
            updated_at_ms: holdRow.updated_at_ms,
          },
          and(
            eq(t.account_departure_holds.did, did),
            eq(
              t.account_departure_holds.hosting_generation,
              facts.hostingGeneration,
            ),
          )!,
        );
        requireQualification(changed === 1);
      } else {
        await db.insert("account_departure_holds", holdRow);
      }
      await assertDepartureAdmission(db, did, claim);
      requireQualification((await db.databaseTime()) < notAfterMs);
      assertOpen();
      return holdRow;
    });
  }

  async function verifyAndSettle(
    expected: ReadonlyDepartureExpectation,
    options: ObserveDepartureOptions = {},
  ): Promise<DepartureResult> {
    let open = true;
    let used = false;
    let holdUsed = false;
    let settled: DepartureRecord | undefined;
    let held: DepartureHoldRecord | undefined;
    let deferred:
      | { reason: string; observedHeadCid: string | null }
      | undefined;
    let admission: Promise<DepartureRecord> | undefined;
    let holdAdmission: Promise<DepartureHoldRecord> | undefined;
    const assertOpen = () => requireQualification(open);
    const admit = (input: DepartureEvidence): Promise<DepartureRecord> => {
      if (!open || used || holdUsed)
        return Promise.reject(new UnqualifiedDeparture());
      // Copying can synchronously evaluate accessors, so reserve before copying.
      used = true;
      admission = (async () => {
        const record = await settle(
          expected,
          copyDepartureEvidence(input),
          assertOpen,
        );
        settled = record;
        return record;
      })();
      // Attach a handler immediately even if the verifier forgets to await.
      void admission.catch(() => undefined);
      return admission;
    };
    const hold = (input: DepartureHoldInput): Promise<DepartureHoldRecord> => {
      if (!open || holdUsed || settled)
        return Promise.reject(new UnqualifiedDeparture());
      holdUsed = true;
      const cleaned = copyHoldInput(input);
      if (defersHold(options, cleaned, expected.capturedAtMs)) {
        deferred = {
          reason: cleaned.reason,
          observedHeadCid: cleaned.observedHeadCid,
        };
        return Promise.resolve({
          did: expected.did,
          hosting_generation: expected.hostingGeneration,
          source_host_id: expected.source.hostId,
          source_revision: expected.source.savedRevision,
          operation_id: expected.claim.operationId,
          reason: cleaned.reason,
          observed_head_cid: cleaned.observedHeadCid,
          created_at_ms: expected.capturedAtMs,
          updated_at_ms: expected.capturedAtMs,
        });
      }
      holdAdmission = (async () => {
        const record = await recordHold(expected, cleaned, assertOpen);
        held = record;
        return record;
      })();
      void holdAdmission.catch(() => undefined);
      return holdAdmission;
    };
    let failure: { error: unknown } | undefined;
    try {
      await verify(expected, admit, hold);
    } catch (error) {
      failure = { error };
    } finally {
      open = false;
      // A verifier that returns with work in flight cannot leave a detached
      // settlement or hold running after ownership is released.
      await admission?.catch(() => undefined);
      await holdAdmission?.catch(() => undefined);
    }
    if (settled) return { kind: "applied", record: settled };
    if (deferred) return { kind: "deferred", ...deferred };
    if (held) return { kind: "held", hold: held };
    if (failure) throw failure.error;
    if (holdAdmission) return { kind: "held", hold: await holdAdmission };
    if (admission) return { kind: "applied", record: await admission };
    return { kind: "unqualified" };
  }

  async function isOperationComplete(operationId: string): Promise<boolean> {
    const [operation] = await db.read("authority_operations", {
      where: eq(t.authority_operations.id, operationId),
      limit: 1,
    });
    return operation?.state === "complete" && !operation.pending;
  }

  async function readPriorSettlementOrHold(
    row: StoredRow<"accounts">,
  ): Promise<
    | { kind: "already-settled"; record: DepartureRecord }
    | { kind: "held"; hold: DepartureHoldRecord }
    | null
  > {
    const receipt = await currentReceipt(row);
    if (receipt) return { kind: "already-settled", record: receipt };
    const hold = await readDepartureHold(db, row.did, row.hosting_generation);
    if (hold) return { kind: "held", hold };
    return null;
  }

  async function captureExpectation(
    did: string,
  ): Promise<
    { outcome: DepartureResult } | { expected: ReadonlyDepartureExpectation }
  > {
    return db.transact(async () => {
      const row = await account(did);
      requireQualification(row);
      const prior = await readPriorSettlementOrHold(row);
      if (prior) return { outcome: prior };
      const claim = ownership.currentClaim;
      requireQualification(claim);
      const notAfterMs = await assertDepartureAdmission(db, did, claim);
      const facts = await departureFacts(deps, row);
      const capturedAtMs = await db.databaseTime();
      requireQualification(capturedAtMs < notAfterMs);
      return {
        expected: Object.freeze({
          ...facts,
          managedRotationKeys: Object.freeze([...facts.managedRotationKeys]),
          accountComparison: Object.freeze(facts.accountComparison),
          source: Object.freeze(facts.source),
          custodyBaseline: Object.freeze({
            ...facts.custodyBaseline,
            observation:
              facts.custodyBaseline.observation &&
              Object.freeze(facts.custodyBaseline.observation),
          }),
          claim: Object.freeze({ ...claim }),
          capturedAtMs,
          notAfterMs,
        }),
      };
    });
  }

  return {
    readDeparture,
    async observeAndSettle(did, options) {
      if (ownership.currentClaim)
        throw new DomainError(
          "OperationScopeMismatch",
          409,
          "Departure cannot inherit an operation",
        );
      if (typeof did !== "string" || !/^did:plc:[a-z2-7]{24}$/.test(did))
        return { kind: "unqualified" };
      const prior = await db.transact(async () => {
        const row = await account(did);
        if (!row) return null;
        const stored = await readPriorSettlementOrHold(row);
        if (!stored) return null;
        const operationId =
          stored.kind === "held"
            ? stored.hold.operation_id
            : stored.record.settlement_operation_id;
        return (await isOperationComplete(operationId)) ? stored : null;
      });
      if (prior) return prior;
      return ownership.accountStep(did, departureIntent(did), async () => {
        try {
          const captured = await captureExpectation(did);
          if ("outcome" in captured) return captured.outcome;
          return await verifyAndSettle(captured.expected, options);
        } catch (error) {
          if (error instanceof UnqualifiedDeparture)
            return { kind: "unqualified" };
          throw error;
        }
      });
    },
  };
}
