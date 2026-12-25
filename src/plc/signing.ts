import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { matchesManagedPlcEndpoint } from "./departure-key-policy.js";
import { PlcError } from "./errors.js";
import {
  type DestinationKeys,
  publicRotationKey,
  publicUpdateCandidate,
  relocatedVerificationMethods,
  validateUnsignedOperation,
} from "./policy.js";

/** The private rotation key is received only at composition. */
/** The facts every PDS move replaces; all other entries are preserved. The
 * destination's `kemKey` is named explicitly or omitted; the previous host's
 * is never carried. */
function relocatedPds(
  facts: Readonly<plc.UnsignedOperation>,
  destination: DestinationKeys,
  endpoint: string,
): Pick<plc.UnsignedOperation, "verificationMethods" | "services"> {
  return {
    verificationMethods: relocatedVerificationMethods(
      facts.verificationMethods,
      destination,
    ),
    services: {
      ...facts.services,
      atproto_pds: { type: "AtprotoPersonalDataServer", endpoint },
    },
  };
}

export class Secp256k1MigrationPlcSigner {
  public readonly keyReference: string;
  readonly #key: Secp256k1Keypair;
  private constructor(key: Secp256k1Keypair, keyReference: string) {
    this.#key = key;
    this.keyReference = keyReference;
  }
  public static async fromHex(
    hex: string,
    keyReference = "entryway-plc-rotation",
  ): Promise<Secp256k1MigrationPlcSigner> {
    const key = await Secp256k1Keypair.import(Buffer.from(hex, "hex"));
    return new Secp256k1MigrationPlcSigner(key, keyReference);
  }
  #previous(value: unknown): plc.CompatibleOp {
    const parsed = plc.def.compatibleOp.safeParse(value);
    if (!parsed.success)
      throw new PlcError(
        "InvalidPlcOperation",
        "The current identity operation is invalid",
      );
    return parsed.data;
  }
  public publicKey(): string {
    return this.#key.did();
  }
  public async signPublicUpdate(
    current: unknown,
    replacement: unknown,
    authorize: (
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    const { facts, candidate } = await this.#updateCandidate(
      current,
      replacement,
    );
    // Only public unsigned facts cross this boundary. The signature stays here
    // until release authorization has committed its physical transaction.
    await authorize(
      structuredClone(facts),
      String(await cidForCbor(candidate)),
    );
    return candidate;
  }
  async #updateCandidate(current: unknown, replacement: unknown) {
    const previous = this.#previous(current);
    const authority = plc.normalizeOp(previous).rotationKeys;
    if (!authority.includes(this.#key.did()))
      throw new PlcError(
        "AuthorityNotDelegated",
        "Entryway signing authority is absent",
      );
    const facts = await publicUpdateCandidate(previous, replacement);
    const candidate = await plc.signOperation(facts, this.#key);
    await plc.assureValidSig(authority, candidate);
    return { facts, candidate };
  }
  /** Internal callers already own durable admission. Persist exact signed bytes
   * and unsigned custody evidence in one fenced transaction before dispatch.
   * This capability is not the public proof-gated release method.
   */
  async #signAuthorizedUpdate(
    current: unknown,
    replacement: unknown,
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    const { facts, candidate } = await this.#updateCandidate(
      current,
      replacement,
    );
    await persist(
      structuredClone(candidate),
      structuredClone(facts),
      String(await cidForCbor(candidate)),
    );
    return candidate;
  }
  public async signGenesis(input: {
    signingKey: string;
    kemKey?: string;
    rotationKeys: string[];
    handle: string;
    pds: string;
  }): Promise<{ did: string; op: plc.Operation }> {
    const verificationMethods: plc.UnsignedOperation["verificationMethods"] = {
      atproto: input.signingKey,
      ...(input.kemKey !== undefined
        ? { atproto_kem: publicRotationKey(input.kemKey) }
        : {}),
    };
    const facts = validateUnsignedOperation({
      type: "plc_operation",
      rotationKeys: [...input.rotationKeys],
      verificationMethods,
      alsoKnownAs: [
        input.handle.startsWith("at://")
          ? input.handle
          : `at://${input.handle}`,
      ],
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: input.pds,
        },
      },
      prev: null,
    });
    if (new Set(facts.rotationKeys).size !== facts.rotationKeys.length)
      throw new PlcError(
        "InvalidPlcOperation",
        "Genesis rotation keys must be distinct",
      );
    if (!facts.rotationKeys.includes(this.#key.did()))
      throw new PlcError(
        "AuthorityNotDelegated",
        "The selected genesis signer is unavailable",
      );
    const op = await plc.signOperation(facts, this.#key);
    await plc.assureValidSig(facts.rotationKeys, op);
    return { did: await plc.didForCreateOp(op), op };
  }
  public async signHandleUpdate(
    current: unknown,
    handle: string,
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    const previous = this.#previous(current);
    const aliases = [...plc.normalizeOp(previous).alsoKnownAs];
    const index = aliases.findIndex((alias) => alias.startsWith("at://"));
    if (index < 0) aliases.unshift(`at://${handle}`);
    else aliases[index] = `at://${handle}`;
    return this.#signAuthorizedUpdate(
      previous,
      { alsoKnownAs: aliases },
      persist,
    );
  }
  public async signManagedMove(
    current: unknown,
    destination: DestinationKeys,
    pdsUrl: string,
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    const previous = this.#previous(current);
    const facts = plc.normalizeOp(previous);
    return this.#signAuthorizedUpdate(
      previous,
      {
        ...relocatedPds(facts, destination, pdsUrl),
      },
      persist,
    );
  }
  /** Adds rotation keys to an imported identity; every other fact is preserved. */
  public async signKeyAddition(
    current: unknown,
    rotationKeys: readonly string[],
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    return this.#signAuthorizedUpdate(
      this.#previous(current),
      { rotationKeys: [...rotationKeys] },
      persist,
    );
  }
  public async signManagedRepair(
    current: unknown,
    destination: DestinationKeys,
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    const previous = this.#previous(current);
    return this.#signAuthorizedUpdate(
      previous,
      {
        verificationMethods: relocatedVerificationMethods(
          plc.normalizeOp(previous).verificationMethods,
          destination,
        ),
      },
      persist,
    );
  }
  /** Public arrival move: the observed handoff's own facts are replaced only by
   * the reserved public repository key and destination endpoint. Entryway signs
   * with its rotation authority; the PDS repository private key never enters here.
   * `persist` journals the signed operation and its CID before any dispatch. */
  public async signArrivalMove(
    input: {
      handoffOperation: unknown;
      destination: DestinationKeys;
      endpoint: string;
      handle?: string;
      /** Replaces the handoff's ordered list; the caller owns its policy. */
      rotationKeys?: readonly string[];
    },
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<{
    operation: plc.Operation;
    cid: string;
  }> {
    const previous = this.#previous(input.handoffOperation);
    const facts = plc.normalizeOp(previous);
    const moved = relocatedPds(facts, input.destination, input.endpoint);
    let saved: { operation: plc.Operation; cid: string } | undefined;
    await this.#signAuthorizedUpdate(
      previous,
      {
        ...(input.rotationKeys
          ? { rotationKeys: [...input.rotationKeys] }
          : {}),
        ...moved,
        ...(input.handle
          ? {
              alsoKnownAs: [
                `at://${input.handle}`,
                ...facts.alsoKnownAs.filter(
                  (alias) => !alias.startsWith("at://"),
                ),
              ],
            }
          : {}),
      },
      async (signed, unsigned, cid) => {
        // The signed CID covers the signature, matching the directory head the
        // destination publishes; the caller journals and dispatches these bytes.
        saved = { operation: signed, cid };
        await persist(signed, unsigned, cid);
      },
    );
    if (!saved) throw new PlcError("InvalidPlcOperation", "Move not signed");
    return saved;
  }
  public async signMigrationMove(
    input: {
      workflowId: string;
      did: string;
      handoffOperation: unknown;
      targetPdsUrl: string;
      target: DestinationKeys;
      handle: string;
    },
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<{ operation: unknown; cid: string }> {
    void input.workflowId;
    const previous = this.#previous(input.handoffOperation);
    const normalized = plc.normalizeOp(previous);
    const operation = await this.#signAuthorizedUpdate(
      previous,
      {
        alsoKnownAs: [`at://${input.handle}`],
        ...relocatedPds(normalized, input.target, input.targetPdsUrl),
      },
      persist,
    );
    return { operation, cid: String(await cidForCbor(operation)) };
  }
  /** Publishes the hosting PDS's `#atproto_kem` key on a managed identity while
   * preserving every other field. Verifies authority, repository key, and
   * canonical PDS endpoint before signing and persists custody evidence
   * atomically before releasing the signature. */
  public async signKemPublication(
    current: unknown,
    input: {
      kemKey: string;
      expectedSigningKey: string;
      expectedPdsEndpoint: string;
    },
    persist: (
      operation: Readonly<plc.Operation>,
      facts: Readonly<plc.UnsignedOperation>,
      cid: string,
    ) => Promise<void>,
  ): Promise<plc.Operation> {
    if (
      typeof current === "object" &&
      current !== null &&
      "type" in current &&
      (current as { type?: unknown }).type === "plc_tombstone"
    )
      throw new PlcError("IdentityTombstoned", "The identity is tombstoned");
    const previous = this.#previous(current);
    const normalized = plc.normalizeOp(previous);
    if (!normalized.rotationKeys.includes(this.#key.did()))
      throw new PlcError(
        "AuthorityNotDelegated",
        "Entryway signing authority is absent",
      );
    const expectedSigningKey = publicRotationKey(input.expectedSigningKey);
    if (normalized.verificationMethods.atproto !== expectedSigningKey)
      throw new PlcError(
        "SigningKeyMismatch",
        "The identity signing key does not match the hosting PDS",
      );
    if (
      !matchesManagedPlcEndpoint(
        normalized.services.atproto_pds?.endpoint,
        input.expectedPdsEndpoint,
      )
    )
      throw new PlcError(
        "EndpointMismatch",
        "The identity service endpoint does not match the hosting PDS",
      );
    const kemKey = publicRotationKey(input.kemKey);
    return this.#signAuthorizedUpdate(
      previous,
      {
        verificationMethods: {
          ...normalized.verificationMethods,
          atproto_kem: kemKey,
        },
      },
      persist,
    );
  }
}
