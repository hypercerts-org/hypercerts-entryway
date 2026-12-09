import { and, eq } from "drizzle-orm";
import { DomainError } from "../../accounts/errors.js";
import type { OperationOwnership } from "../../accounts/operation-ownership.js";
import type { snapshotPdsRegistryVerifier } from "../../pds/registry-targets.mjs";
import { canonicalJson } from "../../plc/canonical.js";
import { PlcError } from "../../plc/errors.js";
import type { CustodyObservation } from "../../plc/types.js";
import type { AuthorityDatabase } from "../connection.js";
import type { StoredRow } from "../executor.js";
import type { OperationClaim } from "../operation-ownership.port.js";
import { revokeDepartedAccountAuthority } from "./account-departure-cutoff.js";
import {
  checkDepartureEvidence,
  copyDepartureEvidence,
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

export type DepartureEvidence = {
  did: string;
  hostingGeneration: number;
  custody: {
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
) => Promise<void>;

export type DepartureDependencies = {
  db: AuthorityDatabase;
  ownership: OperationOwnership;
  directoryUrl: string;
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
};

type DepartureResult =
  | { kind: "unqualified" }
  | { kind: "applied" | "already-settled"; record: DepartureRecord };

/** Internal, unmounted settlement, not detection. Trusted construction must
 * bind ownership and placement to this same database. The verifier alone
 * receives one admission per invocation; it must await it as its final action. */
export function createAccountDepartureSettlement(
  dependencies: DepartureDependencies,
  verify: VerifyDeparture,
): {
  observeAndSettle(did: string): Promise<DepartureResult>;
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
      requireQualification(row?.hosting_generation === facts.hostingGeneration);
      await assertDepartureAdmission(db, did, claim);
      requireQualification(!(await currentReceipt(row)));
      const current = await departureFacts(deps, row);
      requireQualification(
        canonicalJson(current) === canonicalJson({ did, ...facts }),
      );
      await checkDepartureEvidence(
        db,
        expected,
        evidence,
        await db.databaseTime(),
      );
      const { custody, bracket, inactive } = evidence;
      const { observation } = custody;
      // A prior audit's ID never becomes a new current observation by replay.
      requireQualification(
        !(await custodyStore.getObservation(observation.id)),
      );
      assertOpen();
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
      const { source } = expected;
      const receipt: DepartureRecord = {
        did,
        hosting_generation: facts.hostingGeneration,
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
        signing_operation_id: custody.signingOperationId,
        signing_event_id: custody.signingEventId,
        pre_sign_observation_id: custody.preSignObservationId,
        settlement_operation_id: claim.operationId,
        settlement_attempt_id: claim.attemptId,
        settlement_fence: claim.fence,
        observation_id: observation.id,
        head_before_cid: bracket.headBefore,
        head_after_cid: bracket.headAfter,
        before_read_at_ms: bracket.beforeReadAtMs,
        inactive_read_at_ms: bracket.inactiveReadAtMs,
        after_read_at_ms: bracket.afterReadAtMs,
        cutoff_at_ms: cutoffAtMs,
        proof_version: proofVersion,
      };
      await db.insert("account_departures", receipt);
      await assertDepartureAdmission(db, did, claim);
      requireQualification((await db.databaseTime()) < notAfterMs);
      assertOpen();
      return receipt;
    });
  }

  async function verifyAndSettle(
    expected: ReadonlyDepartureExpectation,
  ): Promise<DepartureResult> {
    let open = true;
    let used = false;
    let settled: DepartureRecord | undefined;
    let admission: Promise<DepartureRecord> | undefined;
    const assertOpen = () => requireQualification(open);
    const admit = (input: DepartureEvidence): Promise<DepartureRecord> => {
      if (!open || used) return Promise.reject(new UnqualifiedDeparture());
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
    let failure: { error: unknown } | undefined;
    try {
      await verify(expected, admit);
    } catch (error) {
      failure = { error };
    } finally {
      open = false;
      // A verifier that returns with work in flight cannot leave a detached
      // settlement running after ownership is released.
      await admission?.catch(() => undefined);
    }
    if (settled) return { kind: "applied", record: settled };
    if (failure) throw failure.error;
    if (!admission) return { kind: "unqualified" };
    return { kind: "applied", record: await admission };
  }

  return {
    readDeparture,
    async observeAndSettle(did) {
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
        return row ? currentReceipt(row) : null;
      });
      if (prior) return { kind: "already-settled", record: prior };
      return ownership.accountStep(did, departureIntent(did), async () => {
        try {
          const captured = await db.transact(async () => {
            const row = await account(did);
            requireQualification(row);
            const receipt = await currentReceipt(row);
            if (receipt) return { receipt } as const;
            const claim = ownership.currentClaim;
            requireQualification(claim);
            const notAfterMs = await assertDepartureAdmission(db, did, claim);
            const facts = await departureFacts(deps, row);
            const capturedAtMs = await db.databaseTime();
            requireQualification(capturedAtMs < notAfterMs);
            return {
              expected: Object.freeze({
                ...facts,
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
            } as const;
          });
          if (captured.receipt)
            return { kind: "already-settled", record: captured.receipt };
          return await verifyAndSettle(captured.expected);
        } catch (error) {
          if (error instanceof UnqualifiedDeparture)
            return { kind: "unqualified" };
          throw error;
        }
      });
    },
  };
}
