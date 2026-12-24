---
"hypercerts-entryway": minor
---

**An account on a PDS of this Entryway can sign in to the admin console (`/admin`) through Entryway only.** If its PDS names another sign-in server, the console refuses the sign-in with `403` and logs `request.failed` with the code `AdminSignInElsewhere`. An account on a PDS outside this Entryway signs in there, as before.

The rule holds for administrators and for PDS operators. Most of them notice nothing, because a PDS that is set up for this Entryway already sends them to Entryway. Someone must act in these cases:

- **A PDS does not name this Entryway.** Its accounts cannot sign in to the console. Run the outbound check on the page of each PDS before you upgrade. If it reports `metadata-mismatch`, have the `PDS_ENTRYWAY_*` settings of the PDS corrected.
- **The account of an administrator or PDS operator has moved elsewhere, but Entryway still lists it as active.** Run `org.hypercerts.entryway.admin.reconcile` with its `did`. If the account then has a departure hold, give the role to another DID.
- **The account of an administrator or PDS operator was deleted here.** It cannot sign in to the console any more. Give the role to another DID.

Keep one administrator whose account is outside this Entryway, or `ADMIN_PASSWORD` for scripts, for the time when Entryway cannot sign anybody in.

Nodes can be upgraded one at a time, but the rule holds everywhere only once every node is upgraded. Console sessions from before the upgrade stay valid for up to 12 hours. We recommend ending them when every node is upgraded:

1. Check that `/admin/admins` and the operator groups list only DIDs you know, and remove any other.
2. Remove each administrator whose account is on one of your PDSes, and add them again. Entryway refuses to remove the last administrator, so with only one, add another DID first. If nobody else can sign in to add the removed DID again, call `org.hypercerts.entryway.admin.addAdmin` with `ADMIN_PASSWORD`.
3. Remove each PDS operator with such an account from every operator group, and add them again. For someone who is also an administrator, step 2 is enough: adding an administrator ends every session of the DID.

See [Who can sign in to the console](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#who-can-sign-in-to-the-console).
