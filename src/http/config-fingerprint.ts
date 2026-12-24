import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

export type ServingAuthority = "bootstrap" | "registry-serving";

export interface ApplicationIdentity {
  version: string;
  revision?: string;
}

export interface VerifierFingerprint {
  digest: string;
  targetsDigest: string;
  caDigest: string;
  origins: number;
}

export interface SigningIdentifiers {
  issuer: string;
  serviceDid: string;
  jwtPublicKeyHex: string;
  plcRotationKeyDid: string;
}

export interface ConfigFingerprintInput {
  application: ApplicationIdentity;
  schema: {
    backend: string;
    identity: string;
    migrations: number;
    head: string | null;
  };
  /** Check values already computed with keyringCheckValue; the builder never
   * receives key bytes. */
  keyring:
    { activeKeyId: string; keyChecks: ReadonlyMap<string, string> } | undefined;
  verifier: { fingerprint: VerifierFingerprint } | undefined;
  trust: SigningIdentifiers | undefined;
  plcRecoveryKeyDid: string;
  /** The `did:key` that signs root Delegations; null without such a key. */
  adminUcanDid: string | null;
  /** Already computed with secretCheckValue; the builder never sees a secret. */
  secretChecks: { dpop: string | null; session: string | null };
  /** The resolved list (trustedClientIds(config)); the builder only hashes it. */
  trustedClientIds: readonly string[];
  healthContacts:
    { fleet?: string; hosts?: Record<string, string> } | undefined;
}

export interface ConfigFingerprint {
  digest: string;
  application: ApplicationIdentity;
  schema: ConfigFingerprintInput["schema"];
  authority: ServingAuthority;
  keyring: {
    activeKeyId: string;
    keyIds: string[];
    keyChecks: Record<string, string>;
  } | null;
  verifier: VerifierFingerprint | null;
  signing:
    | (SigningIdentifiers & {
        plcRecoveryKeyDid: string;
        adminUcanDid: string | null;
      })
    | null;
  secrets: { dpop: string | null; session: string | null };
  clients: { trustedDigest: string };
  healthContacts: { digest: string };
}

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

/** Freeze an object and everything nested in it. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const ascending = (a: string, b: string): number =>
  Number(a > b) - Number(a < b);

/** The package version and the source commit: baked into the published
 * image as ENTRYWAY_REVISION, or set by Railway on git deployments. */
export function readApplicationIdentity(
  env: Record<string, string | undefined>,
): ApplicationIdentity {
  // The compiled file is dist/src/http/config-fingerprint.js, so three levels
  // up is the package root, in the checkout and in the image alike.
  const { version } = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  // The baked value describes the image's own content, so it comes first; a
  // git-source Railway build leaves it empty and Railway's value applies.
  const isCommit = (value: string | undefined): value is string =>
    typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
  const revision = [env.ENTRYWAY_REVISION, env.RAILWAY_GIT_COMMIT_SHA].find(
    isCommit,
  );
  return revision ? { version, revision } : { version };
}

/** The generator's format: 64 hex characters, and not a trivially repeated value. */
function publishable(secret: unknown): secret is string {
  return (
    typeof secret === "string" &&
    /^[0-9a-f]{64}$/i.test(secret) &&
    new Set(secret.toLowerCase()).size >= 10
  );
}

/** HMAC-SHA-256 keyed by the secret over a label used for nothing else, cut to
 * 48 bits. Null for a secret that is not in the generator's format: a short or
 * guessable secret would make any published value a guessing oracle. */
export function secretCheckValue(
  name: "dpop" | "session",
  secret: unknown,
): string | null {
  if (!publishable(secret)) return null;
  return createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`entryway:config-fingerprint:secret-check:v1:${name}`)
    .digest("hex")
    .slice(0, 12);
}

/** HMAC-SHA-256 keyed by the registry key over a label used for nothing else,
 * cut to 48 bits. */
export function keyringCheckValue(keyId: string, key: Uint8Array): string {
  return createHmac("sha256", key)
    .update(`entryway:config-fingerprint:keyring-check:v1:${keyId}`)
    .digest("hex")
    .slice(0, 12);
}

/** Both variants are built once; the returned function only selects one. */
export function createConfigFingerprint(
  input: ConfigFingerprintInput,
): (authority: ServingAuthority) => ConfigFingerprint {
  const { application, schema } = input;
  const version = application.version;
  const revision = application.revision;
  const keyIds = input.keyring
    ? [...input.keyring.keyChecks.keys()].sort(ascending)
    : [];
  const keyring = input.keyring
    ? {
        activeKeyId: input.keyring.activeKeyId,
        keyIds,
        keyChecks: Object.fromEntries(
          keyIds.map((id) => [id, input.keyring!.keyChecks.get(id)!]),
        ),
      }
    : null;
  const verifier = input.verifier
    ? {
        digest: input.verifier.fingerprint.digest,
        targetsDigest: input.verifier.fingerprint.targetsDigest,
        caDigest: input.verifier.fingerprint.caDigest,
        origins: input.verifier.fingerprint.origins,
      }
    : null;
  const signing = input.trust
    ? {
        issuer: input.trust.issuer,
        serviceDid: input.trust.serviceDid,
        jwtPublicKeyHex: input.trust.jwtPublicKeyHex,
        plcRotationKeyDid: input.trust.plcRotationKeyDid,
        plcRecoveryKeyDid: input.plcRecoveryKeyDid,
        adminUcanDid: input.adminUcanDid,
      }
    : null;
  const secrets = {
    dpop: input.secretChecks.dpop,
    session: input.secretChecks.session,
  };
  const clients = {
    trustedDigest: sha256(
      JSON.stringify([
        "oauth-trusted-clients",
        1,
        [...new Set(input.trustedClientIds)].sort(ascending),
      ]),
    ),
  };
  const healthContacts = {
    digest: sha256(
      JSON.stringify([
        "pds-health-contacts",
        1,
        input.healthContacts?.fleet ?? null,
        Object.entries(input.healthContacts?.hosts ?? {}).sort(([a], [b]) =>
          ascending(a, b),
        ),
      ]),
    ),
  };
  const build = (authority: ServingAuthority): ConfigFingerprint => {
    const digest = sha256(
      JSON.stringify([
        "entryway-config-fingerprint",
        1,
        version,
        revision ?? null,
        schema.backend,
        schema.identity,
        schema.migrations,
        schema.head,
        authority,
        keyring
          ? [
              keyring.activeKeyId,
              keyring.keyIds,
              keyring.keyIds.map((id) => keyring.keyChecks[id]),
            ]
          : null,
        verifier ? verifier.digest : null,
        signing
          ? [
              signing.issuer,
              signing.serviceDid,
              signing.jwtPublicKeyHex,
              signing.plcRotationKeyDid,
              signing.plcRecoveryKeyDid,
              signing.adminUcanDid,
            ]
          : null,
        [secrets.dpop, secrets.session],
        clients.trustedDigest,
        healthContacts.digest,
      ]),
    );
    return deepFreeze({
      digest,
      application: revision === undefined ? { version } : { version, revision },
      schema: {
        backend: schema.backend,
        identity: schema.identity,
        migrations: schema.migrations,
        head: schema.head,
      },
      authority,
      keyring: structuredClone(keyring),
      verifier: verifier && { ...verifier },
      signing: signing && { ...signing },
      secrets: { ...secrets },
      clients: { ...clients },
      healthContacts: { ...healthContacts },
    });
  };
  const variants = {
    bootstrap: build("bootstrap"),
    "registry-serving": build("registry-serving"),
  };
  return (authority) => variants[authority];
}
