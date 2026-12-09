---
"hypercerts-entryway": minor
---

Entryway now settles cooperative departures that retain a user recovery key and user-key-signed departures on single-host registered accounts.

- **Exclusion-based key attribution:** Entryway builds its managed-key set from current and historical hot keys, offline keys, genesis keys, and custody inventory. Any active pre-move rotation key outside that set and outside pre-move verification methods qualifies as a user key. Attributed user keys may remain in post-move `rotationKeys`, while managed and verification keys stay forbidden in every role.
- **User-key-signed departures:** Verification checks the signed move against the predecessor's rotation keys and settles when an attributed user key signed it. Moves signed by the operator offline key or an unrecorded hot key stay held instead.
- **Bounded detection without fleet scans:** Host drains run a bounded per-account departure pre-check before starting an unstarted drain move. Authenticated requests trigger a non-blocking, per-DID debounced check that contains transient PLC outages without locking active accounts.
- **Database migration:** Native Drizzle Kit migrations add `custody_kind` and `signer_key` to `account_departures` on SQLite and PostgreSQL. SQL `CHECK` constraints enforce mutual exclusivity between cooperative signing references and `signer_key`, and existing receipts default to `cooperative-plc-sign` on startup.

See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) for full settlement and hold semantics.
