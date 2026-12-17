---
"hypercerts-entryway": minor
---

Bound how long a PostgreSQL authority transaction can wait for, and hold, the
authority lock. Three new PostgreSQL-only settings are refused with SQLite and
fail startup with `InvalidDatabaseConfiguration` when out of range:

- `DATABASE_LOCK_WAIT_MS` (default `15000`, `100`–`120000`): an authority
  transaction that has not acquired the lock in this time fails with
  `AuthorityBusy`, HTTP 503 with `Retry-After: 1`. Background workers retry on
  their next pass, and an operation's lease renewal retries at its next
  heartbeat.
- `DATABASE_TRANSACTION_IDLE_MS` (default `30000`, `1000`–`600000`): PostgreSQL
  ends a transaction that holds the lock but sends nothing for this long, for
  example on a frozen or dead node, so the other nodes continue. Its caller
  fails with `DatabaseTransactionAborted`.
- `DATABASE_STATEMENT_TIMEOUT_MS` (default `30000`, `1000`–`600000`): limits each
  statement inside an authority transaction or read snapshot, row-lock waits
  included; it fails with `DatabaseStatementTimeout`. It does not limit the
  wait for the lock itself.

Each node now queues its own authority transactions in memory and sends one
at a time to the lock, so reads keep free pooled connections while writes
wait. Host drain status reads use a read-only snapshot and no longer take the
lock. Nodes of this and the previous release can serve together, so the
release can be rolled one node at a time. Until every node runs this release,
a stalled transaction on a previous-release node is not ended by
`DATABASE_TRANSACTION_IDLE_MS`, and upgraded nodes fail with `AuthorityBusy`
while it holds the lock. See
[Authority-lock limits](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#authority-lock-limits).
