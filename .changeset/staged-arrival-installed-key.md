---
"hypercerts-entryway": minor
---

Staged incoming migration no longer calls `com.atproto.server.reserveSigningKey`
on the destination PDS. Entryway creates the deactivated account first, then
reads the repository key the destination installed from
`com.atproto.identity.getRecommendedDidCredentials` and saves it before binding.
Staged arrivals therefore also work against a PDS that ignores reservations and
generates a fresh repository key at creation. The default two-update path still
reserves its keys before creation.

The creation request is now the staged arrival's first request to the host and
carries the host placement eligibility check. A lost creation response still
needs operator recovery approval; once the creation is observed, a retry
re-reads the installed key without creating the account again. A destination
that later reports a different key records `saved-key-differs` and returns
`OperationRecoveryRequired` for operator recovery.

No schema migration is included. Staged mode is limited to the test profile
today. A staged arrival that reserved a key under an earlier release and has not
been created keeps its saved key, and creation proceeds when the destination
installs that key. One interrupted during that earlier reservation returns
`OperationRecoveryRequired` and needs operator reconciliation. See
[staged repository key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/incoming-migration.md#staged-repository-key).
