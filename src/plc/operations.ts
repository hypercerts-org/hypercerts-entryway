import { randomUUID } from "node:crypto";
import { DomainError } from "../accounts/errors.js";
import {
  registryPdsFetch,
  registryPdsTarget,
} from "../pds/registry-transport.mjs";
import {
  authorizeRegistryAttempt,
  authorizeRegistryTarget,
} from "../pds/registry-policy.mjs";
import { readXrpcResponse } from "../pds/xrpc-response.js";
import type {
  OperationClaim,
  ExternalAttemptInput,
  ExternalAttempt,
} from "../database/operation-ownership.port.js";
import { signingKeyResult } from "../accounts/operation-ownership.js";
import type { CustodyInventoryTransactor } from "../database/custody.port.js";

import { fail } from "../accounts/input.mjs";
import { registryXrpc } from "../pds/client.mjs";

import type { AuthorityDatabase } from "../database/connection.js";
import type { createOperationOwnership } from "../accounts/operation-ownership.js";
import type { Secp256k1MigrationPlcSigner } from "./signing.js";
import type { Client } from "@did-plc/lib";

interface Account {
  did: string;
  email: string;
  status: string;
  pdsRevision?: number;
}
interface Pds {
  internalUrl: string;
  url: string;
  /** The host revision serving the account, which may be newer than the saved one. */
  revision: number;
}
interface Context {
  db: AuthorityDatabase;
  custody: CustodyInventoryTransactor;
  config: unknown;
  accounts: {
    plcSigner: Secp256k1MigrationPlcSigner;
    plcClient: Client;
    observeCustody?(did: string): Promise<unknown>;
    ownership: ReturnType<typeof createOperationOwnership>;
    placement: {
      reserve(
        owner: OperationClaim,
        purpose: string,
        intent: string,
        steps: readonly string[],
        hostId?: string,
      ): Promise<{
        id: string;
        host_id: string;
        revision: number;
        public_target: string;
        target: string;
      }>;
      resolve(
        hostId: string,
        revision: number,
      ): Promise<{ url: string; internalUrl: string } | undefined>;
      resolveAuthenticated(
        hostId: string,
        revision: number,
        actualPolicy: (
          revision: import("../database/pds-registry.port.js").PdsHostRevision,
        ) => string | undefined,
      ): Promise<
        | { id: string; revision: number; url: string; internalUrl: string }
        | undefined
      >;
      finishUnusedUnboundKey(owner: OperationClaim): Promise<void>;
      releaseUnused(
        owner: OperationClaim,
        reservationId: string,
      ): Promise<unknown>;
      beginFirstDispatch(
        owner: OperationClaim,
        reservationId: string,
        input: ExternalAttemptInput,
      ): Promise<
        | { kind: "dispatched"; attempt: ExternalAttempt }
        | { kind: "existing"; attempt: ExternalAttempt }
        | { kind: "refused" }
        | { kind: "prior-dispatch" }
      >;
    };
    registryVerifier: Parameters<typeof registryPdsFetch>[2];
    get(did: string): Promise<Account | null>;
    pdsFor(row: Account): Pds | Promise<Pds>;
    assertNoMigration?(did: string): Promise<void>;
    serialized<T>(
      did: string,
      perform: () => Promise<T>,
      intent: { kind: string; request: unknown },
    ): Promise<T>;
  };
  sendCode(
    purpose: string,
    subject: string,
    destination: string,
    channel: string,
    did: string,
  ): Promise<unknown>;
  consumeCode(
    purpose: string,
    subject: string,
    code: unknown,
  ): Promise<boolean>;
  consumeCodeResult?(
    purpose: string,
    subject: string,
    code: unknown,
  ): Promise<
    | { ok: true }
    | {
        ok: false;
        reason: "invalid" | "expired" | "exhausted" | "rate-limited";
        retryAfterSeconds?: number;
      }
  >;
  throwCodeFailure?(outcome: {
    ok: false;
    reason: "invalid" | "expired" | "exhausted" | "rate-limited";
    retryAfterSeconds?: number;
  }): never;
  pdsCall(row: Account, method: string, body: unknown): Promise<unknown>;
}
function inputRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("InvalidRequest", "Provide an operation object");
  return value as Record<string, unknown>;
}

type Accounts = Context["accounts"];
type Reservation = Awaited<ReturnType<Accounts["placement"]["reserve"]>>;
type BoundTarget = {
  id: string;
  revision: number;
  url: string;
  internalUrl: string;
};
const reserveSigningKeyMethod = "com.atproto.server.reserveSigningKey";

