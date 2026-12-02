---
"hypercerts-entryway": minor
---

The PDS registry is now the only authority mode. Entryway no longer accepts the `AUTHORITY_MODE` environment variable or a `pds` list in the service configuration, and startup refuses a configuration that has a `pds` key. Remove both, then stage, check, attest and associate every PDS through `scripts/pds-registry.mjs` and enable it before serving accounts; hosts exist only as registry records, and `stagedIncomingMigration` is set on each staged host revision. A fresh authority starts in an administration-only phase until an operator activates the registry. Per-PDS admin passwords no longer authenticate Entryway administrator routes; use the global administrator password. There is no conversion from a static host list: start from a fresh database. See [database configuration](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#registry-bootstrap-authority).
