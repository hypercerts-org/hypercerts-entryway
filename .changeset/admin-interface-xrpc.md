---
"hypercerts-entryway": minor
---

Replace the PDS registry CLI (`scripts/pds-registry.mjs`) with an XRPC-backed web administrative interface (`/admin`) styled with `@hypercerts-org/ui-svelte` and authenticated via AT Protocol handle OAuth login.

- **Seed administrator configuration (`ADMIN_SEED_DID` / `adminSeedDid`):** Set `ADMIN_SEED_DID` to seed the initial administrator DID into the database (`admins`) once on first startup. Administrators sign in at `/admin/login` with their AT Protocol handle in both `bootstrap` and `registry-serving` phases and can add or remove administrators (including replacing the seed DID; removing the last remaining administrator is refused atomically).
- **XRPC admin API (`org.hypercerts.entryway.admin.*`):** Exposes all PDS fleet, authority phase, public trust, keyring, verifier policy, lifecycle, drain, retention release, and administrator roster operations under `/xrpc/org.hypercerts.entryway.admin.*`. Browser sessions require AT Protocol handle authentication and CSRF verification; `ADMIN_PASSWORD` remains accepted only as a headless/bootstrap fallback on the XRPC endpoints.
- **Structured PDS fleet & per-host views:** Operators can inspect fleet health, incidents, lifecycle states, revisions, and active drains at `/admin`, click into any PDS to manage configuration and lifecycle through structured forms (no raw JSON files), and activate the authority or rewrap the registry keyring at `/admin/authority`.
- **Native Drizzle Kit migrations (`src/database/migrations/`):** Startup now runs Drizzle ORM's native `migrate()` (`__drizzle_migrations`) inside the serialized startup lock on both SQLite and PostgreSQL, with checked-in Drizzle `baseline` + `admin_interface` migrations (`npm run db:generate` for future changes) and automatic bridging for existing pre-migrator databases.
- **CLI retirement:** `scripts/pds-registry.mjs` is removed from the repository and container image. See [PDS registry operations](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md) and [Deploying Entryway](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md).
