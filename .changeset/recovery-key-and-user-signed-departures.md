---
"hypercerts-entryway": minor
---

Entryway now settles cooperative departures keeping a user recovery key and user-key-signed departures on single-host registered accounts.

- **Exclusion-based key attribution.** Entryway excludes current and historical hot keys (`historicalPlcRotationKeyDids`, `HISTORICAL_PLC_ROTATION_KEY_DIDS`), offline keys (`historicalPlcRecoveryKeyDids`, `HISTORICAL_PLC_RECOVERY_KEY_DIDS`), genesis keys, and custody inventory. Any other active pre-move rotation key outside verification methods qualifies as a user key.
- **User-key-signed departures.** Verification checks the signed move against predecessor rotation keys and settles when an attributed user key signed it. Moves signed by the operator offline key or a known managed hot key without an Entryway signing record stay held instead (configure retired post-genesis hot keys in `HISTORICAL_PLC_ROTATION_KEY_DIDS`).
- **Bounded detection without fleet scans.** Host drains run a bounded per-account departure pre-check before starting an unstarted drain move. Authenticated requests trigger a non-blocking, per-DID debounced check that contains transient PLC outages.
- **Database migration.** Native Drizzle Kit migrations add `custody_kind` and `signer_key` to `account_departures` on SQLite and PostgreSQL. SQL `CHECK` constraints separate cooperative signing references from `signer_key`, and existing receipts default to `cooperative-plc-sign`.

See [Departure settlement and hold behavior](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) for full settlement and hold semantics.
