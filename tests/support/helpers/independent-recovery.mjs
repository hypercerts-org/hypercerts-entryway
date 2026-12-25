import { createHash } from "node:crypto";
import { cidForCbor } from "@atproto/common";
import { parseDidKey } from "@atproto/crypto";
import { getDidKeyFromMultibase } from "@atproto/identity";
import { ensureValidHandle } from "@atproto/syntax";
import * as plc from "@did-plc/lib";

export const canonicalStringCompare = (a, b) => Number(a > b) - Number(a < b);

/**
 * Documented custody and data-availability limits for recovery without an
 * available or cooperating Entryway (TECH-690 C, 7 Dec 2026 amendment).
 */
export const RECOVERY_DATA_LIMITS = Object.freeze({
  provenByDidControlOnly: true,
  operatorOfflineProvidesUserIndependence: false,
  unavailableWithoutBackups: Object.freeze([
    "repository-records-and-commits",
    "repository-blobs",
    "unpublished-or-in-flight-source-writes",
    "appview-preferences",
    "spaces-data-without-external-star-and-blob-backups",
    "spaces-notify-registrations-and-deleted-space-tombstones",
  ]),
  unsupportedWithoutUserKey: Object.freeze([
    "resisting-a-refusing-operator",
    "self-directed-plc-update-when-entryway-is-offline",
  ]),
});

const ATPROTO_PDS_SERVICE_TYPE = "AtprotoPersonalDataServer";

const SECRET_KEY_PATTERN =
  /(?:private|secret|password|token|jwt|otp|verificationCode|confirmationCode|hex|keypair|credential|cookie|authorization)/i;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertDidKey(value, label = "did:key") {
  if (typeof value !== "string" || !value.startsWith("did:key:")) {
    throw new TypeError(`${label} must be a did:key string`);
  }
  try {
    parseDidKey(value);
  } catch {
    throw new TypeError(`${label} must be a valid did:key`);
  }
  return value;
}

