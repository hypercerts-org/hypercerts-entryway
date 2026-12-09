---
"hypercerts-entryway": patch
---

Restore the automatic in-place Drizzle upgrade path for existing pre-migration databases deployed on PR #88 through PR #101 (before TECH-690 B1 and the admin interface).

- Anchored the Drizzle `baseline` migration at the PR #88–#101 schema and split the TECH-690 B1 departure storage schema changes into a dedicated forward migration ahead of `admin_interface`.
- Bridged both PR #88–#101 and TECH-690 B1 pre-migration `schema_identity` hashes into `__drizzle_migrations` on startup so existing PostgreSQL and SQLite deployments upgrade without data loss instead of failing with `SchemaConflict`.
- Paused SQLite foreign-key enforcement around Drizzle table-rebuild migrations and verified `PRAGMA foreign_key_check` immediately after commit so populated SQLite databases with foreign-key children upgrade safely.