function dataServerUnavailable(): DomainError {
  return new DomainError(
    "AccountUnavailable",
    409,
    "The selected data server is unavailable",
  );
}

/** A key reserved for no account is finished when the request is refused. */
async function finishUnboundKey(
  accounts: Accounts,
  claim: OperationClaim,
  did: string | undefined,
): Promise<void> {
  if (!did) await accounts.placement.finishUnusedUnboundKey(claim);
}

async function reserveUnboundPlacement(
  accounts: Accounts,
  claim: OperationClaim,
  did: string | undefined,
  pdsId: string | undefined,
): Promise<Reservation> {
  try {
    return await accounts.placement.reserve(
      claim,
      "unbound-key",
      claim.requestDigest,
      ["reserve-signing-key"],
      pdsId,
    );
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "PdsLifecycleIneligible")
      throw error;
    await finishUnboundKey(accounts, claim, did);
    throw new DomainError(
      "AccountUnavailable",
      409,
      "No eligible data server is available",
    );
  }
}

/** Resolve and authorize the reserved host, then fix the request URL. */
async function prepareReservedTarget(
  accounts: Accounts,
  claim: OperationClaim,
  did: string | undefined,
  reservation: Reservation,
): Promise<{ boundTarget: BoundTarget; targetUrl: URL }> {
  const target = await accounts.placement.resolve(
    reservation.host_id,
    reservation.revision,
  );
  if (
    target?.url !== reservation.public_target ||
    target.internalUrl !== reservation.target
  ) {
    await finishUnboundKey(accounts, claim, did);
    throw new DomainError(
      "OperationRecoveryRequired",
      409,
      "The reserved data server configuration is unavailable",
    );
  }
  const boundTarget = {
    id: reservation.host_id,
    revision: reservation.revision,
    ...target,
  };
  try {
    await authorizeRegistryTarget(
      accounts.placement,
      accounts.registryVerifier,
      boundTarget,
    );
  } catch {
    await finishUnboundKey(accounts, claim, did);
    throw dataServerUnavailable();
  }
  const targetUrl = new URL(
    `/xrpc/${reserveSigningKeyMethod}`,
    target.internalUrl,
  );
  try {
    registryPdsTarget(targetUrl, accounts.registryVerifier, 65536);
  } catch {
    if (did) await accounts.placement.releaseUnused(claim, reservation.id);
    else await accounts.placement.finishUnusedUnboundKey(claim);
    throw dataServerUnavailable();
  }
  return { boundTarget, targetUrl };
}

function dispatchReservedSigningKey(
  {
    db,
    accounts,
    did,
  }: {
    db: AuthorityDatabase;
    accounts: Accounts;
    did: string | undefined;
  },
  reservation: Reservation,
  boundTarget: BoundTarget,
  targetUrl: URL,
) {
  return accounts.ownership.dispatch(
    {
      step: "reserve-signing-key",
      target: boundTarget.url,
      method: reserveSigningKeyMethod,
      intent: did ? { did } : {},
      authorizeAttempt: authorizeRegistryAttempt(
        db,
        accounts.placement,
        accounts.registryVerifier,
        boundTarget,
      ),
      authorizeFirst: (owner, descriptor) =>
        accounts.placement.beginFirstDispatch(
          owner,
          reservation.id,
          descriptor,
        ),
    },
    {
      ...signingKeyResult,
      send: async () => {
        await authorizeRegistryTarget(
          accounts.placement,
          accounts.registryVerifier,
          boundTarget,
        );
        const response = await registryPdsFetch(
          targetUrl,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(did ? { did } : {}),
            signal: AbortSignal.timeout(15000),
          },
          accounts.registryVerifier,
          65536,
        );
        return readXrpcResponse(
          response,
          boundTarget.internalUrl,
          reserveSigningKeyMethod,
        );
      },
      observe: () =>
        Promise.resolve({
          state: did ? ("replay-safe" as const) : ("diverged" as const),
        }),
    },
  );
}

