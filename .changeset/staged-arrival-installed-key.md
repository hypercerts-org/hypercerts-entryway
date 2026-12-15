---
"hypercerts-entryway": minor
---

Staged incoming migration no longer calls `com.atproto.server.reserveSigningKey`
on the destination PDS. Entryway creates the deactivated account first, then
reads the repository key the destination installed from
`com.atproto.identity.getRecommendedDidCredentials` and saves it before binding.
This matches the upstream entryway migration support
([atproto #5831](https://github.com/bluesky-social/atproto/pull/5831)), which
always creates fresh keys when an entryway migrates an account in. The default
two-update path still reserves its keys before creation.

The creation request is now the staged arrival's first request to the host and
carries the host placement eligibility check. A lost creation response still
needs operator recovery approval; once the creation is observed, a retry
re-reads the installed key without creating the account again. A destination
that later reports a different key records `saved-key-differs` and returns
`OperationRecoveryRequired` for operator recovery.

No schema migration is included. Staged mode is limited to the test profile
today. A staged arrival that reserved a key under an earlier release and has not
been created keeps its saved key. Only a destination that honours that
reservation completes it; an upstream PDS with #5831 installs a fresh key, so
the arrival records `saved-key-differs` and needs operator recovery. One
interrupted during that earlier reservation returns `OperationRecoveryRequired`
and needs operator reconciliation. See
[staged mode](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md#staged-mode).
