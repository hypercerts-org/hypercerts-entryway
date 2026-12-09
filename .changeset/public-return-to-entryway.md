---
"hypercerts-entryway": minor
---

Entryway now supports public return for settled `departed` accounts through the staged `#5831` incoming migration path.

- **DID-only history admission and atomic placement:** Incoming arrival admits an existing `departed` DID only when no login binding and no active `account_departure_holds` row exist. Binding transitions the account from `departed` to `provisioning`, increments `hosting_generation` on both same-host and different-host returns, atomically replaces retained email and handle claims, creates a fresh `account_bindings` row, and handles prior invite reservations for returning emails cleanly.
- **Same-host inactive-actor reuse:** Returning to the former staged PDS when a retained deactivated actor is present (`checkAccountStatus().activated === false`) skips `reserveSigningKey` and `createAccount`, adopts the actor's installed `#atproto` and `#atproto_kem` keys, and updates the handle if changed. Returning to another managed host runs the standard staged creation flow. Activation verifies the canonical DID endpoint, `#atproto` key, and `#atproto_kem` key before restoring `active` status.
- **Historical receipts and host retirement:** Historical `account_departures` receipts (`receipt.hosting_generation < account.hosting_generation`) remain valid audit records in the reference proof after return. Re-placing a returning DID on its former `source_host_id` reclaims its retained copy and clears `retention.retainedSources` for that host; returning to a different host preserves `retention.retainedSources` on the former host until an operator releases retention.
- **No database migration required:** This change uses the existing SQLite and PostgreSQL schema. Returned accounts (`hosting_generation >= 2`) that depart again remain held under D-8 until multi-generation departure settlement is scoped.

See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations: Inspect retirement blockers and reference reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.
