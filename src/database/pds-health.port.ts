export interface PdsSpacesMigrationCounts {
  total: number;
  storesMigrated: number;
  keysPublished: number;
  unpublishable: number;
  deactivated: number;
  failing: number;
  sweepFailing: number;
}

export interface PdsSpacesMigrationHealth extends Partial<PdsSpacesMigrationCounts> {
  publisher: string;
}

const PUBLISHER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const COUNTER_KEYS: readonly (keyof PdsSpacesMigrationCounts)[] = [
  "total",
  "storesMigrated",
  "keysPublished",
  "unpublishable",
  "deactivated",
  "failing",
  "sweepFailing",
];
const ALLOWED_KEYS = new Set<string>(["publisher", ...COUNTER_KEYS]);

export function parseSpacesMigrationHealthObject(
  value: unknown,
): PdsSpacesMigrationHealth | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    typeof record.publisher !== "string" ||
    !PUBLISHER_PATTERN.test(record.publisher) ||
    keys.some((key) => !ALLOWED_KEYS.has(key))
  )
    return null;
  if (keys.length === 1) return { publisher: record.publisher };
  if (keys.length !== ALLOWED_KEYS.size) return null;
  for (const key of COUNTER_KEYS) {
    const n = record[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
  }
  return {
    publisher: record.publisher,
    total: record.total as number,
    storesMigrated: record.storesMigrated as number,
    keysPublished: record.keysPublished as number,
    unpublishable: record.unpublishable as number,
    deactivated: record.deactivated as number,
    failing: record.failing as number,
    sweepFailing: record.sweepFailing as number,
  };
}

export interface PdsHealthClaim {
  hostId: string;
  revision: number;
  claimId: string;
  generation: number;
  observedAt: number;
  policyGeneration: number;
  policyFingerprint: string;
}
export interface PdsHealthStatus {
  revision: number;
  state: "unknown" | "healthy" | "unhealthy";
  fresh: boolean;
  split: boolean;
  publicOk: boolean | null;
  internalOk: boolean | null;
  failures: number;
  successes: number;
  observedAt: number | null;
  completedAt: number | null;
  spacesMigration?: PdsSpacesMigrationHealth;
}
export interface PdsHealthStore {
  claim(
    hostId: string,
    revision: number,
    leaseMs: number,
    intervalMs: number,
    policyFingerprint: string,
  ): Promise<PdsHealthClaim>;
  complete(
    claim: PdsHealthClaim,
    observation: {
      publicOk: boolean;
      internalOk: boolean;
      spacesMigration?: PdsSpacesMigrationHealth | null;
    },
  ): Promise<PdsHealthStatus>;
  status(hostId: string): Promise<PdsHealthStatus | null>;
}
