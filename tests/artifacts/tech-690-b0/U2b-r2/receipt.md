# B0-U2b round 2 receipt

Base 3b78761, branch tech-690/b0-departure-facts. Test code only; nothing live.

## Loopback check (read-only, done first): the issuer admits the client
- Client form: `buildAtprotoLoopbackClientId({scope, redirect_uris:["http://127.0.0.1/"]})`, public, DPoP-bound (`tests/support/departure-facts-oauth.mjs:27-37`).
- `new OAuthProvider({...})` is built at `src/features/oauth-authorization/provider.mjs:137` and does not pass `loopbackMetadata`. In `@atproto/oauth-provider@0.22.5` (pinned, `package.json:48`) that option defaults to `atprotoLoopbackClientMetadata` (`node_modules/@atproto/oauth-provider/dist/oauth-provider.js:49`). `ClientManager.getClientMetadata` therefore resolves a loopback client id locally (`dist/client/client-manager.js:67, 79-90`). It does not go through the Entryway `safeFetch` (`provider.mjs:151`), which only restricts discoverable https metadata.
- Redirect: the library accepts `http` loopback redirect URIs for loopback clients (`client-manager.js:~285-340`, "Only loopback redirect URIs are allowed to use the http scheme").
- Policy: `getClientInfo` (`provider.mjs:152-160`) trusts only `config.trustedClientIds` (default the hosted client-metadata.json). The loopback client is therefore untrusted and always gets the consent screen: `/auth/consent` (`authorization-routes.mjs:498`), `prompt=consent` handling (`authorization-routes.mjs:186-199`). The signup consent skip only applies to `https:` clients (`provider.mjs:109-110`). The browser step answers sign-in and consent.
- Not checked: scope narrowing in the consent form (`consent.mjs`, `scope-reference.mjs`) and a live run. B0-H still confirms live.
- Result: no STOP.

## Finding -> change -> test (U2b-S1)
| Finding | Change | Test |
|---|---|---|
| Failed departure wrote no `sidecar.json`/`facts.json`; no leg could load the bundle | `departure-facts-build-run.mjs`: `fail()` observes the stages, writes both files (shared `writeBundleFiles`), marks `build-summary.json` `departure=failed`, banks rows, throws. The browser spec catches `BuildDepartureFailedError` so the container run completes. | `build-run.test`: "a departure that fails is a finding: the banked rows, the sidecar and the observed facts are written" |
| Capture/gate refused stages that differ from the table | `helpers/departure-facts.mjs` `bundleManifestViolations`: optional `departure: "failed"` makes the stages need only be known stage values; any other `departure` value is invalid. `snapshot.mjs`: capture reads the build mark into the manifest, the gate skips the table-equality check for a failed bundle (observed vs manifest still compared), the identity file prints `bundle-departure=failed`. | `helpers/departure-facts.test`: "a manifest marked departure=failed accepts observed stages and nothing else" |
| Launcher ran all three legs and exited 0 | `run-departure-facts.sh`: reads the mark after the build, runs only leg X, exits non-zero. `departure-facts-run.mjs`: leg X on a failed bundle also writes the rows of A and B (all not-probed, `stage-failed`, no request sent), so the merge covers the matrix. | `run.test`: failed build -> leg X -> F4 (i) and F6-on-C probed, all else not-probed, merge covers the matrix, exit 1. `lifecycle.test`: failed departure is captured, restored and gated; only X runs; non-zero exit. |

Before the fix (source changes reverted, tests kept): 4 tests failed (the four above). After: all pass. Spec nuance: "only leg X runs" is implemented as only X being started; X's process writes the A/B not-probed rows without sending a request.

## Shared files changed
`tests/support/helpers/departure-facts.mjs` (manifest validator), `tests/support/departure-facts-snapshot.mjs` and `tests/support/run-departure-facts.sh` (U2a-area, per the supervisor ruling), `tests/support/departure-facts-stubs/build.mjs` (new `DEPARTURE_FACTS_STUB_DEPARTURE=failed` knob), `tests/browser/departure-facts.spec.mjs`. `departure-facts-build.mjs` only had a comment added (it already exited 0 once the spec no longer throws; its output check needs facts/sidecar/rows, which now exist).

## Not done
No live run. `tests/support/departure-facts-build.mjs` (the host slot) has no runtime test of the failed path beyond the stubbed lifecycle.
