---
"hypercerts-entryway": minor
---

The supported reference PDS is now `@atproto/pds` 0.7.1 (the image recorded in `tests/atmosphere/pds-release.json`, which every sandbox host runs). Staged incoming migration can now be enabled per host on stock 0.7.1 or later, which replaces the earlier note that staged mode is test-profile only. Upgrading an existing PDS data directory is a one-way migration: back up the data directory first and do not point an older release at it. Hosts still on 0.6.0 keep working with Entryway.
