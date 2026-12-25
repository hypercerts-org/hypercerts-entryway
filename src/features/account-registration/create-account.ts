import {
  kemKeyResult,
  noExternalResult,
  signingKeyResult,
} from "../../accounts/operation-ownership.js";
import { cidForCbor } from "@atproto/common";
import type { CustodyInventoryTransactor } from "../../database/custody.port.js";
import * as plc from "@did-plc/lib";
import { genesisRotationKeys, registryPlcEndpoint } from "../../plc/policy.js";
import { HttpError } from "../../http/http-error.mjs";
import {
  registrationInputSchema,
  type RegistrationInput,
} from "../../accounts/input-schema.js";
import { registryXrpc } from "../../pds/client.mjs";
import {
  isReservedKemKey,
  reportsNoKemReservation,
  reserveKemKeyMethod,
} from "../../pds/xrpc-response.js";
import {
  authorizeRegistryAttempt,
  authorizeRegistryTarget,
} from "../../pds/registry-policy.mjs";
import { registryPdsFetch } from "../../pds/registry-transport.mjs";
import { createPendingArrivalGuard } from "../../accounts/pending-arrival.js";

import type {
  OperationClaim,
  ExternalAttemptInput,
  ExternalAttempt,
} from "../../database/operation-ownership.port.js";
import type { PdsHostRevision } from "../../database/pds-registry.port.js";
import type { AuthorityDatabase } from "../../database/connection.js";
import type { AccountRow } from "../../accounts/types.js";
import type {
  AccountReader,
  AccountTransactor,
} from "../../database/accounts.port.js";
import type { createOperationOwnership } from "../../accounts/operation-ownership.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";
interface ProvisionPolicy {
  reserve(
    inviteCode: string | undefined,
    email: string,
    options: { hostId: string; operationId: string },
  ): Promise<void>;
  complete(row: AccountRow): Promise<void>;
}
interface RegistrationIdentity {
  kind: "better-auth";
  userId: string;
  email: string;
}
type ProvisionInput = RegistrationInput & {
  registrationIdentity?: RegistrationIdentity;
};
type SavedIntent = RegistrationInput & {
  authorityOperationId: string;
  registrationIdentity?: Partial<RegistrationIdentity>;
};
function invalidProvenance(): HttpError {
  return new HttpError(
    503,
    "RegistrationProvenanceInvalid",
    "The saved registration owner cannot be verified",
  );
}
function sameIdentity(
  a: RegistrationIdentity | undefined,
  b: RegistrationIdentity | undefined,
): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
interface PlacedPds {
  id: string;
  url: string;
  internalUrl: string;
  stagedIncomingMigration?: boolean;
}
interface Context {
  db: AuthorityDatabase;
  custody: CustodyInventoryTransactor;
  config: {
    plcRecoveryKeyDid: string;
  };
  plcSigner: Secp256k1MigrationPlcSigner;
  plcClient: plc.Client;
  observeCustody?(did: string): Promise<unknown>;
  storage: AccountTransactor;
  save(row: AccountRow): Promise<void>;
  claimHandle(handle: string, did: string): Promise<void>;
  validateHandle(handle: string, did?: string): Promise<void>;
  journal(operation: {
    id: string;
    kind: string;
    did: string;
    phase: string;
    at: Date;
    registrationIdentity?: RegistrationIdentity;
  }): Promise<void>;
  ownership: ReturnType<typeof createOperationOwnership>;
  registryVerifier: Parameters<typeof registryPdsFetch>[2];
  registryTransport?: typeof registryPdsFetch;
  placement: {
    select(): Promise<string | undefined>;
    resolveAuthenticated(
      hostId: string,
      revision: number,
      actualPolicy: (revision: PdsHostRevision) => string | undefined,
    ): Promise<
      | { id: string; url: string; internalUrl: string; revision: number }
      | undefined
    >;
    resolve(
      hostId: string,
      revision?: number,
    ): Promise<
      | {
          id: string;
          url: string;
          internalUrl: string;
          stagedIncomingMigration?: boolean;
        }
      | undefined
    >;
    read(claim: OperationClaim): Promise<
      | {
          id: string;
          host_id: string;
          target: string;
          public_target: string;
          revision: number;
          state: string;
        }
      | undefined
    >;
    reserve(
      claim: OperationClaim,
      purpose: string,
      intent: string,
      targetSteps: readonly string[],
      requestedHostId?: string,
    ): Promise<{
      id: string;
      host_id: string;
      target: string;
      public_target: string;
      revision: number;
    }>;
    beginFirstDispatch(
      claim: OperationClaim,
      reservationId: string,
      input: ExternalAttemptInput,
    ): Promise<
      | { kind: "dispatched"; attempt: ExternalAttempt }
      | { kind: "existing"; attempt: ExternalAttempt }
      | { kind: "refused" }
      | { kind: "prior-dispatch" }
    >;
    /** Ends a refused signup: the refused reservation (when one was made) is
     * released and the operation stops being pending. The owner's own release
     * then completes the operation and retires its admission. */
    settleRefused(claim: OperationClaim, reservationId?: string): Promise<void>;
  };
}
/** A resumed registration only continues on the host reserved for it. */
function assertSavedPlacement(
  saved: { host_id: string; public_target: string; target: string } | undefined,
  pdsId: string,
  pds: { url: string; internalUrl: string },
): void {
  if (
    !saved ||
    saved.host_id !== pdsId ||
    saved.public_target !== pds.url ||
    saved.target !== pds.internalUrl
  )
    throw new HttpError(
      409,
      "PdsLifecycleIneligible",
      "The saved PDS configuration is unavailable",
    );
}

function safeCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    for (const key of ["code", "error", "name"]) {
      if (
        key in error &&
        typeof (error as Record<string, unknown>)[key] === "string"
      )
        return (error as Record<string, string>)[key]!;
    }
  }
  return "OperationFailed";
}
function notFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 404
  );
}
/**
 * Return the only account registered to an email, or null.
 *
 * Registration allows one account per email (TECH-733). Shared emails exist
 * only from migration or joining, so they can neither be registered again nor
 * resumed as a pending signup. Call this only after the mailbox is verified,
 * because the conflict confirms that the email already has an account.
 */
export async function registrationAccountForEmail(
  storage: Pick<AccountReader, "listByEmail">,
  email: string,
): Promise<AccountRow | null> {
  const rows = await storage.listByEmail(email);
  if (rows.length > 1)
    throw new HttpError(
      409,
      "AccountExists",
      "This email already has an account",
    );
  return rows[0] ?? null;
}

/** Assemble DID provisioning using custody storage on the same database/fence.
 * Persist exact genesis before PDS dispatch and resume it after interruption.
 * Only classified evidence outages permit activation with a durable refresh
 * marker; custody contradictions and ownership loss leave provisioning pending. */
export function createRegistration({
  db,
  custody,
  config,
  plcSigner,
  plcClient,
  observeCustody,
  storage,
  save,
  claimHandle,
  validateHandle,
  journal,
  ownership,
  placement,
  registryVerifier,
  registryTransport,
}: Context) {
  const pending = new Map<
    string,
    {
      promise: Promise<AccountRow>;
      handle: string;
      pdsId: string;
      pdsSelection: RegistrationInput["pdsSelection"];
      recoveryKey: string | null;
      registrationIdentity: RegistrationIdentity | undefined;
    }
  >();
  let provisionPolicy: ProvisionPolicy | undefined;
  const setProvisionPolicy = (policy: ProvisionPolicy) => {
    provisionPolicy = policy;
  };
  const registrationIdentityFor = async (
    identity: unknown,
    email: string,
  ): Promise<RegistrationIdentity | undefined> => {
    if (identity === undefined) return undefined;
    const candidate = identity as Partial<RegistrationIdentity> | null;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      candidate.email !== email ||
      candidate.kind !== "better-auth" ||
      typeof candidate.userId !== "string" ||
      !candidate.userId ||
      !(await storage.isVerifiedUserEmail({ userId: candidate.userId, email }))
    )
      throw new HttpError(
        403,
        "AccountMismatch",
        "A verified registration identity for this email is required",
      );
    return { kind: "better-auth", userId: candidate.userId, email };
  };
  const bindRegistrationIdentity = async (
    row: AccountRow,
    identity: RegistrationIdentity | undefined,
  ) => {
    if (!identity) return;
    if (identity.kind !== "better-auth") throw invalidProvenance();
    await storage.bindVerifiedIdentity({
      did: row.did,
      email: identity.email,
      userId: identity.userId,
    });
  };
  const create = async (value: unknown) => {
    // The registration identity is a trusted-caller field verified below, not
    // part of the public registration request schema.
    let untrustedIdentity: unknown;
    if (value && typeof value === "object" && "registrationIdentity" in value) {
      const { registrationIdentity, ...rest } = value as Record<
        string,
        unknown
      >;
      untrustedIdentity = registrationIdentity;
      value = rest;
    }
    const input = registrationInputSchema.safeParse(value);
    if (!input.success) {
      const issue = input.error.issues[0];
      const field = issue?.path[0];
      const [code, message] =
        field === "handle"
          ? ["InvalidHandle", "Invalid handle"]
          : field === "pdsId"
            ? ["InvalidPds", "Unknown PDS"]
            : field === "recoveryKey"
              ? ["InvalidRecoveryKey", "Provide a valid PLC recovery did:key"]
              : field === "inviteCode"
                ? ["InvalidInviteCode", "Invite code is invalid"]
                : field === "email"
                  ? ["InvalidEmail", "Provide a valid email address"]
                  : [
                      "InvalidRequest",
                      issue?.code === "unrecognized_keys"
                        ? "Registration contains unsupported fields."
                        : "Registration details must be provided as an object.",
                    ];
      throw new HttpError(400, code, message);
    }
    const { email, handle, pdsId, pdsSelection, recoveryKey, inviteCode } =
      input.data;
    const registrationIdentity = await registrationIdentityFor(
      untrustedIdentity,
      email,
    );
    if (recoveryKey) {
      try {
        await plc.assureValidOp({
          type: "plc_operation",
          prev: null,
          sig: "",
          rotationKeys: [recoveryKey, plcSigner.publicKey()],
          verificationMethods: {},
          alsoKnownAs: [],
          services: {},
        });
      } catch {
        throw new HttpError(
          400,
          "InvalidRecoveryKey",
          "Provide a valid PLC recovery did:key",
        );
      }
    }
    if (pending.has(email)) {
      const inFlight = pending.get(email)!;
      if (
        inFlight.handle !== handle ||
        inFlight.pdsId !== pdsId ||
        inFlight.pdsSelection !== pdsSelection ||
        inFlight.recoveryKey !== (recoveryKey ?? null) ||
        !sameIdentity(inFlight.registrationIdentity, registrationIdentity)
      )
        throw new HttpError(
          409,
          "AccountExists",
          "This email is being provisioned with different account details",
        );
      return inFlight.promise;
    }
    const work = execute({
      email,
      handle,
      pdsId,
      pdsSelection,
      recoveryKey,
      inviteCode,
      ...(registrationIdentity ? { registrationIdentity } : {}),
    });
    pending.set(email, {
      promise: work,
      handle,
      pdsId,
      pdsSelection,
      recoveryKey: recoveryKey ?? null,
      registrationIdentity,
    });
    try {
      return await work;
    } finally {
      pending.delete(email);
    }
  };
  const intentFor = ({
    email,
    handle,
    pdsId,
    pdsSelection,
    recoveryKey,
    registrationIdentity,
  }: ProvisionInput) => ({
    kind: "create",
    request: {
      email,
      handle,
      pdsId,
      ...(pdsSelection ? { pdsSelection } : {}),
      recoveryKey: recoveryKey ?? null,
      ...(registrationIdentity ? { registrationIdentity } : {}),
    },
    completeOnReturn: true,
  });
  const allocateIdentity = async (
    {
      email,
      handle,
      pdsId,
      pdsSelection,
      recoveryKey,
      inviteCode,
      registrationIdentity,
    }: ProvisionInput,
    pds: PlacedPds,
  ): Promise<AccountRow> => {
    let reservation:
      Awaited<ReturnType<Context["placement"]["reserve"]>> | undefined;
    const reserve = async () => {
      reservation = await placement.reserve(
        ownership.currentClaim!,
        "registration",
        ownership.currentClaim!.requestDigest,
        ["reserve-signing-key", "reserve-kem-key", "create-account"],
        pdsId,
      );
      assertSavedPlacement(reservation, pdsId, pds);
    };
    if (!ownership.currentClaim!.resumed) {
      const refused = await db.transact(async () => {
        await db.set("registration:intents", email, {
          authorityOperationId: ownership.currentClaim!.operationId,
          email,
          handle,
          pdsId,
          ...(pdsSelection ? { pdsSelection } : {}),
          recoveryKey: recoveryKey ?? null,
          ...(registrationIdentity ? { registrationIdentity } : {}),
          rotationKeys: genesisRotationKeys({
            user: recoveryKey,
            offline: config.plcRecoveryKeyDid,
            hot: plcSigner.publicKey(),
          }),
        });
        await ownership.checkpoint(
          "registration-prepared",
          {
            email,
            handle,
            pdsId,
            ...(pdsSelection ? { pdsSelection } : {}),
            recoveryKey: recoveryKey ?? null,
            ...(registrationIdentity ? { registrationIdentity } : {}),
          },
          false,
        );
        try {
          await reserve();
          return false;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== "PdsLifecycleIneligible"
          )
            throw error;
          // Nothing was reserved or sent: the refusal ends the signup here.
          await db.delete("registration:intents", email);
          await placement.settleRefused(ownership.currentClaim!);
          return true;
        }
      });
      if (refused)
        throw new HttpError(
          409,
          "PdsLifecycleIneligible",
          "The selected PDS cannot accept a new account",
        );
    }
    if (ownership.currentClaim!.resumed) {
      const claim = ownership.currentClaim!;
      const previous = (await db.get("registration:intents", email)) as {
        placementRefused?: boolean;
      } | null;
      const reservation = await placement.read(claim);
      if (previous?.placementRefused || reservation?.state === "refused") {
        // A refusal saved before it settled itself ends the same way.
        await db.transact(async () => {
          await db.delete("registration:intents", email);
          await placement.settleRefused(claim, reservation?.id);
        });
        throw new HttpError(
          409,
          "PdsLifecycleIneligible",
          "The selected PDS cannot accept a new account",
        );
      }
      await reserve();
    }
    // Recovery reuses custody selected before allocation, not deployment defaults.
    const savedIntent = (await db.get("registration:intents", email)) as
      (RegistrationInput & { rotationKeys: string[] }) | null;
    if (
      !savedIntent?.rotationKeys ||
      savedIntent.recoveryKey !== (recoveryKey ?? null)
    )
      throw new HttpError(
        409,
        "AccountExists",
        "Saved registration custody differs",
      );
    if (!savedIntent.rotationKeys.includes(plcSigner.publicKey()))
      throw new HttpError(
        409,
        "RequiredSignerUnavailable",
        "The selected genesis signer is unavailable",
      );
    const placed = reservation!;
    await authorizeRegistryTarget(placement, registryVerifier, {
      ...pds,
      revision: placed.revision,
    });
    const reserved = await ownership.dispatch<unknown>(
      {
        step: "reserve-signing-key",
        target: pds.url,
        method: "com.atproto.server.reserveSigningKey",
        intent: {},
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          { ...pds, revision: placed.revision },
        ),
        authorizeFirst: (
          claim: OperationClaim,
          descriptor: ExternalAttemptInput,
        ) =>
          db.transact(async () => {
            const outcome = await placement.beginFirstDispatch(
              claim,
              placed.id,
              descriptor,
            );
            if (outcome.kind === "dispatched")
              await provisionPolicy?.reserve(inviteCode, email, {
                hostId: pdsId,
                operationId: claim.operationId,
              });
            // A refusal sent nothing: it ends the signup in this transaction.
            if (outcome.kind === "refused") {
              await db.delete("registration:intents", email);
              await placement.settleRefused(claim, placed.id);
            }
            return outcome;
          }),
      },
      {
        send: async () => {
          await authorizeRegistryTarget(placement, registryVerifier, {
            ...pds,
            revision: placed.revision,
          });
          return registryXrpc(
            pds.internalUrl,
            "com.atproto.server.reserveSigningKey",
            {},
            undefined,
            registryVerifier,
            registryTransport,
          );
        },
        ...signingKeyResult,
        // An unbound reserved key has no DID/account effect; after dispatcher
        // isolation and upstream drain a fresh allocation is safe.
        observe: () => Promise.resolve({ state: "replay-safe" as const }),
      },
    );
    const { signingKey } = signingKeyResult.resume(reserved);
    const reservedKem = await ownership.dispatch<unknown>(
      {
        step: "reserve-kem-key",
        target: pds.url,
        method: reserveKemKeyMethod,
        intent: {},
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          { ...pds, revision: placed.revision },
        ),
      },
      {
        send: async () => {
          await authorizeRegistryTarget(placement, registryVerifier, {
            ...pds,
            revision: placed.revision,
          });
          try {
            const reply = await registryXrpc(
              pds.internalUrl,
              reserveKemKeyMethod,
              {},
              undefined,
              registryVerifier,
              registryTransport,
            );
            if (
              !reply ||
              typeof reply !== "object" ||
              !("kemKey" in reply) ||
              !isReservedKemKey(reply.kemKey)
            )
              throw new HttpError(
                503,
                "SchemaConflict",
                "The reserved KEM key requires operator inspection",
              );
            return reply;
          } catch (error) {
            if (
              error instanceof HttpError &&
              reportsNoKemReservation(error.status, error.error, error.message)
            )
              return { kemKey: null };
            throw error;
          }
        },
        ...kemKeyResult,
        observe: () => Promise.resolve({ state: "replay-safe" as const }),
      },
    );
    const { kemKey } = kemKeyResult.resume(reservedKem);
    const { did, op } = await plcSigner.signGenesis({
      signingKey,
      ...(kemKey ? { kemKey } : {}),
      rotationKeys: savedIntent.rotationKeys,
      handle,
      pds: registryPlcEndpoint(pds.url, pds.stagedIncomingMigration === true),
    });
    const createdAt = new Date().toISOString();
    const row: AccountRow = {
      did,
      email,
      handle,
      pdsId,
      pdsUrl: pds.url,
      pdsRevision: placed.revision,
      status: "provisioning",
      op,
      createdAt,
      genesisRotationKeys: savedIntent.rotationKeys,
      ...(recoveryKey ? { recoveryKey } : {}),
    };
    const { sig: _signature, ...facts } = op;
    const cid = String(await cidForCbor(op));
    const operationId = ownership.currentClaim!.operationId;
    try {
      await db.transact(async () => {
        await storage.insertAccount(row!);
        await ownership.bindResource(row!.did);
        // Preserve the original public signed genesis and exact placement for
        // later host-reference proofs. Never overwrite existing evidence.
        if (await db.get("registration:host-references", row!.did))
          throw new Error("RegistrationReferenceConflict");
        await db.set("registration:host-references", row!.did, {
          operationId,
          did: row!.did,
          hostId: placed.host_id,
          revision: placed.revision,
          publicTarget: placed.public_target,
          internalTarget: placed.target,
          signedGenesis: op,
        });
        // Persist genesis and its authorization history before dispatch so a
        // retry keeps the same DID and signed operation.
        await custody.recordSigned({
          id: `${operationId}:genesis`,
          did,
          cid,
          operation: facts,
          kind: "signed",
          operationId,
          provenance: "entryway-authorized",
          at: createdAt,
        });
      });
    } catch (e) {
      // The failed insert/binding transaction published no DID or account.
      // An acknowledged unbound key allocation is safe to abandon here.
      await ownership.checkpoint("registration-validation-failed", null, false);
      if (safeCode(e).startsWith("SQLITE_CONSTRAINT"))
        throw new HttpError(
          409,
          "AccountExists",
          "Email or handle is already reserved",
        );
      throw e;
    }
    return row;
  };
  // Expired pending email changes no longer reserve the address. Primary
  // claims may be shared, but only by the account being registered.
  const assertEmailAvailable = async (
    email: string,
    row: AccountRow | null,
  ) => {
    const claims = await storage.listEmailClaims(email);
    for (const pending of claims.filter(
      ({ purpose }) => purpose === "pending",
    )) {
      const change = (await db.get("security:pending-email", pending.did)) as {
        expiresAt: number;
      } | null;
      if (!change?.expiresAt || change.expiresAt <= Date.now())
        await storage.releaseEmail(email, pending.did, "pending");
    }
    const current = await storage.listEmailClaims(email);
    if (
      current.some(
        (claim) => claim.purpose !== "primary" || claim.did !== row?.did,
      )
    )
      throw new HttpError(
        409,
        "EmailNotAvailable",
        "Email is reserved by another account operation",
      );
  };
  const assertSameRegistration = (
    row: AccountRow,
    {
      handle,
      pdsId,
      recoveryKey,
    }: Pick<RegistrationInput, "handle" | "pdsId" | "recoveryKey">,
  ) => {
    if (
      row.handle !== handle ||
      row.pdsId !== pdsId ||
      (row.recoveryKey ?? null) !== (recoveryKey ?? null)
    )
      throw new HttpError(
        409,
        "AccountExists",
        "This email already has an account",
      );
  };
  // Registration may return an active account only to its original owner.
  const assertActiveRegistrationOwner = async (
    row: AccountRow,
    registrationIdentity: RegistrationIdentity | undefined,
  ) => {
    if (!registrationIdentity) return;
    const binding = await storage.getVerifiedBinding(row.did);
    if (binding?.userId !== registrationIdentity.userId)
      throw new HttpError(
        403,
        "AccountMismatch",
        "An active account cannot be acquired through registration",
      );
  };
  // Reconciliation invokes this admitted body directly. Calling public create()
  // here could await a matching request queued behind our own admission.
  const provision = async ({
    email,
    handle,
    pdsId,
    pdsSelection,
    recoveryKey,
    inviteCode,
    registrationIdentity,
  }: ProvisionInput): Promise<AccountRow> => {
    let row = await registrationAccountForEmail(storage, email);
    // An unfinished incoming arrival is a placed `provisioning` account for this
    // email. Ordinary registration must never resume or activate it.
    await createPendingArrivalGuard(storage).assertPermitted(
      row,
      "registration",
    );
    // Activation may complete between the two reads above: the guard then sees
    // no pending arrival while `row` still says `provisioning`. Completion
    // clears the arrival and activates the account in one transaction, so a row
    // read after the guard is never older than what the guard saw.
    if (row?.status === "provisioning")
      row = await registrationAccountForEmail(storage, email);
    await assertEmailAvailable(email, row);
    if (row) {
      assertSameRegistration(row, { handle, pdsId, recoveryKey });
      await ownership.bindResource(row.did);
    }
    if (row?.status === "active") {
      await assertActiveRegistrationOwner(row, registrationIdentity);
      return row;
    }
    if (row && row.status !== "provisioning")
      throw new HttpError(409, "AccountUnavailable", "Account is unavailable");
    await validateHandle(handle, row?.did);
    let saved = await placement.read(ownership.currentClaim!);
    const pds = await placement.resolve(pdsId, saved?.revision);
    if (!pds) throw new HttpError(400, "InvalidPds", "Unknown PDS");
    if (row) assertSavedPlacement(saved, pdsId, pds);
    row ??= await allocateIdentity(
      {
        email,
        handle,
        pdsId,
        pdsSelection,
        recoveryKey,
        inviteCode,
        ...(registrationIdentity ? { registrationIdentity } : {}),
      },
      pds,
    );
    saved ??= await placement.read(ownership.currentClaim!);
    if (!saved)
      throw new HttpError(
        409,
        "OperationRecoveryRequired",
        "The saved data server is unavailable",
      );
    const savedHost = saved;
    const operation = {
      id: `create:${row.did}`,
      kind: "create",
      did: row.did,
      phase: "pds-pending",
      at: new Date(),
      ...(registrationIdentity ? { registrationIdentity } : {}),
    };
    await journal(operation);
    await ownership.dispatch(
      {
        step: "create-account",
        target: pds.url,
        method: "com.atproto.server.createAccount",
        intent: { did: row.did, handle, plcOp: row.op },
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          placement,
          registryVerifier,
          { ...pds, revision: savedHost.revision },
        ),
      },
      {
        ...noExternalResult,
        send: async () => {
          const body = { did: row.did, handle, plcOp: row.op };
          await authorizeRegistryTarget(placement, registryVerifier, {
            ...pds,
            revision: savedHost.revision,
          });
          return registryXrpc(
            pds.internalUrl,
            "com.atproto.server.createAccount",
            body,
            undefined,
            registryVerifier,
            registryTransport,
          );
        },
        observe: async () => {
          const probeUrl = new URL(
            `/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(row.did)}`,
            pds.internalUrl,
          );
          await authorizeRegistryTarget(placement, registryVerifier, {
            ...pds,
            revision: savedHost.revision,
          });
          const probe = await (registryTransport ?? registryPdsFetch)(
            probeUrl,
            { signal: AbortSignal.timeout(5000) },
            registryVerifier,
            1_000_000,
          );
          const data = await probe.json().catch(() => ({}));
          let head;
          try {
            head = await plcClient.getLastOp(row.did);
          } catch (error) {
            if (!notFound(error)) throw error;
          }
          const matches =
            head &&
            String(await cidForCbor(head)) === String(await cidForCbor(row.op));
          if (
            !probe.ok &&
            [400, 404].includes(probe.status) &&
            ["RepoNotFound", "NotFound"].includes(data.error)
          )
            return { state: head ? "diverged" : "unapplied" };
          if (!probe.ok)
            throw new HttpError(
              probe.status,
              "PdsUnavailable",
              "Cannot observe the pending account",
            );
          return {
            state:
              matches && data.did === row.did && data.handle === handle
                ? "applied"
                : "diverged",
            result: {},
          };
        },
      },
    );
    // After acknowledged creation, only a classified observation outage may
    // defer evidence refresh; custody conflicts and fence loss still block activation.
    let refreshPending = false;
    try {
      await observeCustody?.(row.did);
    } catch (error) {
      if (safeCode(error) !== "CustodyEvidenceUnavailable") throw error;
      refreshPending = true;
    }
    row.status = "active";
    delete row.op;
    await db.transact(async () => {
      await save(row);
      await claimHandle(handle, row.did);
      await bindRegistrationIdentity(row, registrationIdentity);
      if (refreshPending)
        await db.set("custody:refresh-pending", row.did, {
          operationId: ownership.currentClaim!.operationId,
          error: "CustodyEvidenceUnavailable",
        });
      else await db.delete("custody:refresh-pending", row.did);
      await journal({ ...operation, phase: "complete" });
      await provisionPolicy?.complete(row);
      await db.delete("registration:intents", email);
    });
    return row;
  };
  const execute = (input: ProvisionInput) =>
    ownership.run(`email:${input.email}`, intentFor(input), () =>
      provision(input),
    );
  const reconcileRegistration = async (
    input: ProvisionInput,
    operationId: string,
  ) => {
    const nomination = await pendingIntent(input.email);
    if (nomination && nomination.operationId !== operationId)
      throw Object.assign(new Error("Registration intent changed"), {
        code: "OperationNoLongerPending",
      });
    const saved: ProvisionInput = nomination?.saved ?? input;
    if (
      nomination &&
      input.registrationIdentity &&
      !sameIdentity(input.registrationIdentity, saved.registrationIdentity)
    )
      throw Object.assign(new Error("Registration owner changed"), {
        code: "OperationNoLongerPending",
      });
    const inviteCode = (
      (await db.get("entryway:invite-reservations", input.email)) as {
        code?: string;
      } | null
    )?.code;
    return ownership.resumePending(
      `email:${input.email}`,
      operationId,
      intentFor(saved),
      () => provision({ ...saved, inviteCode }),
    );
  };
  const pendingIntent = async (email: string) => {
    const record = (await db.get(
      "registration:intents",
      email,
    )) as SavedIntent | null;
    if (!record || typeof record.authorityOperationId !== "string") return null;
    let registrationIdentity: RegistrationIdentity | undefined;
    if (record.registrationIdentity) {
      const identity = record.registrationIdentity;
      if (
        identity.email !== record.email ||
        identity.kind !== "better-auth" ||
        typeof identity.userId !== "string" ||
        !identity.userId
      )
        throw invalidProvenance();
      registrationIdentity = {
        kind: "better-auth",
        userId: identity.userId,
        email: identity.email,
      };
    }
    const saved: ProvisionInput = {
      email: record.email,
      handle: record.handle,
      pdsId: record.pdsId,
      ...(record.pdsSelection ? { pdsSelection: record.pdsSelection } : {}),
      recoveryKey: record.recoveryKey ?? null,
      ...(registrationIdentity ? { registrationIdentity } : {}),
    };
    const operationId = await ownership.pendingIntentId(
      `email:${email}`,
      intentFor(saved),
    );
    return operationId === record.authorityOperationId
      ? { saved, operationId: record.authorityOperationId }
      : null;
  };
  const pendingRegistration = async (email: string) =>
    (await pendingIntent(email))?.saved ?? null;
  const reconcileRegistrations = async () => {
    const results = [];
    for (const { key: email } of await db.list("registration:intents")) {
      try {
        const nomination = await pendingIntent(email);
        if (!nomination) continue;
        const { saved, operationId } = nomination;
        // Email is shared; the saved handle identifies an account already persisted.
        const existing = await storage.getByHandle(saved.handle);
        if (existing?.email === saved.email) continue;
        const inviteCode = (
          (await db.get("entryway:invite-reservations", email)) as {
            code?: string;
          } | null
        )?.code;
        const row = await ownership.resumePending(
          `email:${email}`,
          operationId,
          intentFor(saved),
          async () => {
            const current = await pendingIntent(email);
            if (current?.operationId !== operationId)
              throw Object.assign(
                new Error("The nominated registration is no longer pending"),
                { code: "OperationNoLongerPending" },
              );
            return provision({ ...current!.saved, inviteCode });
          },
        );
        results.push({ id: `create:${row.did}`, status: "complete" });
      } catch (error) {
        results.push({
          id: "create:pre-did",
          status: "pending",
          error: safeCode(error),
        });
      }
    }
    return results;
  };
  return {
    create,
    setProvisionPolicy,
    pendingRegistration,
    reconcileRegistrations,
    reconcileRegistration,
  };
}