export function assertHttpsOrigin(value, label = "endpoint") {
  if (typeof value !== "string") {
    throw new TypeError(`${label} must be an HTTPS origin string`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a valid URL`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    value !== parsed.origin
  ) {
    throw new TypeError(
      `${label} must be an exact HTTPS origin without credentials, path, query, or fragment`,
    );
  }
  return parsed.origin;
}

export function assertRotationKeyList(keys, label = "rotationKeys") {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 5) {
    throw new RangeError(`${label} must contain between 1 and 5 rotation keys`);
  }
  const validated = keys.map((key, index) =>
    assertDidKey(key, `${label}[${index}]`),
  );
  if (new Set(validated).size !== validated.length) {
    throw new Error(`${label} must not contain duplicate keys`);
  }
  return validated;
}

function assertNoRetiredKeys(rotationKeys, retiredKeys) {
  const retired = new Set(
    (retiredKeys ?? []).map((key, index) =>
      assertDidKey(key, `retiredKeys[${index}]`),
    ),
  );
  const remaining = rotationKeys.filter((key) => retired.has(key));
  if (remaining.length > 0) {
    const error = new Error(
      "Retired managed or operator keys must be removed from destination rotationKeys",
    );
    error.code = "RetiredKeyStillPresent";
    throw error;
  }
}

export function relocatedVerificationMethods(
  previous,
  { signingKey, kemKey } = {},
) {
  if (!isPlainObject(previous)) {
    throw new TypeError("previous verificationMethods must be an object");
  }
  const validatedSigningKey = assertDidKey(signingKey, "destinationSigningKey");
  const { atproto_kem: _previousKem, ...retained } = previous;
  const methods = {
    ...retained,
    atproto: validatedSigningKey,
  };
  if (kemKey !== undefined && kemKey !== null) {
    methods.atproto_kem = assertDidKey(kemKey, "destinationKemKey");
  }
  return methods;
}

export function replacePrimaryHandle(alsoKnownAs, handle) {
  if (!Array.isArray(alsoKnownAs)) {
    throw new TypeError("alsoKnownAs must be an array");
  }
  if (handle === undefined) return [...alsoKnownAs];
  if (typeof handle !== "string") {
    throw new TypeError("handle must be a string");
  }
  const bare = handle.startsWith("at://") ? handle.slice(5) : handle;
  ensureValidHandle(bare);
  const primaryIndex = alsoKnownAs.findIndex(
    (alias) => typeof alias === "string" && alias.startsWith("at://"),
  );
  return [
    `at://${bare}`,
    ...alsoKnownAs.filter((_, index) => index !== primaryIndex),
  ];
}

function parseCompatiblePredecessor(op, label = "prevOp") {
  const parsed = plc.def.compatibleOp.parse(op);
  const normalized = plc.normalizeOp(parsed);
  if (normalized.type !== "plc_operation") {
    throw new Error(`${label} must normalize to a plc_operation`);
  }
  return { parsed, normalized };
}

function assertSignerHasDid(signer, label = "signer") {
  if (!signer || typeof signer.did !== "function") {
    throw new TypeError(`${label} must be an @atproto/crypto Keypair`);
  }
  return assertDidKey(signer.did(), `${label}.did()`);
}

/**
 * Build and sign a user-key PLC recovery operation repointing `#atproto_pds`
 * to an independent destination, replacing `#atproto` (and dropping any former
 * `#atproto_kem` unless a destination KEM key is supplied), and rotating out
 * retired Entryway hot and operator offline keys.
 */
export async function buildUserRecoveryOperation({
  prevOp,
  signer,
  destinationEndpoint,
  destinationSigningKey,
  destinationKemKey,
  destinationRotationKeys,
  handle,
  retiredKeys = [],
}) {
  const { parsed, normalized } = parseCompatiblePredecessor(prevOp, "prevOp");
  const signerDid = assertSignerHasDid(signer, "signer");
  if (!normalized.rotationKeys.includes(signerDid)) {
    const error = new Error(
      "Signer key is not authorized in prevOp.rotationKeys",
    );
    error.code = "UnauthorizedRecoverySigner";
    throw error;
  }
  const endpoint = assertHttpsOrigin(
    destinationEndpoint,
    "destinationEndpoint",
  );
  const rotationKeys = assertRotationKeyList(
    destinationRotationKeys,
    "destinationRotationKeys",
  );
  assertNoRetiredKeys(rotationKeys, retiredKeys);

  const prev = String(await cidForCbor(parsed));
  const unsigned = {
    type: "plc_operation",
    rotationKeys,
    verificationMethods: relocatedVerificationMethods(
      normalized.verificationMethods,
      { signingKey: destinationSigningKey, kemKey: destinationKemKey },
    ),
    alsoKnownAs: replacePrimaryHandle(normalized.alsoKnownAs, handle),
    services: {
      ...normalized.services,
      atproto_pds: {
        type: ATPROTO_PDS_SERVICE_TYPE,
        endpoint,
      },
    },
    prev,
  };
  const operation = await plc.signOperation(unsigned, signer);
  const cid = String(await cidForCbor(operation));
  return { operation, cid, signerDid };
}

/**
 * Build and sign an operation whose `prev` points to `baseOp` without
 * pre-checking whether `signer` outranks a competing sibling. Useful for
 * constructing competing hot-key operations and negative priority tests.
 */
export async function signCompetingOperation({
  baseOp,
  signer,
  destinationEndpoint,
  destinationSigningKey,
  destinationKemKey,
  destinationRotationKeys,
  handle,
}) {
  const { parsed, normalized } = parseCompatiblePredecessor(baseOp, "baseOp");
  const signerDid = assertSignerHasDid(signer, "signer");
  const prev = String(await cidForCbor(parsed));
  const rotationKeys =
    destinationRotationKeys === undefined
      ? [...normalized.rotationKeys]
      : assertRotationKeyList(
          destinationRotationKeys,
          "destinationRotationKeys",
        );
  const verificationMethods =
    destinationSigningKey === undefined
      ? { ...normalized.verificationMethods }
      : relocatedVerificationMethods(normalized.verificationMethods, {
          signingKey: destinationSigningKey,
          kemKey: destinationKemKey,
        });
  const services =
    destinationEndpoint === undefined
      ? { ...normalized.services }
      : {
          ...normalized.services,
          atproto_pds: {
            type: ATPROTO_PDS_SERVICE_TYPE,
            endpoint: assertHttpsOrigin(
              destinationEndpoint,
              "destinationEndpoint",
            ),
          },
        };
  const unsigned = {
    type: "plc_operation",
    rotationKeys,
    verificationMethods,
    alsoKnownAs: replacePrimaryHandle(normalized.alsoKnownAs, handle),
    services,
    prev,
  };
  const operation = await plc.signOperation(unsigned, signer);
  const cid = String(await cidForCbor(operation));
  return { operation, cid, signerDid };
}

/**
 * Build and sign a higher-priority superseding PLC operation whose `prev`
 * points to `baseOp` (before `disputedOp`), proving `signer` strictly outranks
 * the key that signed `disputedOp` within PLC's recovery window.
 */
export async function buildSupersedingOperation({
  baseOp,
  disputedOp,
  signer,
  destinationEndpoint,
  destinationSigningKey,
  destinationKemKey,
  destinationRotationKeys,
  handle,
  retiredKeys = [],
}) {
  const { parsed: baseParsed, normalized: baseNormalized } =
    parseCompatiblePredecessor(baseOp, "baseOp");
  const baseCid = String(await cidForCbor(baseParsed));
  const disputed = plc.def.operation.parse(disputedOp);
  if (disputed.prev !== baseCid) {
    const error = new Error("disputedOp.prev does not point to baseOp");
    error.code = "DisputedOperationMismatch";
    throw error;
  }
  const disputedSigner = await plc.assureValidSig(
    baseNormalized.rotationKeys,
    disputed,
  );
  const signerDid = assertSignerHasDid(signer, "signer");
  const signerIndex = baseNormalized.rotationKeys.indexOf(signerDid);
  const disputedIndex = baseNormalized.rotationKeys.indexOf(disputedSigner);
  if (signerIndex < 0) {
    const error = new Error("Superseding signer is not in baseOp.rotationKeys");
    error.code = "UnauthorizedRecoverySigner";
    throw error;
  }
  if (signerIndex >= disputedIndex) {
    const error = new Error(
      "Superseding signer does not strictly outrank the disputed operation signer",
    );
    error.code = "InsufficientRecoveryPriority";
    throw error;
  }

  const resolvedEndpoint =
    destinationEndpoint ?? baseNormalized.services.atproto_pds?.endpoint;
  const resolvedSigningKey =
    destinationSigningKey ?? baseNormalized.verificationMethods.atproto;
  const resolvedRotationKeys = destinationRotationKeys ?? [signerDid];

  const { operation, cid } = await buildUserRecoveryOperation({
    prevOp: baseParsed,
    signer,
    destinationEndpoint: resolvedEndpoint,
    destinationSigningKey: resolvedSigningKey,
    destinationKemKey,
    destinationRotationKeys: resolvedRotationKeys,
    handle,
    retiredKeys,
  });

  return {
    operation,
    cid,
    signerDid,
    signerIndex,
    disputedSigner,
    disputedIndex,
    supersededCid: String(await cidForCbor(disputed)),
  };
}

/**
 * Build and sign an operator-offline-key PLC recovery operation using an
 * offline keypair held strictly outside Entryway config/env.
 */
export async function buildOperatorOfflineRecoveryOperation({
  prevOp,
  offlineSigner,
  destinationEndpoint,
  destinationSigningKey,
  destinationKemKey,
  destinationRotationKeys,
  handle,
  retiredHotKey,
}) {
  const { parsed, normalized } = parseCompatiblePredecessor(prevOp, "prevOp");
  const signerDid = assertSignerHasDid(offlineSigner, "offlineSigner");
  const signerIndex = normalized.rotationKeys.indexOf(signerDid);
  if (signerIndex < 0) {
    const error = new Error(
      "Operator offline key is not present in prevOp.rotationKeys",
    );
    error.code = "OperatorOfflineKeyAbsent";
    throw error;
  }
  const retiredKeys = retiredHotKey ? [retiredHotKey] : [];
  const { operation, cid } = await buildUserRecoveryOperation({
    prevOp: parsed,
    signer: offlineSigner,
    destinationEndpoint,
    destinationSigningKey,
    destinationKemKey,
    destinationRotationKeys,
    handle,
    retiredKeys,
  });
  return {
    operation,
    cid,
    signerDid,
    signerIndex,
    hasHigherPriorityUserKey: signerIndex > 0,
  };
}

/**
 * Convert a sequence of signed PLC operations into IndexedOperation entries
 * suitable for `@did-plc/lib`'s `assureValidNextOp`.
 */
export async function indexOperationLog(
  did,
  ops,
  { createdAt = new Date() } = {},
) {
  return Promise.all(
    ops.map(async (operation, index) => ({
      did,
      operation,
      cid: await cidForCbor(operation),
      nullified: false,
      createdAt: new Date(createdAt.getTime() + index * 1000),
    })),
  );
}

/**
 * Apply a proposed PLC operation against an offline indexed operation log
 * using `@did-plc/lib`'s `assureValidNextOp` and `validateOperationLog`.
 */
export async function applyPlcOperation(
  did,
  indexedOps,
  proposed,
  { now = new Date() } = {},
) {
  const activeOps = indexedOps.filter((entry) => !entry.nullified);
  const { nullified } = await plc.assureValidNextOp(did, activeOps, proposed);
  const nullifiedSet = new Set(nullified.map((cid) => String(cid)));
  const updatedIndexed = [
    ...indexedOps.map((entry) =>
      nullifiedSet.has(String(entry.cid))
        ? { ...entry, nullified: true }
        : entry,
    ),
    {
      did,
      operation: proposed,
      cid: await cidForCbor(proposed),
      nullified: false,
      createdAt: now,
    },
  ];
  const canonicalOps = updatedIndexed
    .filter((entry) => !entry.nullified)
    .map((entry) => entry.operation);
  const documentData = await plc.validateOperationLog(did, canonicalOps);
  if (!documentData) {
    throw new Error("PLC log resolved to tombstoned state");
  }
  const didDocument = plc.formatDidDoc(documentData);
  return {
    indexedOps: updatedIndexed,
    canonicalOps,
    nullifiedCids: [...nullifiedSet].sort(canonicalStringCompare),
    documentData,
    didDocument,
  };
}

/**
 * Assert that a proposed operation is rejected by `@did-plc/lib`'s
 * `assureValidNextOp` against the active operation log.
 */
export async function assertPlcOperationRejected(
  did,
  indexedOps,
  proposed,
  ExpectedError,
) {
  if (typeof ExpectedError !== "function" || ExpectedError === plc.PlcError) {
    throw new Error(
      "assertPlcOperationRejected requires a specific PLC error subclass (not omitted or generic PlcError)",
    );
  }
  const activeOps = indexedOps.filter((entry) => !entry.nullified);
  try {
    await plc.assureValidNextOp(did, activeOps, proposed);
  } catch (error) {
    if (!(error instanceof ExpectedError)) {
      const actualName = error?.constructor?.name ?? typeof error;
      throw new Error(
        `Expected PLC operation rejection with ${ExpectedError.name}, received ${actualName}`,
        { cause: error },
      );
    }
    return error;
  }
  throw new Error("Expected PLC operation to be rejected, but it was accepted");
}

function assertNoForbiddenKeys(actualKeys, forbiddenKeys, message) {
  const actual = new Set(actualKeys);
  if (forbiddenKeys.some((key) => actual.has(key))) {
    throw new Error(message);
  }
}

function assertRecoveredKemMethod(actualKem, expectedKemKey) {
  if (expectedKemKey === undefined) {
    if (actualKem !== undefined) {
      throw new Error(
        "Former #atproto_kem verification method must be absent after recovery",
      );
    }
    return;
  }
  if (actualKem !== expectedKemKey) {
    throw new Error("Recovered #atproto_kem verification method mismatch");
  }
}

function verifyRecoveredDocumentData({
  did,
  documentData,
  expectedEndpoint,
  expectedSigningKey,
  expectedKemKey,
  expectedRotationKeys,
  forbiddenRotationKeys,
  forbiddenVerificationKeys,
}) {
  if (!isPlainObject(documentData) || documentData.did !== did) {
    throw new Error("PLC documentData DID mismatch");
  }
  const pdsService = documentData.services?.atproto_pds;
  if (
    pdsService?.type !== ATPROTO_PDS_SERVICE_TYPE ||
    pdsService?.endpoint !== expectedEndpoint
  ) {
    throw new Error(
      `Expected atproto_pds endpoint ${expectedEndpoint}, received ${pdsService?.endpoint ?? "none"}`,
    );
  }
  if (documentData.verificationMethods?.atproto !== expectedSigningKey) {
    throw new Error("Recovered #atproto verification method mismatch");
  }
  assertRecoveredKemMethod(
    documentData.verificationMethods?.atproto_kem,
    expectedKemKey,
  );
  const matchesRotation =
    Array.isArray(documentData.rotationKeys) &&
    documentData.rotationKeys.length === expectedRotationKeys.length &&
    documentData.rotationKeys.every(
      (key, index) => key === expectedRotationKeys[index],
    );
  if (!matchesRotation) {
    throw new Error("Recovered rotationKeys do not match expected key list");
  }
  assertNoForbiddenKeys(
    documentData.rotationKeys,
    forbiddenRotationKeys,
    "Forbidden managed or operator rotation key remained in rotationKeys",
  );
  assertNoForbiddenKeys(
    Object.values(documentData.verificationMethods ?? {}),
    forbiddenVerificationKeys,
    "Forbidden former verification method key remained in verificationMethods",
  );
  return pdsService.endpoint;
}

function isAtprotoServiceEntry(entry, did) {
  return entry?.id === "#atproto_pds" || entry?.id === `${did}#atproto_pds`;
}

function decodedDidKey(method) {
  try {
    return getDidKeyFromMultibase(method) ?? null;
  } catch {
    return null;
  }
}

function isAtprotoVerificationMethod(entry, did) {
  return entry?.id === "#atproto" || entry?.id === `${did}#atproto`;
}

function verifyResolvedDidDocument({
  did,
  documentData,
  didDocument,
  expectedEndpoint,
}) {
  if (!isPlainObject(didDocument) || didDocument.id !== did) {
    throw new Error("Resolved DID document ID mismatch");
  }
  const services = Array.isArray(didDocument.service)
    ? didDocument.service.filter((entry) => isAtprotoServiceEntry(entry, did))
    : [];
  if (
    services.length !== 1 ||
    services[0].type !== ATPROTO_PDS_SERVICE_TYPE ||
    services[0].serviceEndpoint !== expectedEndpoint
  ) {
    throw new Error("Resolved DID document #atproto_pds service mismatch");
  }
  // Compare decoded did:key values: directories publish either the legacy
  // `EcdsaSecp256k1VerificationKey2019` encoding or `Multikey`.
  const actualMethods = Array.isArray(didDocument.verificationMethod)
    ? didDocument.verificationMethod.filter((entry) =>
        isAtprotoVerificationMethod(entry, did),
      )
    : [];
  const expectedKey = documentData.verificationMethods?.atproto;
  if (
    typeof expectedKey !== "string" ||
    actualMethods.length !== 1 ||
    decodedDidKey(actualMethods[0]) !== expectedKey
  ) {
    throw new Error("Resolved DID document #atproto key mismatch");
  }
}

/**
 * Verify that canonical PLC document data (and optional resolved DID document)
 * point to the independent destination with the expected keys and zero
 * forbidden managed/former keys.
 */
export function verifyRecoveredDidState({
  did,
  documentData,
  didDocument,
  expectedEndpoint,
  expectedSigningKey,
  expectedKemKey,
  expectedRotationKeys,
  forbiddenRotationKeys = [],
  forbiddenVerificationKeys = [],
}) {
  const endpoint = verifyRecoveredDocumentData({
    did,
    documentData,
    expectedEndpoint,
    expectedSigningKey,
    expectedKemKey,
    expectedRotationKeys,
    forbiddenRotationKeys,
    forbiddenVerificationKeys,
  });
  if (didDocument !== undefined) {
    verifyResolvedDidDocument({
      did,
      documentData,
      didDocument,
      expectedEndpoint,
    });
  }
  return {
    did,
    endpoint,
    rotationKeys: [...documentData.rotationKeys],
    verificationMethodIds: Object.keys(documentData.verificationMethods).sort(
      canonicalStringCompare,
    ),
  };
}

function sha256Digest(bytes) {
  if (!bytes || bytes.length === 0) return null;
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function summarizeSpaceBackupEntry(entry, role) {
  const blobCids = [...(entry.blobCids ?? [])].sort(canonicalStringCompare);
  return Object.freeze({
    space: String(entry.space),
    role,
    recordCount: Number(entry.recordCount ?? 0),
    blobCount: blobCids.length,
    metaDigest: sha256Digest(entry.metaBytes),
    repoDigest: sha256Digest(entry.repoBytes),
  });
}

export function buildRecoverySpaceBackupManifest({
  authoritySpaces = [],
  memberSpaces = [],
} = {}) {
  const spaces = [
    ...authoritySpaces.map((entry) =>
      summarizeSpaceBackupEntry(entry, "authority"),
    ),
    ...memberSpaces.map((entry) => summarizeSpaceBackupEntry(entry, "member")),
  ].sort((a, b) => canonicalStringCompare(a.space, b.space));
  return Object.freeze({
    authoritySpaceCount: authoritySpaces.length,
    memberSpaceCount: memberSpaces.length,
    recordCount: spaces.reduce((sum, item) => sum + item.recordCount, 0),
    blobCount: spaces.reduce((sum, item) => sum + item.blobCount, 0),
    spaces: Object.freeze(spaces),
  });
}

/**
 * Recursively verify that a recovery report object contains no secret-named
 * keys or raw 64-hex private key material before archiving under tests/artifacts/.
 */
export function sanitizeRecoveryReport(value, path = "report") {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (/^[0-9a-f]{64}$/i.test(value)) {
      const error = new Error(
        `Refusing to archive 64-hex secret-shaped string at ${path}`,
      );
      error.code = "SecretMaterialInReport";
      throw error;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      sanitizeRecoveryReport(item, `${path}[${index}]`),
    );
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort(canonicalStringCompare)
      .map((key) => {
        if (SECRET_KEY_PATTERN.test(key)) {
          const error = new Error(
            `Refusing to archive secret-named field ${path}.${key}`,
          );
          error.code = "SecretMaterialInReport";
          throw error;
        }
        return [key, sanitizeRecoveryReport(value[key], `${path}.${key}`)];
      });
    return Object.fromEntries(entries);
  }
  throw new TypeError(`Unsupported report value type at ${path}`);
}
