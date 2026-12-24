---
"hypercerts-entryway": minor
---

Administrators can take down single records and blobs, and read repositories, through Entryway. Call the stock methods at Entryway with `ADMIN_PASSWORD`, for every PDS, or with a [delegated admin key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#delegated-admin-keys), for its PDS only. The caller needs no PDS admin password.

- **Records and blobs (`moderation`).** `com.atproto.admin.updateSubjectStatus` now takes down and restores a record or a blob, and `getSubjectStatus` reads its status. Until now both refused anything but an account. The PDS keeps the state. Each request for a change leaves an audit record of the type `admin-content-takedown`.
- **Repositories (`read`).** `com.atproto.sync.getRepo`, `getBlob`, `getBlocks`, `getLatestCommit`, `getRecord`, `listBlobs`, `getCheckout` and `getHead`, and `com.atproto.space.getRepo`, `getBlob`, `getLatestCommit`, `getRecord`, `listBlobs` and `listRecords`. They also work for accounts that are taken down or deactivated. Without an administrator's credential they answer `401`; public reads still go to the PDS.
- **Limits of a read.** 256 MiB for one answer, or `migrationMaxBytes` when it is set, 10 minutes, 30 seconds in which nothing arrives or is taken, and 60 reads a minute for each key, or for each client address with the password. In each process 10 reads of one PDS can be open at the same time, whoever makes them; more get `429`. A node that stops cuts off its open reads. An answer that fails half-way is cut off, so check that a transfer was complete.
- **Logs.** Each read that reaches a PDS writes an `admin.read_proxy` line to stdout. If you alert on unknown log events, add it.

**Existing keys gain these methods.** A key that was made with `read` or `full` can now read the full contents of every repository, blob and Space on its PDS, also of accounts that are taken down or deactivated. A key that was made with `moderation` or `full` can now take down and restore records and blobs. Revoke a key that must not.

**Entryway now uses the stored PDS admin password for more.** Until now it served account changes, checks and moves. It now also serves content takedowns and repository reads for whoever holds `ADMIN_PASSWORD` or such a key.

**A move refuses an account with a blob that its PDS does not hand out**, because it is taken down or missing. A move by an administrator or a drain answers `409 MigrationBlobsUnavailable` before anything is changed; until now the account was deactivated and the move stopped half-way. A drain now also refuses an account with more blobs than `migrationMaxBlobs` before it is deactivated. In a drain the account keeps the error code and the others go on. While a move is unfinished, Entryway refuses the takedown of a blob of the account with `409 MigrationPending`. Restore the blobs, move the account, and repeat all of its takedowns afterwards: none goes with a move. See [Takedown of a record or a blob](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#takedown-of-a-record-or-a-blob).

There is no schema change, and nodes can be upgraded one at a time. A node of the previous release answers `404` to the reads and `400` to a record or blob.
