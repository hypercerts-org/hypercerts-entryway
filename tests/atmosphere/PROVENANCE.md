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

The opt-in `incoming-late-cutover` profile builds the upstream `pds` Docker target at merge revision `9c31da3d73bbc35ca1b1e32d1fd488acfd754c61`, containing [atproto #5831](https://github.com/bluesky-social/atproto/pull/5831) on PDS 0.5.64. The first managed destination runs that image with the sandbox launcher, and the registry moves `pds1` to staged mode by a promoted successor. The source and remaining backend use the standard templates.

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
the standard daemon explicitly. No upstream tests or PDS behavior are modified.
See [local CI commands](../../docs/testing.md#development-automated-ci-checks)
for reproduction, cleanup semantics and evidence limits.
