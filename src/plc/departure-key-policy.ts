import { publicRotationKey } from "./policy.js";

export type ManagedKeyInventoryItem = {
  purpose: string;
  custodian: string;
  keyReference: string;
};

export type DepartureOperationKeys = {
  rotationKeys: readonly string[];
  verificationMethods: Readonly<Record<string, string>>;
};

export type DepartureKeyPolicy = {
  preMoveVerificationKeys: Set<string>;
  keptUserRotationKeys: Set<string>;
  retiredVerificationKeys: Set<string>;
  retiredRotationKeys: Set<string>;
};

const TRANSIENT_PARTIAL_HOLD_REASONS = new Set<string>([
  "source-pds-not-deactivated",
  "plc-bracket-mismatch",
  "source-pds-deactivated-without-plc-move",
]);

/** Hold reasons that arise from an in-flight migration timing window rather
 * than a terminal qualification failure. Automatic triggers defer instead of
 * persisting a sticky hold for these states. */
export function isTransientPartialHoldReason(reason: string): boolean {
  return TRANSIENT_PARTIAL_HOLD_REASONS.has(reason);
}

/** How long cooperative reconciliation waits for the source PDS to deactivate
 * after the directory records the move, before holding the account. Tools
 * deactivate the source seconds after submitting the move. */
export const IN_FLIGHT_MOVE_DEFER_MS = 15 * 60_000;

/** Match a PLC `atproto_pds` service endpoint against the host's canonical
 * managed PLC endpoint, tolerating legacy trailing-slash origin forms
 * (`https://host/` vs `https://host`) without accepting paths, queries,
 * fragments, credentials, or non-HTTPS schemes. */
export function matchesManagedPlcEndpoint(
  endpoint: unknown,
  expectedEndpoint: string,
): boolean {
  if (typeof endpoint !== "string" || endpoint.length === 0) return false;
  if (endpoint === expectedEndpoint) return true;
  if (!URL.canParse(endpoint) || !URL.canParse(expectedEndpoint)) return false;
  const actualUrl = new URL(endpoint);
  const expectedUrl = new URL(expectedEndpoint);
  if (expectedUrl.pathname !== "/") return false;
  return (
    actualUrl.protocol === "https:" &&
    actualUrl.origin === expectedUrl.origin &&
    actualUrl.pathname === "/" &&
    !actualUrl.search &&
    !actualUrl.hash &&
    !actualUrl.username &&
    !actualUrl.password
  );
}

export function isManagedInventoryKey(item: {
  purpose: string;
  custodian: string;
}): boolean {
  return (
    item.purpose === "entryway-plc" ||
    item.purpose === "operator-offline" ||
    item.custodian === "entryway" ||
    item.custodian === "operator"
  );
}

/** Add Entryway-managed rotation keys from an account payload's recorded
 * genesis list (`[optionalUser, offline, hot]`). */
export function addManagedGenesisKeys(
  target: Set<string>,
  genesisRotationKeys: unknown,
  recoveryKey?: unknown,
): void {
  if (!Array.isArray(genesisRotationKeys)) return;
  const keys = genesisRotationKeys.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  // Entryway genesis places [offline, hot] last, after any optional user key.
  for (const key of keys.slice(-2)) target.add(key);
  const userKey =
    typeof recoveryKey === "string" && recoveryKey.length > 0
      ? recoveryKey
      : null;
  for (const key of keys) {
    if (key !== userKey) target.add(key);
  }
}

export function addManagedInventoryKeys(
  target: Set<string>,
  keys: readonly ManagedKeyInventoryItem[],
): void {
  for (const item of keys) {
    if (isManagedInventoryKey(item)) target.add(item.keyReference);
  }
}

/** Shared key-retirement and user-key exclusion policy for departure
 * verification, settlement evidence validation, and reference proof. */
export function computeDepartureKeyPolicy(
  preMoveOps: readonly DepartureOperationKeys[],
  predecessorRotationKeys: readonly string[],
  managedKeys: ReadonlySet<string>,
): DepartureKeyPolicy {
  const preMoveVerificationKeys = new Set<string>(
    preMoveOps.flatMap((op) => Object.values(op.verificationMethods)),
  );
  const preMoveRotationKeys = new Set<string>(
    preMoveOps.flatMap((op) => op.rotationKeys),
  );
  // Exclusion-based attribution (D-8 Option 1B): any active pre-move rotation
  // key outside Entryway's complete managed-key set and outside all pre-move
  // verification method keys qualifies as a user key that may remain in
  // post-move rotationKeys.
  const keptUserRotationKeys = new Set<string>(
    predecessorRotationKeys.filter(
      (key) => !managedKeys.has(key) && !preMoveVerificationKeys.has(key),
    ),
  );
  const retiredVerificationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...preMoveRotationKeys,
  ]);
  const retiredRotationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...[...preMoveRotationKeys].filter((key) => !keptUserRotationKeys.has(key)),
  ]);
  return {
    preMoveVerificationKeys,
    keptUserRotationKeys,
    retiredVerificationKeys,
    retiredRotationKeys,
  };
}

export function parseConfiguredHistoricalPlcKeys(
  value: unknown,
  label: string,
  createError: (message: string) => Error,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    throw createError(`${label} must be an array of did:key strings`);
  return value.map((entry) => {
    try {
      return publicRotationKey(entry);
    } catch {
      throw createError(
        `${label} must contain valid did:key public rotation keys`,
      );
    }
  });
}
