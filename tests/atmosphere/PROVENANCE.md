# Atmosphere in a Box consumer

Upstream: https://tangled.org/kandake.africa/atmosphereinabox
Pinned revision: `79ece7b6a381195cc9d9db51befae1d98f497531` (v0.8).

Uses the pinned-clone, repository-owned managed stack and validated access
projection pattern from `hypercerts/ePDS/e2e/atmosphere`. Entryway-specific
templates/client examples/skills were imported from the Entryway next-spike
parent commit `f7d3572499efc759f0329330a63010464189ba01`; they are consumer
source and are registered onto the pinned checkout, without patching AiaB
implementation or PDS code. The imported snapshot also included working changes
and later operational tooling; see [import lineage](../../docs/reuse-assessment.md#import-lineage).
Import provenance alone is not acceptance evidence. The [testing guide](../../docs/testing.md)
retains the moderation and independent-migration limits.

The clone and generated state live under ignored `tests/.runtime/`. No original
sandbox state, secrets or prior reports were imported.

Managed `pds1` and `pds2` run the PDS image named in `pds-release.json`, which
must equal the pinned revision's `compose/pds.yaml` image, with
`tests/support/start-pds.mjs` mounted so it uses the image's own
`@atproto/pds` (`install.py` renders it; `pds-release.mjs` and
`tests/local.sh` enforce sameness, see the
[bump checklist](../../docs/testing.md#bumping-the-reference-pds)).

The opt-in staged profiles (every group that sets `ENTRYWAY_LATE_CUTOVER=1`: `incoming-late-cutover`, `incoming-mode-change` and the two signed-move groups) run `pds1` on the recorded image plus exactly one change: a port of [atproto #5831](https://github.com/bluesky-social/atproto/pull/5831) (an entryway may create a deactivated account for an existing DID) to `@atproto/pds` 0.6.0. The registry moves `pds1` to staged mode by a promoted successor. `pds2`, `pds3` and `pds-history-c` run the recorded image unchanged.

- Port: <https://github.com/Ashex/atproto>, branch `entryway/stage-incoming-pds-0.6.0`, commits `2f073f7a4` and `647e03ed1e5cc0339c01d6797b620906742241af` on tag `@atproto/pds@0.6.0` (commit `fd0f815af7cbbd4db21301449e1036ae70e2c2ce`); reviewed tree `4e8a2f57e5b7304db1b0ff0fd853dfbb8d41bcfc`. The upstream licence applies (MIT or Apache-2.0).
- Committed artifact: `tests/support/pds-stage/entryway-stage-incoming.patch` (`git diff --binary --full-index` of the tag against the port head; five files, two of them runtime sources) and `tests/support/pds-stage/stage.json` (pins and expected hashes). The repository does not read the port checkout.
- Build: `tests/support/pds-stage/Dockerfile` starts from the recorded image, fetches the tag at the pinned commit, applies the patch, requires the resulting tree to equal the reviewed tree, transpiles the two patched sources (`transpile.mjs`, with the toolchain locked in `tests/support/pds-stage/package-lock.json`) after reproducing the image's own bytes for the unpatched sources, and copies four files (`dist/api/com/atproto/identity/getRecommendedDidCredentials.js` and `.js.map`, `dist/api/com/atproto/server/createAccount.js` and `.js.map`) over the image's `@atproto/pds`. Nothing else in the image changes. The declaration map `getRecommendedDidCredentials.d.ts.map` keeps its published content; Node never loads it.
- Checks: native tests compare the patch with `stage.json` and the record. Live preparation (`./tests/local.sh prepare` in the late-cutover profile) builds the image, then exports it and the recorded image without starting a container and fails unless exactly those four files differ, with the hashes in `stage.json`, the labels match, and the layers are the recorded layers plus one (`tests/atmosphere/stage_image.py`). `./tests/local.sh up` requires `pds1` to run the staged image.

## Development: CI lifecycle provenance

For contributors maintaining CI, `.github/workflows/ci.yml` owns the explicit
pinned-checkout, managed-image, access-projection and scoped-cleanup sequence.
The original design referenced ePDS's `.github/workflows/e2e-atmosphere.yml` and
`e2e/atmosphere/run.sh`; those checkouts are not runtime dependencies. The former
single verification wrapper has been replaced by visible workflow steps.
Dependency installs, format, lint, syntax, types, schema, architecture, build and
unit/lifecycle checks run natively on Node 24, without AiaB. Only live integration
and E2E needing PDS, Entryway or other services uses managed AiaB environments.
Entryway owns the lifecycle manifest, child registration, context checks and
container-run failure fixtures. Local Docker remains rootless; hosted CI selects
the standard daemon explicitly. No upstream tests are modified; PDS behavior changes only in the staged test profile described above.
See [local CI commands](../../docs/testing.md#development-automated-ci-checks)
for reproduction, cleanup semantics and evidence limits.
