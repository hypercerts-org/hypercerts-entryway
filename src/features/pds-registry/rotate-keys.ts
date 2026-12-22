import * as plc from "@did-plc/lib";
import type {
  KeyRotationOutcome,
  PdsKeyRotationStore,
} from "../../database/pds-key-rotation.port.js";
import { PlcError } from "../../plc/errors.js";
import { keyAdditionFor, type KeyAddition } from "../../plc/key-addition.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";

export type KeyRotationSigner = Pick<
  Secp256k1MigrationPlcSigner,
  "publicKey" | "signKeyAddition"
>;

export interface KeyRotatorDeps {
  rotations: PdsKeyRotationStore;
  /** The PLC endpoint of the host's active revision. */
  endpointOf(hostId: string): Promise<string>;
  /** The signer of the stored PDS key; undefined when none is stored. */
  pdsSigner(
    hostId: string,
    keyVersion: number,
  ): Promise<KeyRotationSigner | undefined>;
  hotSigner: KeyRotationSigner;
  recoveryKey: string;
  /** Whether the account is still active or deactivated on this host. */
  isOnHost(did: string, hostId: string): Promise<boolean>;
  assertNoMigration(did: string): Promise<void>;
  /** The validated signed head of the DID's directory log. */
  readHead(did: string): Promise<plc.CompatibleOpOrTombstone>;
  send(did: string, operation: plc.Operation): Promise<void>;
  /** One owner per account across nodes; the admission handle changes use. */
  serialized(
    did: string,
    perform: () => Promise<void>,
    intent: { kind: string; request: unknown },
  ): Promise<void>;
  assertActive(): Promise<void>;
  /** True once the node is stopping; the pass ends between accounts. */
  shouldStop?: () => boolean;
  /** Accounts per host and pass, default 50. */
  limit?: number;
}

/** One pass over every open rotation with an account due. It rejects once the
 * pass is over if a store failed, after every host was tried. */
export type KeyRotationPass = () => Promise<void>;

const identifier = /^[A-Za-z][A-Za-z0-9]{0,127}$/;
const BUSY = new Set([
  "OperationPending",
  "OperationConflict",
  "OperationLeaseLost",
]);

/** The code stored on an item whose attempt failed. Never a message. */
function failureCode(error: unknown): string {
  const thrown = error as { error?: unknown; code?: unknown } | null;
  const code = thrown?.error ?? thrown?.code;
  if (typeof code === "string" && identifier.test(code)) return code;
  return error instanceof plc.PlcClientError
    ? "PlcRejected"
    : "KeyRotationFailed";
}

function isDirectoryOutage(error: unknown): boolean {
  if (error instanceof PlcError)
    return error.code === "CustodyEvidenceUnavailable";
  return (
    error instanceof plc.PlcClientError &&
    (error.status === 408 || error.status === 429 || error.status >= 500)
  );
}

const outcomeOf = (addition: KeyAddition): KeyRotationOutcome =>
  addition.kind === "excluded"
    ? { state: "excluded", reason: addition.reason }
    : { state: "verified", reason: null };

const staleRotation = () => new Error("PdsKeyRotationConflict");

/**
 * The PLC key rotation worker. Each pass adds Entryway's hot and recovery keys
 * to the identity of every imported account of an open rotation, then reads
 * the directory again to verify. It never trusts a reply: the directory head
 * decides whether an account is done, so a lost reply, a repeat and a restart
 * are all safe (the directory refuses an operation whose signer does not
 * outrank the one it would displace).
 *
 * The PDS key is opened only inside `pdsSigner`; the worker sees a signer.
 */
