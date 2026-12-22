# Atmosphere in a Box consumer

Upstream: https://github.com/Ashex/atmosphereinabox
Pinned revision: `e3b32aab6b177b9c6727ba42c9304397a800add4` (v1.0.0).

Uses the standalone Go `aiab` CLI release binary (SHA-256 verified against `tests/atmosphere/aiab-release.json`, cached under ignored `tests/.runtime/bin/`). `aiab init` extracts the bundled `compose/`, `stacks/`, and example templates without cloning the upstream repository or installing Deno. Entryway-specific templates and client examples are consumer source registered onto the initialized workspace via `tests/atmosphere/install.py`, without patching AiaB implementation or PDS code. See [import lineage](../../docs/reuse-assessment.md#import-lineage). Import provenance alone is not acceptance evidence. The [testing guide](../../docs/testing.md) retains the moderation and independent-migration limits.

The initialized workspace, cached `aiab` binary, local snapshots, and generated state live under ignored `tests/.runtime/`. No original sandbox state, secrets or prior reports were imported.

Every sandbox PDS (`pds1`, `pds2`, `pds3` and `pds-history-c` when present) runs the one unmodified stock image named in `pds-release.json` (`ghcr.io/bluesky-social/pds:0.4.7001`, `@atproto/pds` `0.7.1`). `install.py` replaces the image in AiaB v1.0.0's own `compose/pds.yaml`, which names an older one, and `pds1` and `pds2` mount `tests/support/start-pds.mjs` so it uses the image's own `@atproto/pds` (see the [bump checklist](../../docs/testing.md#bumping-the-reference-pds)). That image includes upstream's staged incoming-migration support, so the staged profiles (every group that sets `ENTRYWAY_LATE_CUTOVER=1`) run it too and differ only in the host's `stagedIncomingMigration` setting.

- **Checks:** Native tests (`tests/contracts/pds-release.test.mjs` and `tests/contracts/pds-release-drift.test.mjs`) verify that `PIN`, `aiab-release.json`, `pds-release.json`, `package.json`, and `PROVENANCE.md` agree. Live preparation (`./tests/local.sh prepare`) verifies that the pulled image's `/app/package.json` pins `@atproto/pds` `0.7.1`. `./tests/local.sh up` requires every running PDS container to match the recorded image and identical `@atproto/pds` library version.

## Development: CI lifecycle provenance

For contributors maintaining CI, `.github/workflows/ci.yml` owns the gated static checks, shared BuildKit image builds, PostgreSQL contract runs, selective change routing, live AiaB integration jobs, and scoped cleanup sequence.

Dependency installs, format, lint, syntax, types, schema, architecture, build, and all offline unit/contract tests (SQLite) run natively on Node 26 without AiaB. PostgreSQL database contracts run directly against ephemeral PostgreSQL 16 and 18 service containers without booting AiaB. Only live integration and E2E suites needing PDS, PLC, Entryway, or Mailpit boot managed AiaB environments. Local Docker remains rootless; hosted CI selects the standard `default` daemon explicitly. Private sandbox state, generated secrets, and CA material are never uploaded to CI caches or artifacts. See [local CI commands](../../docs/testing.md#development-automated-ci-checks) for reproduction, cleanup semantics, and evidence limits.
