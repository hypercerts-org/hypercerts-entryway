---
"hypercerts-entryway": minor
---

Entryway now verifies and settles cooperative public departures for hosted accounts that have a completed `plc-sign` release event. During account reconciliation and through the mounted departure observer, Entryway reads the account's PLC audit log before and after a pinned, read-only `com.atproto.admin.getAccountInfo` probe against the source PDS; when the surviving PLC chain has moved off managed hosts with retired managed keys and the source PDS reports a valid `deactivatedAt` timestamp within an unchanged PLC head bracket, Entryway atomically transitions the account to `departed`, records the immutable `account_departures` receipt, and revokes local credentials and sessions.

Only active or deactivated accounts with a completed Entryway-authorized `plc-sign` release are nominated for reconciliation; accounts without a `plc-sign` release are not scanned. Transient PLC or PDS unavailability leaves the candidate pending without mutating account authority.

Unresolved limits: non-qualifying departures are not yet persisted as held and therefore remain in their existing status without host-drain exclusion; user-recovery-key and user-signed departures without an Entryway `plc-sign` release are not yet verified or settled.
