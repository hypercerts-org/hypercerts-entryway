---
"hypercerts-entryway": minor
---

Add fail-closed restore and trust-rotation guards, plus operator backup verification and PLC key-rotation scripts:

- **Authority identity and SQLite integrity guards on startup:** Fail startup with `AuthorityIdentityConflict` when stored host manifests belong to a different `OAUTH_ISSUER_URL` or `SERVICE_DID`, and run `PRAGMA quick_check` (`DatabaseIntegrityConflict`) and `PRAGMA foreign_key_check` (`SchemaConflict`) when opening existing SQLite databases.
- **Registry `"trust"` successor revisions and `/_ready` mismatch visibility:** Fail closed on authenticated host placement when `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` diverges from active manifests, and list affected host IDs under `custody.trustMismatchedHostIds` on `GET /_ready`.
- **Trust-only rotation and stock arrival guard:** Allow staging, checking, and promoting a `"trust"` successor revision without dummy credential or mode edits, and fail stock incoming arrivals with HTTP 409 `OperationConflict` when Entryway's hot PLC key no longer matches their approved keys.
- **Operator backup and PLC rotation CLIs:** Ship `scripts/authority-backup.mjs` (WAL-safe SQLite backup and read-only SQLite and PostgreSQL schema, migration-journal, trust, and AES-256-GCM keyring verification) and `scripts/rotate-plc-keys.mjs` (in-place hot and offline PLC key replacement with `If-Match` preconditions and `[optional user, operator offline, Entryway hot]` slot priority) in the container image. See [Backup, restore, signing keys, and rollback](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/backup-and-recovery.md).
