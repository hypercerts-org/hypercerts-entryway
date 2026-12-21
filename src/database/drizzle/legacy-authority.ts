import { createHash } from "node:crypto";
import { and, asc, eq, ne, sql, type SQL } from "drizzle-orm";
import type { AuthorityDatabase } from "../connection.js";
import { deserialize } from "../serialization.js";

const APPS_NAMESPACE = "legacy:apps";
const IMPORTED_APP_KEY_PREFIX = "atproto-app:";

function importedAppKeyPrefix(did: string): string {
  return `${IMPORTED_APP_KEY_PREFIX}${did}:`;
}

/** Key of an app password imported from a stock PDS. Native app passwords are
 * keyed by an HMAC digest, so the `atproto-app:<did>:` prefix is what lets one
 * account's imported rows be read without scanning every account's. */
export function importedLegacyAppKey(did: string, name: string): string {
  return `${importedAppKeyPrefix(did)}${createHash("sha256").update(name, "utf8").digest("hex")}`;
}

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

// Matches by exact substring, so no LIKE wildcard in a DID can widen the match.
// Callers still filter on the stored `did`, because one DID can be a prefix of
// another (`did:web:a` and `did:web:a:b`).
function keyStart(db: AuthorityDatabase, prefix: string): SQL {
  return sql`substr(${db.tables.key_value_state.key}, 1, ${sql.raw(String(prefix.length))})`;
}

async function readOwnedApps(
  db: AuthorityDatabase,
  did: string,
  keyFilter: SQL,
) {
  const state = db.tables.key_value_state;
  const rows = await db.read("key_value_state", {
    where: and(eq(state.namespace, APPS_NAMESPACE), keyFilter),
    orderBy: [asc(state.key)],
  });
  return rows
    .map((row) => ({ key: row.key, value: deserialize(row.value) }))
    .filter(({ value }) => belongsToDid(value, did));
}

/** One account's imported app passwords, read by DID prefix. */
export async function listImportedLegacyApps(
  db: AuthorityDatabase,
  did: string,
) {
  const prefix = importedAppKeyPrefix(did);
  return await readOwnedApps(db, did, eq(keyStart(db, prefix), prefix));
}

/** Every app password of one account: its imported rows by DID prefix, and the
 * native rows from the remainder of the namespace. Imported rows of other
 * accounts are neither read nor decoded. */
export async function listLegacyApps(db: AuthorityDatabase, did: string) {
  const imported = await listImportedLegacyApps(db, did);
  const native = await readOwnedApps(
    db,
    did,
    ne(keyStart(db, IMPORTED_APP_KEY_PREFIX), IMPORTED_APP_KEY_PREFIX),
  );
  return [...native, ...imported].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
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
