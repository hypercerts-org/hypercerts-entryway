import type { AuthorityDatabase } from "../connection.js";

function belongsToDid(
  value: unknown,
  did: string,
): value is { did: string; appPasswordId?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "did" in value &&
    value.did === did
  );
}

export async function listLegacyApps(db: AuthorityDatabase, did: string) {
  return (await db.list("legacy:apps")).filter(({ value }) =>
    belongsToDid(value, did),
  );
}

function revokedFamilyEntry(
  family: unknown,
  reason: string,
  revokedAt: number,
): { key: string; value: Record<string, unknown> } | null {
  if (!family) return null;
  if (typeof family !== "object") throw new Error("InvalidLegacyFamily");
  if ("revokedAt" in family && family.revokedAt) return null;
  if (!("id" in family) || typeof family.id !== "string")
    throw new Error("InvalidLegacyFamily");
  return {
    key: family.id,
    value: {
      ...family,
      revokedAt,
      revocationReason: reason,
    },
  };
}

export async function invalidateLegacyFamily(
  db: AuthorityDatabase,
  family: unknown,
  reason: string,
) {
  const entry = revokedFamilyEntry(
    family,
    reason,
    Math.floor(Date.now() / 1000),
  );
  if (!entry) return;
  await db.set("legacy:sessions", entry.key, entry.value);
}

export async function invalidateLegacyFamilies(
  db: AuthorityDatabase,
  families: Iterable<unknown>,
  reason: string,
) {
  const revokedAt = Math.floor(Date.now() / 1000);
  const entries: { key: string; value: Record<string, unknown> }[] = [];
  for (const family of families) {
    const entry = revokedFamilyEntry(family, reason, revokedAt);
    if (entry) entries.push(entry);
  }
  await db.setMany("legacy:sessions", entries);
}

export async function revokeLegacyFamilies(
  db: AuthorityDatabase,
  did: string,
  reason: string,
  appPasswordId?: string,
) {
  const matching = (await db.list("legacy:sessions"))
    .map(({ value }) => value)
    .filter(
      (value) =>
        belongsToDid(value, did) &&
        (!appPasswordId || value.appPasswordId === appPasswordId),
    );
  await invalidateLegacyFamilies(db, matching, reason);
}

export async function removeLegacyApps(db: AuthorityDatabase, did: string) {
  const keys = (await listLegacyApps(db, did)).map(({ key }) => key);
  await db.deleteMany("legacy:apps", keys);
}

/** Caller owns the transaction: suppress password and app-password authority
 * together with revocation of the DID's local session families. */
export async function removeLegacyPasswordAuthority(
  db: AuthorityDatabase,
  did: string,
  reason: string,
) {
  await db.delete("legacy:passwords", did);
  await revokeLegacyFamilies(db, did, reason);
  await removeLegacyApps(db, did);
}
