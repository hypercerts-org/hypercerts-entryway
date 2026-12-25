---
"hypercerts-entryway": minor
---

Add AT Protocol Spaces support across signup, KEM backfill, OAuth, managed moves, and Admin health reporting.

**Coordinated cutover required.** This release adds `spaces_kem_migrations`, `spaces_kem_migration_state`, and `pds_host_health.spaces_migration`, advancing `schema_identity` in a single migration. Multi-node PostgreSQL deployments must perform a coordinated cutover rather than a rolling restart; see https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes.

**Operator-visible changes:**

- **Genesis `#atproto_kem` reservation and KEM backfill.** New signups reserve `#atproto_kem` on stock PDS hosts that support it. Background KEM backfill is enabled by default (`SPACES_MIGRATION_PUBLISH_ENABLED=true`, `SPACES_MIGRATION_PUBLISH_INTERVAL_MS=4500` in `0`–`3600000` ms, `SPACES_MIGRATION_JITTER_WINDOW_MS=86400000` in `0`–`604800000` ms; invalid values fail startup with `InvalidSpacesMigrationConfiguration`).
- **OAuth and origin boundaries.** Aligned `@atproto/oauth-provider` (`0.30.1`) for `space:` scopes and mounted `501 MethodNotImplemented` on Entryway-origin `/xrpc/com.atproto.space.*` and `/xrpc/com.atproto.memberspace.*` routes.
- **Managed moves.** Managed PDS moves transfer personal and member Space repositories and blobs with read-only Spaces preflight checks.
- **Admin Spaces migration health.** `getPdsHost`, `listPdsHosts`, `getPdsHostStatus`, `listPdsHostStatuses`, and the Admin UI (`/admin`, `/admin/pds/<hostId>`) surface per-host `health.spacesMigration` telemetry (active counters and counter-omitted `Complete` state).

**One-way PDS upgrade warning.** Back up PDS SQLite databases (`account.sqlite` and per-actor stores) before upgrading a managed PDS. Keep `PDS_SPACES_MIGRATION=enabled` until `health.spacesMigration` shows all stores migrated and zero unpublished publishable accounts. Never set `PDS_SPACES_MIGRATION=complete` while publishable accounts still lack `#atproto_kem`, or `submitPlcOperation` will fail with `400 IncorrectKemKey`. Follow https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#upgrade-a-managed-pds-for-spaces.

**Recovery boundary.** Independent DID recovery without Entryway proves DID control only; restoring permissioned Spaces data still requires external Space STAR and blob backups.
