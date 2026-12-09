---
"hypercerts-entryway": minor
---

Replace the PDS registry CLI (`scripts/pds-registry.mjs`) with an XRPC-backed web admin interface at `/admin` authenticated via AT Protocol handle OAuth login.
Set `ADMIN_SEED_DID` (`adminSeedDid`) to seed the initial administrator DID once on startup; browser login works in both `bootstrap` and `registry-serving` phases.
Existing databases at the current schema upgrade automatically on startup via native Drizzle migrations with no data loss.

- Added `/admin` fleet overview, per-PDS structured management pages, authority/keyring controls, and administrator roster management.
- Added `/xrpc/org.hypercerts.entryway.admin.*` endpoints (`ADMIN_PASSWORD` remains accepted only as a headless/bootstrap XRPC fallback).
- Added native Drizzle Kit migrations (`src/database/migrations/`) executed by Drizzle `migrate()` on startup for SQLite and PostgreSQL.
- Removed `scripts/pds-registry.mjs` from the repository and container image.
