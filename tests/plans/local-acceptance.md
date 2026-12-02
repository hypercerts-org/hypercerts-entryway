# Local acceptance plan

These checks cover the current managed sandbox. They do not close every
[outstanding acceptance requirement](README.md), and the raw moderation failure
remains explicit.

## Preparation

Use Docker with Compose v2 (`up --wait` support), Deno 2.8.3, Node 24, Git, Python 3, Bash and flock.

The main repeatable command is `./tests/local.sh fresh`. It clones pinned AiaB
into a unique temporary directory, uses an automatically selected subnet and
a unique project name, runs the complete ordered flow, then removes that exact
project and its volumes. Set `KEEP_FAILED_SANDBOX=1` to retain failed
state for diagnosis. Reports stay under `tests/artifacts/<project>/`.

For persistent debugging:
Run `./tests/local.sh prepare`, then `./tests/local.sh up`. Preparation downloads
Deno dependencies and image builds install pinned npm packages. Runtime services
and browser clients run inside Atmosphere in a Box with private DNS/TLS.

The persistent default project is `hypercerts-entryway`; the network is project
scoped and `prepare` selects the subnet automatically. The manifest contains
a fallback subnet but the CLI override governs generated state.
No host port or DNS changes are required. Mailpit captures sandbox SMTP.

## Ordered acceptance

1. `./tests/local.sh browser`: original registration, account, managed-PDS move,
   experience, public browser OAuth and access lifecycle journeys.
2. `./tests/local.sh contracts`: imported Node cases, including integration
   assertions consuming identities created by the browser run.
3. `./tests/local.sh migration`: fresh synthetic external source, verified
   destination owner, custody handoff, journal pauses/restarts, target checks
   and post-migration OAuth.
4. `./tests/local.sh interop-profile`: record the raw exit 2 and required missing
   moderation coordination. `all` checks that this is exactly the predeclared
   inherited gap before continuing; it does not turn it into a product pass.
5. `./tests/local.sh plc-recovery`: five provisioning reconciliation cases.
6. `./tests/local.sh process-crash`: actual signup process kills before and after
   PDS success, followed by same-DID reconciliation.
7. `./tests/local.sh authority-drills`: bounded local authority backup/restore,
   issuer-only skew and coordinated key replacement/restoration.
8. `./tests/local.sh resilience`: explicitly disrupt Entryway, then restart the
   core stack with volumes retained. Run alone and last; verify token/resource
   behavior during outage, restore service and check persistent identity/data.

`./tests/local.sh all` performs preparation and that order on fresh fixture state.
It is not a reset command. A completed fixture is revisited with
`./tests/local.sh reverify`; a reviewed interrupted migration can use
`./tests/local.sh migration-resume`. Errors stop the flow; manual recovery is
never invoked automatically. `./tests/local.sh down` retains state and volumes.

## Incoming migration

`fresh` runs the `incoming` group in its own disposable project:
`incoming-public-journey`, then `incoming-public-failures`, the same two targets
the per-PR `incoming` CI job runs. `./tests/local.sh fresh-group
incoming-public-journey incoming-public-failures` runs that group alone.

1. `incoming-public-journey`: one fresh account moves from an independent stock
   source PDS into Entryway through public endpoints, with integrity, inventory,
   PLC and hosting checks, then post-move email-code sign-in and OAuth.
2. `incoming-public-failures`: refused proofs, taken emails, handles and DIDs,
   source PLC head changes, a lost `createAccount` response, the pending account,
   and a restart of Entryway between two admitted steps.

`fresh` also runs a `registry` group: `registry-placement`, `registry-mode-change`
and `registry-rotation`, the steps of the per-PR `registry` CI job. Four runs
are local acceptance only and are not in CI, each alone in its own group:
`./tests/local.sh incoming-late-cutover` (the pinned capability build),
`./tests/local.sh fresh-group incoming-two-node`,
`./tests/local.sh fresh-group registry-placement-two-node` and
`./tests/local.sh fresh-group incoming-mode-change` (a real mode change in both
directions with a staged migration across an Entryway restart). The
[registry gates](../../docs/testing.md#registry-gates) say what each proves.

Two further incoming targets run by hand and are not in CI:
`./tests/local.sh fresh-group incoming-public-shapes` runs the journey for empty,
blob-free, blob-bearing and multi-collection repositories, and
`./tests/local.sh fresh-group incoming-two-node` runs it once on the two-node
PostgreSQL profile in each node order, as one-off evidence. See
[incoming migration targets](../../docs/testing.md#incoming-migration-targets) for
what each proves, the known defects and what remains outstanding.

## Evidence and boundaries

Reports/screenshots are under `tests/artifacts/`. Keep generated configuration,
private credentials, CA keys and volume data out of commits. The external flow
uses a privileged synthetic source adapter; it does not prove compatibility
with goat or PDS MOOver. Earlier browser cases read the test outbox directly;
newer experience cases use Mailpit. Report actual results in the PR or final
handoff, distinguishing wrapper equivalence from the failing moderation requirement.
Historical spike reports establish provenance only.

Use `fresh` for a clean replay. Persistent lifecycle commands never reset existing
accounts implicitly. Only the explicitly disposable `fresh` command removes its
own volumes during cleanup.

Deployment-foundation acceptance additionally runs `./tests/local.sh database-contracts`
and `./tests/local.sh resilience-profiles` after `fresh`. The latter requires all
three fresh profiles and rejects missing or single-process-only replica evidence.
See [deployment lifecycle and bounds](../../docs/deployment-profiles.md). Existing
raw moderation and [credential-lifetime limits](../../docs/implementation-assessment.md#known-limits)
remain unresolved.
