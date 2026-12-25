import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import type { JWK } from "jose";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { HttpError } from "../http/http-error.mjs";
import { registryXrpc } from "./client.mjs";
import { authorizeRegistryTarget } from "./registry-policy.mjs";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch, registryPdsTarget } from "./registry-transport.mjs";
import { isReservedKemKey } from "./xrpc-response.js";

const PREPARE_METHOD = "internal.pds.prepareSpacesMigration";
const COMPLETE_METHOD = "internal.pds.completeSpacesMigration";
const MAX_RESPONSE_BYTES = 1024 * 1024;

export type SpacesMigrationPdsTarget = {
  id: string;
  did: string;
  url: string;
  internalUrl: string;
  revision: number;
  stagedIncomingMigration?: boolean;
};

export type SpacesMigrationErrorReason =
  | "not-found"
  | "kem-key-not-published"
  | "unsupported"
  | "upstream-transient"
  | "invalid-response";

export class SpacesMigrationPdsError extends Error {
  public constructor(
    public readonly reason: SpacesMigrationErrorReason,
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SpacesMigrationPdsError";
  }
}

export type SpacesMigrationClient = {
  prepareSpacesMigration(
    pds: SpacesMigrationPdsTarget,
    did: string,
  ): Promise<{ kemKey: string; signingKey: string }>;
  completeSpacesMigration(
    pds: SpacesMigrationPdsTarget,
    did: string,
  ): Promise<void>;
};

export type SpacesMigrationClientConfig = {
  serviceDid: string;
  jwtJwk: JWK;
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch;
};

function isPolicyOrTargetError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return (
    code === "PdsVerifierPolicyConflict" ||
    error.message === "PdsTargetNotAllowed"
  );
}

function classifySpacesMigrationError(
  error: unknown,
  nsid: string,
): SpacesMigrationPdsError {
  if (error instanceof SpacesMigrationPdsError) return error;
  if (error instanceof HttpError) {
    if (error.error === "NotFound")
      return new SpacesMigrationPdsError(
        "not-found",
        error.status,
        "NotFound",
        "Account not found on hosting PDS",
      );
    if (error.error === "KemKeyNotPublished")
      return new SpacesMigrationPdsError(
        "kem-key-not-published",
        error.status,
        "KemKeyNotPublished",
        "KEM key is not yet published in PLC",
      );
    if (
      error.status === 501 ||
      error.status === 404 ||
      error.error === "MethodNotImplemented" ||
      (error.status === 400 &&
        error.error === "InvalidRequest" &&
        error.message === `No service configured for ${nsid}`)
    )
      return new SpacesMigrationPdsError(
        "unsupported",
        error.status,
        "MethodNotImplemented",
        `Hosting PDS does not support ${nsid}`,
      );
    if (error.status === 408 || error.status === 429 || error.status >= 500)
      return new SpacesMigrationPdsError(
        "upstream-transient",
        error.status,
        "UpstreamUnavailable",
        `Hosting PDS temporarily failed ${nsid}`,
      );
    return new SpacesMigrationPdsError(
      "invalid-response",
      502,
      "InvalidUpstreamResponse",
      `Hosting PDS rejected ${nsid}`,
    );
  }
  return new SpacesMigrationPdsError(
    "upstream-transient",
    503,
    "UpstreamUnavailable",
    `Hosting PDS unavailable for ${nsid}`,
  );
}

/** Concrete PDS client for internal Spaces migration RPCs. The secp256k1
 * private key from `jwtJwk` stays strictly inside this closure. */
export async function createSpacesMigrationClient(
  input: SpacesMigrationClientConfig,
): Promise<SpacesMigrationClient> {
  const { kty, crv, d } = input.jwtJwk;
  if (kty !== "EC" || crv !== "secp256k1" || typeof d !== "string" || !d)
    throw new Error("InvalidIssuerSigningKey");
  const keypair = await Secp256k1Keypair.import(Buffer.from(d, "base64url"));
  const transport = input.registryTransport ?? registryPdsFetch;

  const call = async (
    pds: SpacesMigrationPdsTarget,
    nsid: string,
    did: string,
  ): Promise<unknown> => {
    try {
      await authorizeRegistryTarget(
        input.placement,
        input.registryVerifier,
        pds,
      );
      registryPdsTarget(
        new URL(`/xrpc/${nsid}`, pds.internalUrl),
        input.registryVerifier,
        MAX_RESPONSE_BYTES,
      );
      const token = await createServiceJwt({
        iss: input.serviceDid,
        aud: pds.did,
        lxm: nsid,
        keypair,
      });
      return await registryXrpc(
        pds.internalUrl,
        nsid,
        { did },
        `Bearer ${token}`,
        input.registryVerifier,
        transport,
      );
    } catch (error: unknown) {
      if (isPolicyOrTargetError(error)) throw error;
      throw classifySpacesMigrationError(error, nsid);
    }
  };

  return {
    async prepareSpacesMigration(pds, did) {
      const raw = await call(pds, PREPARE_METHOD, did);
      if (
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw) ||
        !isReservedKemKey((raw as Record<string, unknown>).kemKey) ||
        !isReservedKemKey((raw as Record<string, unknown>).signingKey)
      )
        throw new SpacesMigrationPdsError(
          "invalid-response",
          502,
          "InvalidUpstreamResponse",
          "Invalid prepareSpacesMigration response",
        );
      return {
        kemKey: (raw as { kemKey: string }).kemKey,
        signingKey: (raw as { signingKey: string }).signingKey,
      };
    },
    async completeSpacesMigration(pds, did) {
      await call(pds, COMPLETE_METHOD, did);
    },
  };
}
