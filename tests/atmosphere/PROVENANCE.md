# Atmosphere in a Box consumer

Upstream: https://github.com/Ashex/atmosphereinabox
Pinned revision: `e3b32aab6b177b9c6727ba42c9304397a800add4` (v1.0.0).

Uses the standalone Go `aiab` CLI release binary (SHA-256 verified against `tests/atmosphere/aiab-release.json`, cached under ignored `tests/.runtime/bin/`). `aiab init` extracts the bundled `compose/`, `stacks/`, and example templates without cloning the upstream repository or installing Deno. Entryway-specific templates and client examples are consumer source registered onto the initialized workspace via `tests/atmosphere/install.py`, without patching AiaB implementation or PDS code. See [import lineage](../../docs/reuse-assessment.md#import-lineage). Import provenance alone is not acceptance evidence. The [testing guide](../../docs/testing.md) retains the moderation and independent-migration limits.

The initialized workspace, cached `aiab` binary, local snapshots, and generated state live under ignored `tests/.runtime/`. No original sandbox state, secrets or prior reports were imported.

Managed `pds1` and `pds2` run the unmodified stock PDS image named in `pds-release.json`, which must equal AiaB v1.0.0's `compose/pds.yaml` image, with `tests/support/start-pds.mjs` mounted so it uses the image's own `@atproto/pds` (`install.py` renders it; `pds-release.mjs` and `tests/local.sh` enforce sameness, see the [bump checklist](../../docs/testing.md#bumping-the-reference-pds)).

The opt-in staged profiles (every group that sets `ENTRYWAY_LATE_CUTOVER=1`: `incoming-late-cutover`, `incoming-mode-change`, `public-return-roundtrip`, and the two signed-move groups) run `pds1` on the prebuilt, digest-pinned staged PDS image recorded in `pds-release.json` (`ghcr.io/ashex/atproto-containers/pds:20261208T083249Z-fd0f815af7cb@sha256:a2f55e52937848db09ef45729e6936a04939ca7b3cc368f7f87e3155707dc615`), which packages the reviewed port of [atproto #5831](https://github.com/bluesky-social/atproto/pull/5831) on `@atproto/pds` `0.6.0` (`fd0f815af7cb`). The registry moves `pds1` to staged mode by a promoted successor. `pds2`, `pds3` and `pds-history-c` run the unmodified stock image unchanged.

- **Checks:** Native tests (`tests/contracts/pds-release.test.mjs` and `tests/contracts/pds-stage.test.mjs`) verify that `PIN`, `aiab-release.json`, `pds-release.json`, `package.json`, and `PROVENANCE.md` agree. Live preparation (`./tests/local.sh prepare`) checks that `pds-release.json`'s stock image equals `compose/pds.yaml` and verifies the pulled image's `/app/package.json` pins `@atproto/pds` `0.6.0`; with `ENTRYWAY_LATE_CUTOVER=1`, it also pulls and verifies the prebuilt `stagedImage`'s `/app/package.json` version. `./tests/local.sh up` requires every running PDS container to match its expected image and identical `@atproto/pds` library version.

## Development: CI lifecycle provenance

For contributors maintaining CI, `.github/workflows/ci.yml` owns the gated static checks, shared BuildKit image builds, PostgreSQL contract runs, selective change routing, live AiaB integration jobs, and scoped cleanup sequence.

Dependency installs, format, lint, syntax, types, schema, architecture, build, and all offline unit/contract tests (SQLite) run natively on Node 24 without AiaB. PostgreSQL database contracts run directly against an ephemeral `postgres:16.15-alpine3.24` service container without booting AiaB. Only live integration and E2E suites needing PDS, PLC, Entryway, or Mailpit boot managed AiaB environments. Local Docker remains rootless; hosted CI selects the standard `default` daemon explicitly. Private sandbox state, generated secrets, and CA material are never uploaded to CI caches or artifacts. See [local CI commands](../../docs/testing.md#development-automated-ci-checks) for reproduction, cleanup semantics, and evidence limits.
