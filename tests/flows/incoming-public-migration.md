# Test an independent account moving into Entryway

Use this flow specification to verify moving an account from an independent stock PDS into Entryway over public pages and XRPC endpoints, without private fixture commands.

## Prerequisites

Run `./tests/local.sh fresh-group incoming-public-journey` in a disposable Atmosphere in a Box project. If you already ran `./tests/local.sh prepare` and `./tests/local.sh up` in an owned persistent project, run `./tests/local.sh incoming-public-journey` instead. For setup and cleanup instructions, see the [testing guide](../../docs/testing.md#public-incoming-journey).

## Inputs

Prepare the following inputs for each move:

- **Environment endpoints:** The project's access projection identifies the standalone stock source, PLC directory, and Mailpit. Service configuration supplies the Entryway issuer, service DID, and destination handle domain.
- **Account credentials:** Use separate fresh source and destination emails, different handles, generated passwords, and a client-held recovery key. Verifying the destination email proves control of the destination mailbox only, not source account authority.
- **Optional invitation:** When a deployment requires invitations, an administrator issues an invite code separately. The migrating account supplies only the invite code, never administrator credentials.

## Steps and assertions

Run the single-node journey in the following order.

1. **Create and inventory the standalone source account.**
   - Create an account on the stock source. By default, upload a PNG and write a profile referencing it.
   - To cover additional repository shapes, run `./tests/local.sh fresh-group incoming-public-shapes`, which tests the default blob-bearing profile plus an empty repository, a profile without a blob, and a profile with an avatar and two posts.
   - Read back all seeded records and blob bytes across all list cursors, and compare them against the seed writes. Capture this inventory now because a deactivated stock source answers `listRecords` with HTTP 400 after step 6.
   - Export the repository CAR before handoff, verify it for the source DID, and verify its commit signature against the pre-move PLC signing key.
   - Keep the original source session for the cutover checks in step 8.

2. **Verify the destination email and prepare the arrival.**
   - Verify the destination email by one-time password (OTP).
   - Submit a fresh verification code, the source DID, and the destination handle on the incoming migration page.
   - Expect HTTP 200 with `no-store` caching and a one-time 32-character arrival code that never appears in the URL.
   - Retain the prepared handoff payload and destination endpoint.

3. **Sign and submit the PLC handoff.**
   - Obtain PLC confirmation at the source email and sign the prepared operation on the stock source.
   - Submit the handoff to Entryway with a source service JWT bound to `submitPlcOperation`:
     - Wrong arrival code returns HTTP 409 `ArrivalExpired`.
     - Correct arrival code with a JWT bound to `createAccount` returns HTTP 403.
     - Both valid return HTTP 200 `no-store`.
   - Before creating the destination account, read the PLC head and compare the entire signed operation, including its signature.
   - If the move is abandoned at this point, Entryway keeps its rotation key on the DID; arrival expiry does not remove it.

4. **Create the paused destination account.**
   - Mint a fresh `createAccount` service JWT and send the arrival header, destination handle, password, recovery key, and any required invite code.
   - Expect HTTP 200 `no-store` with the original DID, destination handle, and `active: false`.
   - Exact replay returns HTTP 409 `OperationConflict`.
   - Entryway refuses ordinary `getSession` requests while the account is paused.

5. **Check malformed CAR refusals, import the repository, upload blobs, and activate.**
   - In the default blob-bearing shape and the multi-collection shape, send three malformed copies of the verified CAR to the paused destination with the tracked credential before importing the valid CAR:
     - One byte altered in a record's string field (a post's text, or the profile's display name when no post exists) under its CID returns HTTP 500 `InternalServerError` from the pinned stock PDS.
     - A CAR truncated halfway through a block's data returns HTTP 500 `InternalServerError`.
     - An otherwise valid CAR with one record's block removed from its position returns HTTP 400 `InvalidRequest`. The stock export orders blocks by revision and CID, so the final block is not reliably a record.
     - After each refusal, `checkAccountStatus` (inactive, zero indexed records, unchanged commit and revision) and the destination's `getRepo` export must match the pre-attempt state.
   - In every shape, record the destination's `checkAccountStatus` revision, import the verified CAR directly to the prepared destination with tracked credentials, and verify that the revision changes. The revision change distinguishes an imported empty repository from a no-op.
   - When the repository references blobs, check that `importedBlobs < expectedBlobs` and the blob CID appears in `listMissingBlobs` before upload. Upload the saved bytes, then confirm equal blob counts and an empty missing list.
   - Confirm a repository commit exists while the destination remains inactive.
   - Refresh the session at Entryway (HTTP 200), activate the account at the stock destination with the refreshed credential, and verify activated status.

6. **Verify destination state and deactivate the source.**
   - Confirm the prepared destination origin differs from the source origin.
   - Compare all destination record URIs, values, and CIDs, plus all blob CIDs and bytes, against the saved source inventory (excluding commit CIDs).
   - Confirm the PLC document names the prepared endpoint and destination handle, with the recovery key first in the rotation list followed by the approved handoff keys in order.
   - Confirm password `createSession` at Entryway succeeds with either handle or DID and returns the source DID.
   - Deactivate the source account, then verify that the tracked destination refresh still returns HTTP 200 and the original DID.

7. **Verify post-move OTP sign-in and OAuth clients.**
   - Sign in by destination OTP in a fresh browser context and confirm the original DID.
   - Authorize the independent browser SDK by destination handle with visible consent, and verify the returned DID and Entryway issuer.
   - Read back the SDK's DPoP write via its audience-derived link at the prepared PDS.
   - Reload the browser, verify the DID again, refresh the session, and read back a second write made with a different access token.
   - Revoke the client session and confirm its refresh session disappears from Entryway's account page, not only from the client.
   - Separately authorize the confidential client and verify its subject, destination audience, and write URI.

8. **Verify credential behavior on the deactivated source.**
   - Writing with the original access token returns HTTP 401 `AccountDeactivated`.
   - Refreshing with the original refresh token returns HTTP 200 for the source DID with `active: false` and `status: deactivated`.
   - Writing with the rotated access token also returns HTTP 401 `AccountDeactivated`.

The migrating client chooses what data to transfer and when to activate. This flow checks the exported fixture state and does not cover source writes made after export. For separate restart-boundary coverage, see the [synthetic migration flow](external-migration.md).

## Two-node run

Run `./tests/local.sh fresh-group incoming-two-node` to collect multi-node evidence (see the [testing guide](../../docs/testing.md#public-incoming-journey-on-two-nodes)). This run is manual evidence, not a CI gate. It executes the full incoming journey twice on the two-node PostgreSQL profile with fresh accounts: once starting on `entryway`, and once starting on `entryway-replica`.

1. **Alternate nodes across steps 2 through 6.** Preparation runs on node 1, handoff on node 2, creation on node 1, tracked refresh on node 2, password sign-in on node 1, and tracked family refresh on node 2. Each stage sends `x-profile-node`, must be answered by the pinned instance, and uses a different instance from its adjacent stages for the same DID.
2. **Observe activation routing.** Activation is observed rather than pinned because the stock destination forwards `activateAccount` to Entryway via the issuer URL. Ingress receipts must contain at least one HTTP 200 activation request, and the run records which node handled it.
3. **Split step 7 across both nodes.** The email-code session and browser SDK authorization (including authorization-code exchange) run on node 1. The SDK then refreshes that grant on node 2 at the same issuer, presenting the refresh token from code exchange and receiving the same subject. A write with the refreshed session succeeds while every transferred record and blob stays unchanged alongside the two writes. Revocation runs on node 1, and the confidential client runs on node 2.
4. **Keep repository transfers direct.** CAR import and blob uploads go directly to the destination PDS, so no Entryway node serves them.

### Routing and CORS preflight notes

Browser requests are pinned by routing only the issuer origin, except for confidential-client authorization. Because confidential-client authorization redirects from the client origin into the issuer (which a route handler does not follow), it uses context-wide extra headers and must make no scripted issuer request. Each pinned request carries a stage tag recorded by ingress so each stage is judged by its own requests rather than response arrival order, and consecutive stages must show different instance IDs.

While any Playwright route is active, Playwright answers intercepted CORS preflights itself, so routed stages do not exercise real server preflights. In the single-node journey, no route is installed: Entryway answers `/oauth/*` preflights, and Caddy ingress (`atproto_cors` in `tests/support/entryway-ingress.Caddyfile`) answers `/xrpc/*` and `/.well-known/atproto-did` preflights.

## Failure and restart cases

Run `./tests/local.sh fresh-group incoming-public-failures`, or run `./tests/local.sh incoming-public-failures` after `prepare` and `up`. For invocation details, see the [testing guide](../../docs/testing.md#public-incoming-failure-cases).

Each move uses fresh source account, source email, and destination email credentials. Unless noted otherwise, each refusal asserts its HTTP status and error code, confirms the source DID's PLC head is unchanged (nothing published), and confirms the arrival's state and version on `/incoming` are unchanged (nothing claimed). When a valid same-code retry exists, the test runs it after the refusal so a malformed request cannot pass as a refusal. Cases 8 and 9 record an admission before refusal (advancing the arrival version); those cases instead confirm that the DID's entire PLC audit log is unchanged and no destination repository exists.

The following table summarizes all nine failure and restart cases.

| Case                                 | Trigger                                                                                  | Expected status and code                                                                                              | State invariant                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1. Expired and foreign proofs        | Expired `submitPlcOperation` JWT, then second-account JWT, then fresh JWT                | 403 `AccountMismatch`; 409 `ArrivalExpired`; 200 `no-store`                                                           | Refusals leave PLC head and arrival unchanged; fresh JWT publishes exact signed handoff                                     |
| 2. No recovery key                   | Create destination with only handle (and any invite)                                     | 200 `no-store`, `active: false`                                                                                       | After activation, PLC rotation list equals approved handoff list exactly                                                    |
| 3. Lost `createAccount` response     | Discard creation response, replay, then recover via `/incoming/recover`                  | 409 `OperationConflict`; recovery 200 `no-store`; old tokens 400 `ExpiredToken` at Entryway                           | Replacement refresh rotates (200) and completes import, blob upload, and activation                                         |
| 4. Pending account before activation | Access `/account`, console posts, handle OAuth, and email-code sign-in while paused      | 409 on `/account` and console posts; 404 on `/.well-known/atproto-did`; observed 404 on `/auth/verify` (known defect) | Arrival stays paused and pending; no consent form offered; browser never returns to client                                  |
| 5. Destination email taken           | Ordinary signup claims destination email after preparation                               | 409 `EmailNotAvailable` on handoff and new preparation                                                                | Nothing published or claimed; existing account keeps DID, handle, email, and PLC head                                       |
| 6. Restart between admitted steps    | Restart Entryway after handoff, renew arrival code, replay handoff, then create          | Superseded code 409 `ArrivalExpired`; renewed replay 200 `{}`; wrong JWT 403 `AccountMismatch`; valid create 200      | Container start time changes; single handoff on PLC; full move completes                                                    |
| 7. Handle or DID already hosted      | Prepare with hosted handle or DID; claim prepared handle before handoff                  | 409 `HandleNotAvailable`; 409 `IdentityConflict`                                                                      | Earlier arrival unchanged; ordinary accounts and migrated repository stay intact                                            |
| 8. Foreign PLC head before creation  | Source runs `updateHandle` after handoff; attempt creation and `/incoming/resume`        | 409 `OperationRecoveryRequired` on creation, replay, and resume                                                       | Admission saved (version advances, state stays `handoff published`); PLC log unchanged; `getRepoStatus` 400 `RepoNotFound`  |
| 9. Superseded signed handoff         | Source runs `updateHandle` after signing handoff; submit re-signed and superseded copies | Re-signed 400 `InvalidPlcOperation`; superseded 409 `OperationRecoveryRequired` (known defect)                        | Re-signed claims nothing; superseded currently claims arrival (version advances, state stays `prepared`), publishes nothing |

### Case details

The following notes capture the exact assertions and known defects for each case.

1. **Expired and foreign proofs before admission.**
   - Prepare the arrival (steps 1 and 2) and sign the handoff.
   - Request a `submitPlcOperation` token from the stock source's `getServiceAuth` with `exp` two seconds ahead (the stock source accepts any future `exp` up to one hour). Verify its issuer, method, lifetime, and audience (equal to Entryway's service DID).
   - Wait for expiry and submit: expect HTTP 403 `AccountMismatch`, the documented code for a source JWT that fails verification.
   - Submit a `submitPlcOperation` JWT minted by a second account on the same source: expect HTTP 409 `ArrivalExpired`, because Entryway selects the arrival by code and credential DID before verifying the token.
   - Submit a fresh valid JWT: expect HTTP 200 `no-store` and confirm the PLC head equals the signed handoff.

2. **No recovery key.**
   - Create the destination account with only the handle (and any invite): expect HTTP 200 `no-store` and `active: false`.
   - After activation, confirm the PLC rotation list equals the approved handoff list verbatim. This serves as the control for step 6's recovery-key ordering.

3. **Lost `createAccount` response.**
   - Discard the creation response and send an exact replay: expect HTTP 409 `OperationConflict`.
   - Confirm the `/incoming` status page shows the arrival paused and pending.
   - Request a fresh email code and POST `/incoming/recover` with the code and current version: expect HTTP 200 `no-store` and new credentials for the same DID.
   - The stock destination still accepts the earlier access token until it expires (about five minutes). Entryway refuses the earlier refresh token at `refreshSession` and the earlier access token at `activateAccount` with HTTP 400 `ExpiredToken`.
   - Confirm the replacement refresh token rotates (HTTP 200), and its access token imports the repository, uploads the blob, and activates through the stock destination. Confirm the destination serves the source inventory.

4. **Pending account before activation.**
   - Runs inside case 3 after the replay conflict and before recovery.
   - Using the owner's verified session from preparation, `/account` returns HTTP 409 `"Migration in progress"` with the pending notice (`"This account is part of an unfinished incoming migration"`). Console POST requests (`status`, `handle`) carrying the browser's CSRF field return the same HTTP 409 page, and the arrival stays paused and pending.
   - Authorizing the browser SDK by destination handle cannot start because `/.well-known/atproto-did` returns HTTP 404 for a provisioning account (the client displays its own error). After activation (case 2), the same endpoint returns HTTP 200 with the DID.
   - **Known defect on email-code sign-in:** Intended behavior is that email-code sign-in succeeds, creates a session, and displays the pending page without offering OAuth consent. Observed today, `/auth/verify` returns HTTP 404 with `"Unable to continue"` (`"Account not found"`) and commits no session (`/incoming` still redirects to `/login`), both at `/login` and after the OAuth email-code step by DID. No consent form appears and the browser never returns to the client.
   - Ordinary tests pin the observed page; two separate known-failure tests assert the intended sign-in and OAuth pending-notice behavior.
   - **Root cause:** `assertLoginEmail` (`src/features/account-settings/security.mjs`) calls `syncBoundAccountEmailVerification`, whose `account()` lookup (`src/database/drizzle/account-authority.mjs`) refuses `provisioning` accounts. Until that defect is fixed, the OAuth consent guard (`src/features/oauth-authorization/consent.mjs`) is never reached; for a single bound provisioning account, `src/features/email-login/routes.mjs` routes to the signup pending notice before consent, leaving the consent guard reachable only from the account chooser.

5. **Destination email taken after preparation.**
   - Prepare a second move, then sign up an ordinary Entryway account with that same verified email in another browser.
   - Submitting the signed handoff returns HTTP 409 `EmailNotAvailable` with nothing published or claimed.
   - Requesting a new preparation for that email also returns HTTP 409 `EmailNotAvailable` and leaves the earlier arrival's state and version unchanged.
   - The ordinary account keeps its DID, handle, verified email, PLC head, and handle resolution. No same-code retry exists.

6. **Restart between admitted steps.**
   - Runs in two browser phases with an Entryway restart between them.
   - Phase 1 prepares the arrival, signs the handoff, and submits it with a 20-second source JWT (HTTP 200; PLC head equals the handoff).
   - The controller restarts Entryway, waits for health, and verifies that the Entryway container's start time changed.
   - Phase 2 signs in by email code, confirms the arrival is still `"handoff published"`, and renews the arrival code via `/incoming/renew` with a fresh email code (HTTP 200 `no-store`, new code).
   - Replaying the handoff with the superseded code returns HTTP 409 `ArrivalExpired`. Replaying it with the renewed code and the now-expired phase 1 JWT returns HTTP 200 `{}` because an already-admitted method is not re-verified; the PLC head remains the single handoff.
   - Sending the first `createAccount` body with a `submitPlcOperation` JWT returns HTTP 403 `AccountMismatch` with the PLC head and arrival unchanged. Because an exact replay of a recorded admission succeeds without a credential, this confirms phase 1 recorded no creation admission.
   - Sending the same body with a fresh `createAccount` JWT, password, and recovery key returns HTTP 200 (new admission). Import, activation, inventory comparison, and recovery-key ordering complete the move.
   - This case verifies a restart between admitted steps, not an interruption during provisioning.

7. **Handle or DID already hosted at the target.**
   - Runs after case 5, reusing its ordinary account and the activated migrated DID from case 3.
   - A fresh owner prepares a fresh source account with an unused handle, then submits three additional preparations (each with a fresh email code):
     - The ordinary account's handle returns HTTP 409 `HandleNotAvailable`.
     - The ordinary account's DID returns HTTP 409 `IdentityConflict`.
     - The migrated DID returns HTTP 409 `IdentityConflict`.
     - Each refusal leaves the owner's earlier arrival unchanged.
   - A second ordinary account signs up with the prepared handle. Submitting the signed handoff then returns HTTP 409 `HandleNotAvailable` with nothing published or claimed.
   - Both ordinary accounts keep their DID, PLC head, and handle resolution (and the signed-in account keeps its console session and email), and the destination still hosts the migrated repository. No same-code retry exists.

8. **Foreign PLC head between handoff and creation** (`tests/browser/incoming-public-identity.spec.mjs`).
   - After handoff publication, the source user changes their handle at the stock source (`updateHandle`), publishing a source-signed operation atop the handoff that keeps its rotation list (including Entryway's key).
   - `createAccount` with a fresh JWT returns HTTP 409 `OperationRecoveryRequired`. The creation admission is saved (the arrival's version advances while its state stays `"handoff published"`), because provisioning continues only over the saved handoff or saved move.
   - Exact replay and the owner's `/incoming/resume` return the same HTTP 409 `OperationRecoveryRequired`.
   - At each check, the DID's PLC audit log matches what the source published, the destination hosts no repository (`getRepoStatus` returns HTTP 400 `RepoNotFound`), and the destination handle does not resolve.
   - The user removes Entryway's rotation key through the stock source (`requestPlcOperationSignature`, `signPlcOperation` with the earlier rotation list, and `submitPlcOperation`). Subsequent creation still fails with the same refusal and appends nothing.
   - The sandbox does not require invitations and Entryway has no public endpoint to inspect invitation reservations, so invite-required deployments are not covered by this case.

9. **Superseded signed handoff.**
   - The source signs the prepared handoff, then the user changes their handle at the source so the signed handoff's predecessor is no longer the PLC head.
   - A handoff re-signed on the new head returns HTTP 400 `InvalidPlcOperation` because its predecessor differs from the one saved at preparation; nothing is claimed.
   - **Known defect on the superseded handoff:** Because its predecessor matches the saved one, validation passes and the claim, replay binding, and signed handoff commit before the head-divergence check runs inside handoff dispatch after the dispatch marker is written (`src/features/external-migration/submit-handoff.ts`).
   - Observed today, it returns HTTP 409 `OperationRecoveryRequired` and publishes nothing, but claims the arrival: the version advances while the state stays `"prepared"`, and the status page shows no unresolved-request notice.
   - Exact replay and `createAccount` return HTTP 409 `OperationRecoveryRequired` and publish nothing. `/incoming/cancel` returns HTTP 409 `OperationRecoveryRequired`, and a new preparation for the DID returns HTTP 409 `OperationPending`.
   - [Supported operator recovery](../../docs/shared-operations.md#supported-operator-recovery) cannot release the claim: an approved retry observes the diverged head and refuses again, and no generic force-clear exists. The DID, prepared handle, and destination email remain held at this Entryway while the source retains full DID authority.
   - Ordinary tests pin this observed behavior. Two known-failure tests assert the intended outcome: a fresh superseded handoff is refused with the arrival version unchanged and nothing claimed so a new preparation succeeds, and a claimed arrival displays the unresolved-request notice documented in [supported operator recovery](../../docs/shared-operations.md#supported-operator-recovery).

### Related coverage and contract-only cases

Other interruption points are verified outside `incoming-public-failures`:

- **Covered elsewhere in this flow:** An import with a withheld blob is covered in step 5, a lost `createAccount` response and replay in case 3, and a restart between admitted steps in case 6.
- **Applied-but-lost destination creation and deactivation:** Covered by `./tests/local.sh incoming-arrival-live`.
- **Continuation from a claim that lost its lease (contract-only):** A public client cannot hold a request open past expiry or stall a worker, so lease-loss fencing is tested in contract suites.
  - **Lease cadence:** A lease exists only while a single request runs. The request acquires it and renews every 30 seconds or a quarter of `OPERATION_LEASE_MS`, whichever is shorter (`src/accounts/operation-ownership.ts`, `run`; `src/config.mjs`), where `OPERATION_LEASE_MS` is at least five seconds.
  - **Why public clients cannot trigger it:** Reproducing lease loss requires pausing an Entryway process mid-request, after which a successor hits the open dispatch receipt and needs operator approval with administrator credentials. Concurrent requests to two nodes contend for the lease (`OperationPending`) instead of losing it.
  - **Contract coverage:**
    - `tests/contracts/incoming-activation.test.mjs` ("a stale owner cannot finish activation"): an expired-lease owner receives `OperationLeaseLost` while its successor resumes; the account stays `provisioning` with the activation receipt open, and a fresh request receives `OperationRecoveryRequired`.
    - `tests/contracts/incoming-arrival-storage-journal.test.mjs` ("persisted arrival ownership"): each listed arrival storage write refuses a stale or expired owner and changes nothing (`claimArrival` is excluded from that list).
    - `tests/contracts/operation-ownership.test.mjs`: fences a paused PostgreSQL worker after another process takes over.
    - `tests/contracts/incoming-arrival-reconciliation.test.mjs` (cut `lease-takeover`): a new worker takes over the lease of a killed worker; the old claim receives `OperationLeaseLost`, and the arrival ends pending (created, paused, and bound, not activated).
  - **Coverage gap:** Neither live runs nor these contract tests verify that the current owner completes the move while a stale owner is refused.
- **DID becoming hosted after preparation (contract-only):** Publicly, a DID becomes hosted at Entryway only through another arrival, whose claim returns `OperationPending` until published; after publication, the DID's signing key belongs to the destination, so the earlier arrival's source JWT fails with HTTP 403 `AccountMismatch`. The `IdentityConflict` handoff refusal is covered by `src/features/external-migration/incoming-xrpc.test.mjs` ("admission refuses IdentityConflict with 409 when it arose since preparation").

## Known limits

If a handoff is published and the destination account is never created, Entryway's rotation key remains on the DID after the source's keys. Arrival expiry and local cleanup do not remove it, and Entryway provides no automated cleanup after abandonment. The user can remove the key through the source PDS with `requestPlcOperationSignature` and `signPlcOperation` (see [cancellation](../../docs/incoming-migration.md#cancellation)).

Every published handoff in the failure suite completes except case 8, where the user removes Entryway's key through the source. However, the failure suite leaves claimed arrivals in the sandbox until cleanup: case 8's arrival and case 9's superseded arrivals (from the observed-behavior test and, until the defect is fixed, from the known-failure test) hold their DIDs, handles, and emails until the sandbox is removed.
