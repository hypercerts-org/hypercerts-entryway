import { eq } from "drizzle-orm";
import { DomainError } from "../../accounts/errors.js";
import type { AuthorityDatabase } from "../connection.js";
import { revokeDidAuthority } from "./account-authority.mjs";
import { removeLegacyPasswordAuthority } from "./legacy-authority.js";

/** Internal settlement building block, not a transition or evidence check.
 * Call after fencing the expected incarnation and writing its departed status
 * on this same database. The nested savepoint shares the caller's commit and
 * rollback. Returns the local proof version for the settlement receipt. */
export function revokeDepartedAccountAuthority(
  db: AuthorityDatabase,
  did: string,
): Promise<number> {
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
    await removeLegacyPasswordAuthority(db, did, "account-revoked");
    const proofVersion = await revokeDidAuthority(db, did);
    if (!Number.isSafeInteger(proofVersion) || proofVersion < 1)
      throw new DomainError(
        "SchemaConflict",
        500,
        "Invalid account proof version",
      );
    for (const namespace of ["security:challenges", "entryway:challenges"])
      for (const { key, value } of await db.list(namespace))
        if (
          typeof value === "object" &&
          value !== null &&
          "did" in value &&
          value.did === did
        )
          await db.delete(namespace, key);
    return proofVersion;
  });
}
