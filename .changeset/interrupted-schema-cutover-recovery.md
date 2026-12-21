---
"hypercerts-entryway": patch
---

A schema upgrade interrupted after its migrations committed but before the schema identity was advanced (a crash or a lost connection) can now be finished by restarting the new release; before, both releases refused to start and only a backup restore recovered. Startup creates a small bookkeeping table, `schema_identity_cutover`; no schema migration is included. On SQLite the restart still refuses while `PRAGMA foreign_key_check` reports violations; fix those rows first. Only upgrades started by this release or later record the cutover; a database already left interrupted by an earlier build still needs the backup. The previous release still cannot start on a migrated database; restore the backup to go back.
