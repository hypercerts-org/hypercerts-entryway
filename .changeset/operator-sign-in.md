---
"hypercerts-entryway": minor
---

Members of an operator group that has a PDS can now sign in to the admin console (`/admin`) with their AT Protocol account, also where another note says that a group grants no access. They can read the status and health of the group's PDSes and the accounts on them, and nothing else: every other page and method answers `403`, and an operator cannot change anything. An operator never sees accounts, email addresses or operations of another PDS, including accounts that share an email with one of theirs, and gets the same `403` for an account on another PDS and for one that does not exist. See [Roles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#roles).

- Removing a member, revoking a PDS or removing an administrator takes effect at the next request. A DID that loses its last role gets `403` once, with the reason, and is signed out. Before, a removed administrator was sent to the sign-in page at once.
- A new role needs a new sign-in. Adding an administrator ends every console session of that DID, so an operator who becomes an administrator signs in again.
- Two new queries under `org.hypercerts.entryway.admin.*` return the same status to scripts: `listPdsHostStatuses` and `getPdsHostStatus`.
- Every administrative change, made or refused, writes an `admin.action` log line to stdout with the administrator's DID and role, the method or page, the operation ID and the outcome. It holds nothing that was sent. If you alert on unknown log events, add it.
- `resolveHandle`, `addAdmin` and `addOperatorGroupMember` answer `HandleResolutionFailed` instead of `RequestFailed` when a handle cannot be looked up (status 502, unchanged).

While nodes of the previous release still serve, one of them can refuse an operator or end the operator's session; signing in again on a new node works. Administrators are not affected. During a mixed-version roll, avoid promoting an active operator to administrator through an old node if you require a fresh sign-in on promotion (old nodes do not clear existing operator sessions when adding a roster entry).