export function createKeyRotator(deps: KeyRotatorDeps): KeyRotationPass {
  const { rotations } = deps;
  const limit = deps.limit ?? 50;

  async function rotateAccount(
    hostId: string,
    keyVersion: number,
    did: string,
    keys: { endpoint: string; hotKey: string; recoveryKey: string },
    pdsSigner: KeyRotationSigner | undefined,
  ): Promise<void> {
    // A competing worker may have settled this item since the batch was read.
    if (!(await rotations.isPending(hostId, did, keyVersion))) return;
    const record = async (outcome: KeyRotationOutcome) => {
      if (!(await rotations.recordOutcome(hostId, did, keyVersion, outcome)))
        throw staleRotation();
      if (outcome.state === "excluded")
        console.warn(
          JSON.stringify({
            event: "pds-key-rotation.excluded",
            hostId,
            did,
            reason: outcome.reason,
          }),
        );
    };
    if (!did.startsWith("did:plc:"))
      return record({ state: "excluded", reason: "not-did-plc" });
    if (!(await deps.isOnHost(did, hostId)))
      return record({ state: "excluded", reason: "account-left-host" });
    await deps.assertNoMigration(did);
    const head = await deps.readHead(did);
    const needed = keyAdditionFor(head, keys);
    if (needed.kind !== "sign") return record(outcomeOf(needed));
    // The hot key signs whenever it is listed: a delayed rotation signed with a
    // higher-ranked PDS key could displace a later Entryway handle change.
    const signer = [deps.hotSigner, pdsSigner].find(
      (candidate) => candidate && needed.listed.includes(candidate.publicKey()),
    );
    if (!signer)
      return record({
        state: "blocked",
        reason: pdsSigner ? "rotation-key-not-listed" : "rotation-key-missing",
      });
    let operation: plc.Operation;
    try {
      operation = await signer.signKeyAddition(
        head,
        needed.rotationKeys,
        async (_signed, _facts, cid) =>
          rotations.recordSigned(hostId, did, keyVersion, cid),
      );
    } catch (error) {
      if (error instanceof PlcError && error.code === "InvalidPlcOperation")
        return record({ state: "excluded", reason: "unsupported-identity" });
      throw error;
    }
    await deps.assertActive();
    let failure: unknown;
    try {
      await deps.send(did, operation);
    } catch (error) {
      failure = error;
    }
    // A lost reply is not a failure: the directory decides.
    const after = keyAdditionFor(await deps.readHead(did), keys);
    if (after.kind === "sign")
      throw (
        failure ??
        new PlcError("UnexpectedPlcHead", "The directory head changed")
      );
    return record(outcomeOf(after));
  }

  async function rotateHost(hostId: string, keyVersion: number): Promise<void> {
    const keys = {
      endpoint: await deps.endpointOf(hostId),
      hotKey: deps.hotSigner.publicKey(),
      recoveryKey: deps.recoveryKey,
    };
    const pdsSigner = await deps.pdsSigner(hostId, keyVersion);
    for (const did of await rotations.dueAccounts(hostId, limit)) {
      if (deps.shouldStop?.()) return;
      try {
        await deps.serialized(
          did,
          () => rotateAccount(hostId, keyVersion, did, keys, pdsSigner),
          { kind: "plc-key-rotation", request: { hostId } },
        );
      } catch (error) {
        if (!(await settleFailure(hostId, did, keyVersion, error))) return;
      }
    }
  }

  /** Records why an account failed. False when the rest of the host's batch
   * should wait: the rotation changed, or the directory is down for every
   * account. */
  async function settleFailure(
    hostId: string,
    did: string,
    keyVersion: number,
    error: unknown,
  ): Promise<boolean> {
    const code = (error as { code?: unknown } | null)?.code;
    // The key was replaced or discarded, or another node settled the item.
    if (error instanceof Error && error.message === "PdsKeyRotationConflict")
      return false;
    if (typeof code === "string" && BUSY.has(code)) {
      await rotations.deferBusy(hostId, did, keyVersion);
      return true;
    }
    const outage = isDirectoryOutage(error);
    await rotations.recordFailure(
      hostId,
      did,
      keyVersion,
      outage ? "PlcUnavailable" : failureCode(error),
    );
    return !outage;
  }

  return async () => {
    const failures: unknown[] = [];
    for (const { hostId, keyVersion } of await rotations.listDue()) {
      if (deps.shouldStop?.()) break;
      try {
        await rotateHost(hostId, keyVersion);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  };
}