/** Translate a failed dispatch; every path throws. */
async function refuseSigningKeyDispatch(
  accounts: Accounts,
  claim: OperationClaim,
  did: string | undefined,
  error: unknown,
): Promise<never> {
  if (
    !did &&
    error instanceof Error &&
    "code" in error &&
    error.code === "PdsVerifierPolicyConflict"
  ) {
    try {
      await accounts.placement.finishUnusedUnboundKey(claim);
    } catch (finalizationError) {
      if (
        !(finalizationError instanceof Error) ||
        finalizationError.message !== "PdsPlacementConflict"
      )
        throw finalizationError;
    }
    throw dataServerUnavailable();
  }
  if (error instanceof DomainError && error.code === "PdsLifecycleIneligible") {
    await finishUnboundKey(accounts, claim, did);
    throw dataServerUnavailable();
  }
  throw error;
}

/** Assemble account-authorized PLC confirmation, signing and submission.
 * Inject custody on db so confirmation consumption and release authorization
 * share one fenced transaction. Invalid proofs/candidates reject without release;
 * signed history proves authorization, not delivery or directory publication. */
export function createPlcOperations({
  db,
  custody,
  accounts,
  sendCode,
  consumeCode,
  consumeCodeResult,
  throwCodeFailure,
  pdsCall,
}: Context) {
  const signer = accounts.plcSigner;
  const reserveSigningKey = async ({
    did,
    pdsId,
  }: { did?: string; pdsId?: string } = {}) => {
    const existing = did && (await accounts.get(did));
    if (!existing) {
      if (pdsId !== undefined && (typeof pdsId !== "string" || !pdsId.trim()))
        throw new DomainError(
          "InvalidAccount",
          400,
          "Invalid data server selection",
        );
      const perform = async () => {
        const claim = accounts.ownership.currentClaim;
        if (!claim)
          throw new DomainError(
            "OperationLeaseLost",
            409,
            "Operation owner unavailable",
          );
        const reservation = await reserveUnboundPlacement(
          accounts,
          claim,
          did,
          pdsId,
        );
        const { boundTarget, targetUrl } = await prepareReservedTarget(
          accounts,
          claim,
          did,
          reservation,
        );
        try {
          return await dispatchReservedSigningKey(
            { db, accounts, did },
            reservation,
            boundTarget,
            targetUrl,
          );
        } catch (error) {
          return await refuseSigningKeyDispatch(accounts, claim, did, error);
        }
      };
      return did
        ? perform()
        : accounts.ownership.run(
            `unbound-key:${randomUUID()}`,
            {
              kind: "unbound-key",
              request: { pdsId: pdsId ?? null },
              completeOnReturn: true,
            },
            perform,
          );
    }
    const pds = await accounts.pdsFor(existing);
    registryPdsTarget(
      new URL("/xrpc/com.atproto.server.reserveSigningKey", pds.internalUrl),
      accounts.registryVerifier,
      1024 * 1024,
    );
    const send = async () => {
      await accounts.pdsFor(existing);
      return registryXrpc(
        pds.internalUrl,
        "com.atproto.server.reserveSigningKey",
        did ? { did } : {},
        undefined,
        accounts.registryVerifier,
      );
    };
    if (!did) return send();
    return accounts.ownership.dispatch(
      {
        step: "reserve-signing-key",
        target: pds.url ?? pds.internalUrl,
        method: "com.atproto.server.reserveSigningKey",
        intent: { did },
        authorizeAttempt: authorizeRegistryAttempt(
          db,
          accounts.placement,
          accounts.registryVerifier,
          {
            ...pds,
            id: (existing as Account & { pdsId: string }).pdsId,
            revision: pds.revision,
          },
        ),
      },
      {
        ...signingKeyResult,
        send,
        observe: () => Promise.resolve({ state: "replay-safe" as const }),
      },
    );
  };
  const requestPlcOperationSignature = async (row: Account) => {
    await accounts.assertNoMigration?.(row.did);
    return await sendCode(
      "plc-operation",
      `${row.did}:${row.email}`,
      row.email,
      "email",
      row.did,
    );
  };
  const signPlcOperation = async (
    row: Account,
    body: Record<string, unknown>,
  ) => {
    await accounts.assertNoMigration?.(row.did);
    const initialAccount = await accounts.get(row.did);
    if (
      !initialAccount ||
      ["deleted", "provisioning", "departed"].includes(initialAccount.status)
    )
      fail(
        "InvalidToken",
        "Account authority changed; request a new signature code",
      );
    await accounts.observeCustody?.(row.did);
    const current = await accounts.plcClient.getLastOp(row.did);
    if (current.type === "plc_tombstone")
      fail("InvalidRequest", "The identity is tombstoned");
    const allowed = new Set([
      "token",
      "rotationKeys",
      "alsoKnownAs",
      "verificationMethods",
      "services",
    ]);
    if (Object.keys(body).some((k) => !allowed.has(k)))
      fail("InvalidRequest", "Unknown operation field");
    let operation;
    let authorizing = false;
    try {
      const { token: _proof, ...replacement } = body;
      operation = await signer.signPublicUpdate(
        current,
        replacement,
        async (facts, cid) => {
          authorizing = true;
          const accepted = await db.transact(async () => {
            const currentAccount = await accounts.get(row.did);
            if (
              currentAccount?.did !== row.did ||
              currentAccount.email !== row.email ||
              ["deleted", "provisioning", "departed"].includes(
                currentAccount.status,
              )
            )
              fail(
                "InvalidToken",
                "Account authority changed; request a new signature code",
              );
            await accounts.assertNoMigration?.(row.did);
            // Returning a failure outcome commits ordinary failed-attempt
            // accounting. Fence or history failures throw and roll back proof
            // and history together.
            let codeOutcome:
              | { ok: true }
              | {
                  ok: false;
                  reason: "exhausted" | "expired" | "invalid" | "rate-limited";
                  retryAfterSeconds?: number;
                };
            if (consumeCodeResult) {
              codeOutcome = await consumeCodeResult(
                "plc-operation",
                `${row.did}:${row.email}`,
                body.token,
              );
            } else {
              const matched = await consumeCode(
                "plc-operation",
                `${row.did}:${row.email}`,
                body.token,
              );
              codeOutcome = matched
                ? { ok: true }
                : { ok: false, reason: "invalid" };
            }
            if (!codeOutcome.ok) return codeOutcome;
            await custody.recordSigned({
              id: crypto.randomUUID(),
              did: row.did,
              cid,
              operation: facts,
              kind: "signed",
              operationId: accounts.ownership.currentClaim!.operationId,
              provenance: "entryway-authorized",
              at: new Date().toISOString(),
            });
            return { ok: true } as const;
          });
          if (!accepted.ok) {
            if (throwCodeFailure) throwCodeFailure(accepted);
            if (accepted.reason === "expired")
              fail("ExpiredToken", "This confirmation code has expired");
            fail("InvalidToken", "Code is invalid or already used");
          }
        },
      );
    } catch (error) {
      if (authorizing) throw error;
      fail(
        "InvalidPlcOperation",
        "The requested identity operation is invalid or this entryway no longer has signing authority",
      );
    }
    // A lost response after commit spends the proof. History records release
    // authorization, not successful delivery or directory publication.
    return { operation };
  };
  const submitPlcOperation = async (
    row: Account,
    { operation }: { operation: unknown },
  ) => {
    await accounts.assertNoMigration?.(row.did);
    const currentAccount = await accounts.get(row.did);
    if (
      !currentAccount ||
      ["deleted", "provisioning", "departed"].includes(currentAccount.status)
    )
      throw new DomainError("AccountNotFound", 404, "Account not found");
    // The hosting PDS enforces its own key/handle/endpoint invariants and sequences
    // identity events. A migration-away operation is signed here and submitted to
    // the directory by its owner, rather than weakening the stock PDS constraints.
    await pdsCall(currentAccount, "com.atproto.identity.submitPlcOperation", {
      operation,
    });
    await accounts.observeCustody?.(row.did);
    return {};
  };
  const serialize = <T>(
    did: string,
    kind: string,
    request: unknown,
    perform: () => Promise<T>,
  ) => accounts.serialized(did, perform, { kind, request });
  return {
    reserveSigningKey: (input: { did?: string; pdsId?: string } = {}) =>
      input.did
        ? serialize(
            input.did,
            "plc-reserve",
            { pdsId: input.pdsId ?? null },
            () => reserveSigningKey(input),
          )
        : reserveSigningKey(input),
    requestPlcOperationSignature: (row: Account) =>
      serialize(row.did, "plc-proof", {}, () =>
        requestPlcOperationSignature(row),
      ),
    signPlcOperation: (row: Account, input: unknown) => {
      const body = inputRecord(input);
      const { token: _proof, ...publicIntent } = body;
      // This admission ends after returning the signature. The owner may publish
      // it independently later; Entryway cannot serialize third-party publication.
      return serialize(row.did, "plc-sign", publicIntent, () =>
        signPlcOperation(row, body),
      );
    },
    submitPlcOperation: (row: Account, { operation }: { operation: unknown }) =>
      serialize(row.did, "plc-submit", { operation }, () =>
        submitPlcOperation(row, { operation }),
      ),
  };
}
