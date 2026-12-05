---
"hypercerts-entryway": minor
---

The supported reference PDS release is now `@atproto/pds` 0.6.0, the release behind AiaB v0.8. Entryway pins its own `@atproto/pds` dependency to 0.6.0.

- Upgrading an existing PDS data directory to 0.6.0 is a one-way migration. Back up the data directory first; do not plan to roll it back to an earlier PDS release.
- Spaces behind Entryway is not yet supported on 0.6.0.
- With a 0.6.0 PDS, a stale or duplicate `submitPlcOperation` is answered `400 InvalidRequest` "If-Match does not match the most recent operation" and is settled without operator recovery.
