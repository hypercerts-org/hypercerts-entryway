---
"hypercerts-entryway": minor
---

For operators of Entryway-signed moves (incoming arrivals, external imports and
managed moves): right after `reserveSigningKey`, Entryway now calls the
destination's `com.atproto.server.reserveKemKey` with the same service
authorization and names the returned key as `#atproto_kem` in the move it signs.

- A destination that answers HTTP 501, 404, the XRPC `MethodNotImplemented`
  code, or the 0.5.x catch-all's HTTP 400 `InvalidRequest` with message exactly
  `No service configured for com.atproto.server.reserveKemKey` has no such
  method, so the move names no KEM key. A 0.5.x destination with an app view
  configured answers 401, so moves to it fail closed. Any other failure
  (5xx, network, authorization, or a 200 reply whose key is null, missing or
  not a `did:key`) stops the move before anything is signed or published
  instead of omitting a key. An incoming arrival reports `AccountUnavailable`
  (502) and an external import `OperationRecoveryRequired` (409). A managed
  move returns the destination's own HTTP status and error code
  (`SchemaConflict`, 503, for an invalid key), and later attempts report
  `OperationRecoveryRequired` (409) until operator recovery.
- The previous host's `#atproto_kem` key is never carried over.
- Fresh SQLite and PostgreSQL schemas add a nullable `arrival_reservations.kem_key`
  column, stored in the same record as the reserved signing key. There is no
  upgrade migration; databases are recreated.
