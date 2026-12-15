---
"hypercerts-entryway": minor
---

Entryway now supports public return for settled `departed` accounts through the staged `#5831` incoming migration path.

- **DID-only history admission:** Incoming arrival admits a `departed` DID only when no login binding and no active `account_departure_holds` row exist.
- **Owner sign-in:** The owner signs in with the departed account's primary email to start the return. Entryway opens an unbound session instead of reporting that the account requires repair, and never binds the session to the departed DID.
- **Atomic return placement:** Binding moves the account from `departed` to `provisioning`, increments `hosting_generation`, and replaces email claims, handle claims, and login bindings atomically. Entryway clears prior invite reservations only when the returning DID matches the departed account.
- **Same-host actor reuse:** When a former staged host holds a deactivated actor, Entryway adopts its installed `#atproto` and `#atproto_kem` keys. Entryway skips `reserveSigningKey` and `createAccount` and updates the actor handle if changed.
- **Different-host return and activation:** Returning to another managed host runs the standard staged creation flow. Activation verifies the canonical DID endpoint, `#atproto` key, and `#atproto_kem` key before restoring `active` status.
- **Historical receipts and host retirement:** Historical `account_departures` receipts (`receipt.hosting_generation < account.hosting_generation`) remain valid audit records after return. Re-placing on `source_host_id` clears `retention.retainedSources` on that host; returning elsewhere keeps it until an operator releases retention.
- **Schema and re-departure limits:** This change uses the existing SQLite and PostgreSQL schema with no migration. Entryway holds returned accounts (`hosting_generation >= 2`) that depart again for operator reconciliation until multi-generation settlement ships.

See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations: Inspect retirement blockers and reference reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.
