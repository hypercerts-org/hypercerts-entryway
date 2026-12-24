/** Shared account authority invariant used by settings, recovery and administrator
 * repair. This narrow operation quarantines credentials before any async work and
 * commits email/binding/claims/authentication state together. It owns no page,
 * proof-purpose selection, HTTP route or recovery journal. */
export function createEmailAuthorityChange({
  db,
  ownership,
  legacy,
  authority,
  proofs,
}) {
  const { account, assertEmailAvailable, authorizeAccount } = proofs;
  /** `actor` is set only when an administrator makes the change, and the two
   * after it only when that is a PDS operator. */
  const swapEmail = (
    did,
    email,
    {
      recovery = false,
      verified = true,
      actor,
      authorizeChange,
      hostScoped = false,
    } = {},
  ) =>
    ownership.accountStep(
      did,
      { kind: "email", request: { email, recovery, verified } },
      () =>
        db.transact(async () => {
          if (actor)
            await authorizeAccount(
              { admin: actor, hostScoped, authorizeChange },
              did,
              "admin-email-change",
            );
          const old = await account(did);
          email = await assertEmailAvailable(email, did, {
            allowOwnBackup: recovery,
            purpose: verified ? "pending" : "primary",
            allowSameOwnerActiveMigrationReservation: verified && !recovery,
          });
          // Revoke DID-scoped credentials before legacy cleanup. Ordinary verified
          // email changes intentionally preserve sessions for the old shared user.
          await authority.revokeLocal(did, {
            preserveBrowserSessions: (verified && !recovery) || hostScoped,
            endUnfinishedSignIns: hostScoped,
          });
          if (recovery) await legacy.removePassword(did);
          await legacy.revokeAccount(did, { credentials: true });
          await authority.commitEmailChange({
            did,
            email,
            recovery,
            verified,
            previousEmail: old.email,
            actor,
            hostScoped,
          });
          return { did, email, reauthenticationRequired: true };
        }),
    );
  return swapEmail;
}
