---
"hypercerts-entryway": minor
---

Add fail-closed restore and trust-rotation guards, plus operator backup verification and PLC key-rotation scripts:

- **Authority identity and SQLite integrity guards on startup:** Entryway now fails startup with `AuthorityIdentityConflict` if stored `pds_host_manifests` belong to a different `OAUTH_ISSUER_URL` or `SERVICE_DID`, and runs `PRAGMA quick_check` (`DatabaseIntegrityConflict`) and `PRAGMA foreign_key_check` (`SchemaConflict`) when opening existing SQLite databases.
- **Registry `"trust"` successor revisions and `/_ready` mismatch visibility:** Changing `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` now fails closed on authenticated host placement (`resolveAuthenticated`) and reports affected host IDs under `custody.trustMismatchedHostIds` on `GET /_ready`. Operators can stage, check, and promote a `"trust"` successor revision without dummy credential or mode edits after updating PDS trust projections, and stock incoming arrivals now return HTTP 409 `OperationConflict` if Entryway's hot PLC key no longer matches their approved keys.
- **Operator backup and PLC rotation CLIs:** Ship `scripts/authority-backup.mjs` (`backup` for WAL-safe SQLite copies; `verify` for read-only SQLite and PostgreSQL schema, authority-identity, trust, and AES-256-GCM keyring decryption checks) and `scripts/rotate-plc-keys.mjs` (in-place hot and offline PLC key replacement preserving `[optional user, operator offline, Entryway hot]` priority with `If-Match` preconditions) inside the container image. See [Backup, restore, signing keys, and rollback](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/backup-and-recovery.md).
