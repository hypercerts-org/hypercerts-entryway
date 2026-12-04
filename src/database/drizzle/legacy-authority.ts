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

export async function invalidateLegacyFamily(
  db: AuthorityDatabase,
  family: unknown,
  reason: string,
) {
  if (!family) return;
  if (typeof family !== "object") throw new Error("InvalidLegacyFamily");
  if ("revokedAt" in family && family.revokedAt) return;
  if (!("id" in family) || typeof family.id !== "string")
    throw new Error("InvalidLegacyFamily");
  await db.set("legacy:sessions", family.id, {
    ...family,
    revokedAt: Math.floor(Date.now() / 1000),
    revocationReason: reason,
  });
}

export async function revokeLegacyFamilies(
  db: AuthorityDatabase,
  did: string,
  reason: string,
  appPasswordId?: string,
) {
  for (const { value } of await db.list("legacy:sessions"))
    if (
      belongsToDid(value, did) &&
      (!appPasswordId || value.appPasswordId === appPasswordId)
    )
      await invalidateLegacyFamily(db, value, reason);
}

export async function removeLegacyApps(db: AuthorityDatabase, did: string) {
  for (const { key } of await listLegacyApps(db, did))
    await db.delete("legacy:apps", key);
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
