import { eq, inArray } from "drizzle-orm";
import { DomainError } from "../../accounts/errors.js";
import type { AuthorityDatabase } from "../connection.js";
import { deserialize } from "../serialization.js";
import { revokeDidAuthority } from "./account-authority.mjs";
import { removeLegacyPasswordAuthority } from "./legacy-authority.js";

/** Internal settlement building block, not a transition or evidence check.
 * Call after fencing the expected incarnation and writing its departed status
 * on this same database. The nested savepoint shares the caller's commit and
 * rollback. Returns the local proof version for the settlement receipt. */
export async function revokeDepartedAccountAuthority(
  db: AuthorityDatabase,
  did: string,
): Promise<number> {
  if (typeof did !== "string" || !did.startsWith("did:"))
    throw new DomainError("IdentityConflict", 409, "Account is not departed");
  return db.transact(async () => {
    const t = db.tables;
    const [row] = await db.read("accounts", {
      where: eq(t.accounts.did, did),
      limit: 1,
    });
    if (row?.status !== "departed")
      throw new DomainError("IdentityConflict", 409, "Account is not departed");
    await db.remove("account_bindings", eq(t.account_bindings.did, did));
    await db.remove("backup_emails", eq(t.backup_emails.did, did));
    await db.delete("security:deletion-authorizations", did);
    await removeLegacyPasswordAuthority(db, did, "account-revoked");
    const proofVersion = await revokeDidAuthority(db, did);
    if (!Number.isSafeInteger(proofVersion) || proofVersion < 1)
      throw new DomainError(
        "SchemaConflict",
        500,
        "Invalid account proof version",
      );
    const challengeRows = await db.read("key_value_state", {
      where: inArray(t.key_value_state.namespace, [
        "security:challenges",
        "entryway:challenges",
      ]),
    });
    const securityChallengeKeys: string[] = [];
    const entrywayChallengeKeys: string[] = [];
    for (const entry of challengeRows) {
      const value = deserialize(entry.value);
      if (
        typeof value === "object" &&
        value !== null &&
        "did" in value &&
        value.did === did
      ) {
        if (entry.namespace === "security:challenges")
          securityChallengeKeys.push(entry.key);
        else entrywayChallengeKeys.push(entry.key);
      }
    }
    await db.deleteMany("security:challenges", securityChallengeKeys);
    await db.deleteMany("entryway:challenges", entrywayChallengeKeys);
    return proofVersion;
  });
}
