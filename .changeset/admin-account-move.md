---
"hypercerts-entryway": minor
---

An administrator can move one account to another PDS of the fleet, from the account's page (`/admin/accounts/<did>`) or with `org.hypercerts.entryway.admin.moveAccount`. It needs neither the owner's proof nor a drain of the whole host.

**The first administrator's move needs a coordinated cutover: start none until every node runs this release.** A node of the previous release cannot read the record that such a move leaves. It answers `409 OperationConflict` to every association and retirement of a host until it is upgraded, and it does so again if you go back to that release. There is no schema change, and as long as no administrator's move was started, nodes can be upgraded one at a time. See [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

**If your `SERVICE_CONFIG_PATH` file sets `migrationMaxBlobs` or `migrationMaxBytes`, check them before you upgrade.** Each must be a positive whole number without quotes, such as `5000`. Any other value now stops startup with `InvalidServiceConfiguration`; earlier releases accepted it, and then failed or did not limit a move. Most deployments set neither key.

The page lists what a move does and asks for the account's handle:

- Entryway signs the change of the DID document with its own rotation key, and refuses the move when the DID does not list that key. The repository signing key and the `#atproto_kem` key change to keys of the new PDS.
- Every session and app password of the account ends, and so does the browser sign-in at Entryway of every account of the same sign-in identity. The main password stays.
- The repository and its blobs are copied, Spaces data is not.
- A move copies at most 1,000 blobs and 256 MiB. An account with more blobs is refused, and nothing is changed. More bytes are found only half-way: the account then stays deactivated until you raise the limit. To raise a limit, set `migrationMaxBlobs` or `migrationMaxBytes` in the `SERVICE_CONFIG_PATH` file of every node and restart the nodes; Entryway then goes on with the move.
- The source PDS keeps an inactive copy, which blocks its retirement until its retention is released.

The account's page and `getAccountMove` show the current or latest move, also one that the owner or a drain started. `cancelAccountMove`, or **Cancel move** on the page, gives up an administrator's move that has not started. `getAccount` also returns `move` and `moveDestinations`. The audit records are `admin-move` and `admin-move-cancelled`.

See [Move one account to another host](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#move-one-account-to-another-host) for the conditions, the recovery of a move that stops, and the rules for cancelling.
