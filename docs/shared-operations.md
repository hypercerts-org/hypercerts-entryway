# Shared account operation ownership and recovery

Account, registration, security, PLC, and both migration orchestrators share database-backed admissions and fenced execution claims. Mail delivery, supported Better Auth OTP flows, and placement reservations coordinate through the same authority transactions. For database setup, see [Database configuration and contracts](database.md). Deployment readiness and draining operate alongside these rules without relaxing any recovery requirement; see [Deployment lifecycle](deployment-profiles.md).

## Authority claim primitives

Entryway separates durable operation intent from transient worker execution so concurrent replicas and crashed processes cannot corrupt account state.

### Admissions, claims, and journals

Two tables coordinate exclusive work:

- **`authority_operations`** separates durable operation intent and pending external work from individual execution attempts.
- **`operation_admissions`** reserves a target resource for that operation. Each claim carries a worker ID, a unique attempt ID, a monotonically increasing fence, and a database-clock lease.

Operations record their authority identifiers and intent under the following rules:

- **Registration admission.** Registration first admits the normalized email, public handle, target host, and optional recovery key, then binds the reserved DID to that same operation. Saved public intent survives an uncertain or acknowledged key allocation before any DID exists.
- **Continuation journals.** Automatic account, pre-DID registration, security deletion, and managed migration continuations record their authority operation ID under the same fenced transaction. They reacquire only that exact pending admission and reread the current journal under its fence, preventing an obsolete scheduler snapshot from allocating keys or starting a replacement operation.
- **Scheduled deletion.** Scheduled deletion uses a separate named admission. Before creating an operation, the acquisition transaction verifies against database time that the account is still deactivated and the exact nominated deadline is due. Changed or cancelled schedules create no admission or external attempt. Already-pending deletions continue through their saved journal, and explicit deletion keeps its existing authorization rules. The date is saved only after the user enters a mailed code.
- **Request coalescing and digests.** Admitted reconciliation bypasses the public coalescing map so a matching queued request cannot block on itself. Matching local requests coalesce, while changed public recovery custody fails with a conflict. Request digests include only minimal stable public intent and exclude invite codes, passwords, proof secrets, proof codes, and bearer tokens.

### Leases, nesting, and fenced writes

The following table summarizes execution lease settings and concurrency boundaries.

| Mechanism | Behavior and limits |
| --- | --- |
| Execution lease | Defaults to 120 seconds with a 30-second renewal interval. Set `OPERATION_LEASE_MS` (5000 to 600000 ms) to override the lease; renewal then runs every 30 seconds or one quarter of the lease, whichever is shorter. A shorter lease lets another node recover a crashed owner sooner. |
| Instance exclusion | Local scheduling keeps ordered calls within one process; database claims enforce exclusion across independent instances. |
| Nested and delegated work | Nested work must reuse the same operation, intent, and already-bound resource. Named delegated account work may reuse its outer operation only for that admitted DID; any other DID is rejected. |
| Fenced mutations | Fenced writes verify the current worker, attempt, fence, and unexpired lease inside the same physical transaction, including a check before commit. Reads stay available, and expired continuations cannot commit fenced writes. |
| Dispatch preflight | Preflight rejects expired or replaced claims and requires a durable pending checkpoint. Because a process can pause after preflight and resume after expiry, preflight does not fence upstream services. Renewal and release use named store operations so a stale release cannot free a successor's admission. |
| Pending checkpoints | A pending checkpoint retains admission after an execution failure. Without a pending checkpoint, lease expiry retires all admission aliases and lets changed intent start with a new operation ID. Multi-write local mutations use one transaction so a crash before external work cannot orphan an account. |

### External attempts and upstream fencing limits

No database fence can cancel an HTTP request already sent to an unchanged PDS. Observing an active account does not prove an earlier delayed activation finished, because that delayed request could still apply after a later deactivation. Because the pinned PDS provides no attempt fence or completion receipt for this operation, an uncertain attempt retains admission indefinitely until definitive reconciliation or authorized operator recovery. A matching status read, lease expiry, HTTP cancellation, or Entryway process exit alone never clears an uncertain attempt.

Each external attempt follows strict persistence rules:

- **Pre-dispatch recording.** Before dispatch, Entryway records the operation, execution attempt, fence, target, method, and public intent.
- **Public-only projections.** Acknowledgement stores only an explicit public projection. Raw tokens, private keys, and full transport payloads are never retained. Resuming an acknowledged step reuses its validated projection without redispatching.
- **Replay-safe key allocation.** Allocating another unbound repository signing key or KEM key during signup or move recovery is labeled `replay-safe`, because the first key may already exist on the PDS; it is never treated as proof that the earlier allocation did not apply.

### Narrow completed rejections on hosted PLC submission

The one-shot hosted `submitPlcOperation` path recognizes a narrow set of completed rejections when the HTTP response body is fully consumed and strictly decoded as HTTP 400 `InvalidRequest`:

- An audited pre-publication PDS invariant message (the pinned PDS validates operation shape, rotation key, service type and endpoint, signing key, and handle before publication).
- The exact signature-error message bound to the submitted public operation (the directory rejects that invalid signature before its transaction).
- The exact directory message `If-Match does not match the most recent operation` for a submitted operation with a non-empty `prev` (recorded with reason `stale-predecessor`). The directory raises this refusal before validation and before its transaction, proving this request wrote nothing without proving the operation is absent from the directory (a duplicate may already be the head).

A generic HTTP 400 response does not meet these conditions. When a rejection matches, Entryway records `rejected` with only a stable reason, status, and error code, completes the exact one-shot operation, releases its admission in one fenced transaction, and returns the original 400 response. Prior acknowledged recovery attempts and attestations remain intact.

This settlement path is excluded if another unfinished obligation, a staged workflow, a stale execution, or a mismatched attempt exists. The local continuation stops, and its cleanup cannot release a later owner. A crash before settlement leaves the operation pending, while a committed rejection cannot leave an acknowledged-but-pending PLC orphan. Unknown errors, malformed or interrupted bodies, response loss, and post-publication errors keep the standard recovery requirement. Empty successful replies remain supported. This classification applies only to one-shot `submitPlcOperation`, not to account creation, status changes, migrations, or other upstream writes.

### Directory precondition on Entryway's own PLC updates

Entryway submits PLC operations directly to the configured directory in four places: PLC key rotation of imported accounts, handle changes, incoming handoffs and staged cutovers, and retained returns. All four use the shared `CustodyPlcClient`, which enforces the following precondition rules:

- **Update-only header.** `CustodyPlcClient.sendOperation` attaches `If-Match: "<prev-cid>"` (quoting the submitted operation's `prev` CID, matching `@atproto/pds` 0.7.1 / `@did-plc/lib` 1.0.0) whenever `prev` is a non-empty string. Creations never carry `If-Match`, and Entryway submits no creation to the directory itself.
- **Directory behavior.** Sending `If-Match: "<prev-cid>"` marks the request as an update, as the reference PDS does, and tells supporting directories to reject the request with HTTP 412 when the directory does not hold the DID or when the current head no longer equals `prev` (including for a duplicate submission that is already the head). Directories without support for the header ignore it.
- **HTTP 412 outcomes.** `sendOperation` never repeats a request. Key rotation reads the directory head again after any send error: if Entryway's keys are already present it verifies the account; otherwise it records `PlcRejected`, continues with the remaining due accounts in the batch, and starts a new attempt later with backoff. Dispatched writes (handle changes, incoming handoffs and staged cutovers, and retained returns) are never resent automatically; what happens next depends on what the directory shows:
  - Head is this operation: operator recovery completes it.
  - Head is still `prev`: operator `retry-if-safe` can resend it.
  - Head moved elsewhere: operator recovery refuses a diverged head and the operation stays pending for investigation, except for an overtaken default-path incoming handoff (released by one **Resume saved steps** when superseded by an equal-or-higher-priority signer, see below) and a staged cutover (which follows its reapproval path below).
- **Alignment with hosted `submitPlcOperation`.** The pinned PDS sends the same `If-Match: "<prev-cid>"` header on hosted `submitPlcOperation` (documented above, where the PDS relays the directory's refusal as HTTP 400 `InvalidRequest`). On Entryway's own direct submissions, the directory's HTTP 412 is never auto-settled as a completed rejection.

### Local completion and custody refresh markers

Final row and journal updates share a single transaction. Deletion's feature-owned recovery cleanup runs inside that final transaction, and handle completion releases only the previous handle claim in its transaction.

If a process stops after local completion but before releasing admission, reconciliation verifies the complete journal and exact public intent, nominates the existing acknowledged operation ID, and conditionally reacquires that same pending admission. A stale nomination cannot create a new operation, and reconciliation finishes local cleanup without repeating external work. Any unresolved external attempt excludes this path.

When ancillary registration evidence cannot be read, Entryway writes only durable `custody:refresh-pending` markers for the existing account reconciler rather than scanning the fleet. Refresh acquires a separate `custody-observe` admission, so conflicting or uncertain account work blocks directory access. Successful observation and marker removal commit together; failed refresh retains the marker without activating pending accounts or settling external attempts.

## Supported operator recovery

Entryway administrator authorization protects `POST /_operations/status` and `POST /_operations/recovery`. PDS administrator credentials do not authorize these endpoints.

`POST /_operations/status` accepts an affected DID, a normalized `email:` resource, or an `arrival:<did>` resource. It returns safe attempt identifiers, the target, and the current authorization ID, version, and action when present. It omits request payloads, audit history, credentials, and private signing material.

An administrator can do the same for one account without these endpoints. The account's page at `/admin/accounts/<did>`, and `org.hypercerts.entryway.admin.getAccount`, show each uncertain attempt; the form below the attempt, and `org.hypercerts.entryway.admin.authorizeAccountRecovery`, authorize its recovery. Both accept only the attempt that is pending on that account, need the same preconditions and references, and record the administrator in `security:events` in the transaction that stores the authorization. A [PDS operator](pds-registry.md#roles) can use both for an attempt that was sent to a current address of one of their PDSes. A stuck sign-up is found under the DID it created, so another account with the same email address never shows it. A sign-up that stopped before it created a DID has no account page: use the `email:` resource above.

### Recovery preconditions and authorization requests

Before authorizing recovery, the operator must establish both of the following facts:

1. **Dispatcher isolation.** The old dispatch source cannot resume or submit the old request, including a process paused between the final preflight check and network dispatch.
2. **Upstream completion or drain.** Every potentially submitted old upstream request has completed or can no longer execute. Stopping and verifying termination of the isolated old Entryway process, followed by draining or stopping the affected upstream, is one supported procedure. A definitively received original response also establishes completion for that exact request. A status read alone cannot establish completion.

To authorize recovery, submit the exact `operationId`, `externalAttemptId`, `executionAttemptId`, and `target` returned by status, the nonsecret audit references `dispatcherIsolationReference` and `upstreamDrainReference`, and an action of `observe` or `retry-if-safe`. Entryway validates the binding, rejects active executions, and rejects stale, mismatched, or replayed acknowledgements. These audit references are trusted operator attestations, not machine-proven termination, and must cite real recorded isolation and completion evidence.

### Finding the process behind an instance ID

The `workerId` in an operation status response is the per-boot `instanceId` of the process that owned the attempt. A process that was killed, paused or partitioned may still hold work, so before recovery establish that this process has terminated:

- **Find it.** On Docker, `docker logs <container> | grep entryway.started` shows which container booted with that ID; `hostname` in that line is the container's host name. The ID is also in the `entryway.stopped` line and in the `x-entryway-instance` response header.
- **Accepted evidence of termination**, any one of:
  - an `entryway.stopped` line with that ID (a killed process writes none);
  - the container that logged it is exited or removed, or its log shows a later `entryway.started` with another ID;
  - on Railway, the deployment that logged it is removed (see [Deploy on Railway](deployment.md#deploy-on-railway)).
- **Not evidence.** A paused or partitioned process is not terminated: it can resume and submit the old request.
- **Record it.** Put a reference to the recorded evidence (log line and container or deployment identifier) in `dispatcherIsolationReference`, never the evidence's secrets.

### Authorization upgrades and observed acknowledgements

Recovery authorizations follow strict version and state rules:

- **Monotonic upgrades.** An initial authorization has version `1`. If an `observe` inspection cannot finish an unapplied or safely repeatable step, a later `retry-if-safe` authorization can upgrade that same unresolved attempt by sending the same attempt binding, both audit references, and `previousAuthorization: { id, version }` from status. Entryway rejects active owners, wrong prior versions, replays, and downgrades. The original attestation stays unchanged in history, and the upgrade receives a new ID and version `2`. Authorizations survive restart and never by themselves declare an earlier request unapplied.
- **Observed acknowledged steps.** An acknowledged receipt is final except for steps in `observedAcknowledgedSteps` (`incoming-activation` and `incoming-cutover`), whose acknowledgement does not prove remote state. While the operation is pending and unleased, `pendingExternal` reports the acknowledged receipt and `approveRecovery` accepts the same authorizations; observed state then completes or resends the step. HTTP operator routes reach these receipts through `arrival:<did>`.
- **Staged incoming cutover with a changed source head.** After isolating the old dispatcher and draining its upstream request, the operator authorizes `retry-if-safe` for the exact cutover attempt. The owner then reviews the current source head and reapproves with fresh email proof. Entryway checks canonical PLC history, verifies that the old move is excluded and cannot win against the reviewed update, and atomically records supersession while keeping the original receipt and authorization. A new signed move requires fresh source authorization; operator authorization alone does not supersede a receipt.
- **Incoming handoff and a changed source head.** Entryway reads the live PLC head before it claims an arrival, so a handoff overtaken by a source change is refused with `IdentityConflict` and holds nothing. If the head moves after that check, Entryway releases the claim without operator approval when the directory can never accept the handoff: it is absent from the whole audit log, nullified entries included, and the operation that now follows its predecessor was signed by a key of equal or higher priority. **Resume saved steps** or an exact replay of the handoff triggers the release, including for arrivals held before this behaviour. A handoff that is in the log, or that was signed by a higher-priority key than the operation that replaced it, stays pending and is not released; operator recovery (`observe` or `retry-if-safe`) refuses a diverged head, so such an arrival stays held. The owner's one **Resume saved steps** is the only self-service step; if the `/incoming` notice stays or resuming keeps answering `OperationRecoveryRequired`, contact the operator.
- **Pending account guarantees.** Approval keeps the account pending until a fresh fenced execution observes remote state and either acknowledges it or records a new external attempt. Interrupted approval survives restart, and no timeout-based or generic force-clear exists. Pending signup and migration pages preserve saved identity and destination context while explaining the operator dependency, including for any dispatched request, such as an incoming handoff, whose outcome is not recorded; retry alone cannot clear uncertainty, except that an incoming handoff the source overtook is released by one **Resume saved steps**, and unrelated accounts remain available.

### Operation-specific recovery observations

Each operation type verifies specific remote facts before resuming:

- **Registration.** Requires the exact saved genesis PLC CID plus matching target DID and handle. An absent actor with an absent PLC identity is unapplied; partial publication or a different head stays pending.
- **Handle and PLC publication.** Compares the recorded operation CID and previous head. Signing an operation for an owner to publish later cannot serialize that third-party publication; the PLC previous-CID rule applies. For a domain the user owns, the `updateAccountHandle` check sent before publication is not an external attempt: it changes nothing unless the DID document already names the handle, in which case the PDS applies it and Entryway records the same change without signing, and it has no journal. If a delegated key is revoked during that check, or the process stops, the PDS can have the new handle while Entryway keeps the old one; repeating the change with a valid credential repairs it. Entryway checks its rotation key first and reserves the handle with the signed record. If the domain stops resolving between publication and the PDS callback, the change waits for operator recovery with `retry-if-safe`. The record must be back first, because the PDS checks again.
- **Status and deletion.** Follows verified old-request drain and compares the affected target account. Observation alone does not prove drain. An operator's deletion uses the same operation and the same recovery as the user's.
- **Managed migration.** Retains the original DID, the repository key from the PLC predecessor, the target key, and every journaled PLC operation. The source key remains the original even after a partial-create repair changes the PLC head. Only the exact-head and absent-target partial-create repair is permitted; a foreign head is divergence. Snapshot recovery verifies the source CAR signature against that retained key, full record-CID inventories, and every blob's bytes (not counts alone). Missing source-key evidence requires operator inspection. Empty `applyWrites` calls use `swapCommit` against the observed root; a safe repeated empty write can create a new signed commit revision without mutating records or blobs and is not exactly-once execution.
- **External migration.** Keeps an unresolved concrete transport attempt at its saved resumable phase. An exact successful import is acknowledged after full snapshot verification. A partial or divergent import without a proven safe continuation stays pending for operator investigation and is never overwritten. The synthetic source fixture does not establish independent migration with unmodified external tools.

### Proof consumption and PLC signing atomicity

Local proof consumption commits in the same transaction as its authority change, while expected invalid attempts keep their committed failure counters.

- **Public PLC signing.** The unsigned candidate stays inside the concrete signer until a fenced physical transaction rechecks account authority, consumes the confirmation proof, and inserts signing history. Ordinary wrong guesses return a rejection inside that transaction and throw after commit so counters persist. History, database, or fence failures roll back proof consumption and release no signature. SMTP and upstream HTTP stay outside these transactions. Signing history records release authorization, not HTTP delivery or PLC publication. Response loss after public authorization leaves a spent proof and requires fresh confirmation; there is no bearer-proof replay retrieval, and Entryway cannot serialize independent publication after release.
- **Internal signed operations.** Internal handle changes and managed moves or repairs pass the full signed operation to a persistence callback under existing admission. The owning feature commits the exact signed bytes and CID, pending obligation, and unsigned custody history in one fenced transaction before the signer returns for dispatch. A failure between history and journal rolls back both; a failure after commit resumes the retained signed operation without re-signing or requiring new email proof. Supplied managed operations retain their exact signature and signed CID, and synthetic external moves use the same atomic seam with fixture provenance. Public signing never uses this internal persistence path.
- **Primary email-change proofs.** Browser forms carry the challenge ID separately from the emailed eight-digit code and combine them server-side on submission. The ID is only a selector: consumption verifies the code and binds the proof to its DID, purpose, email, version, expiry, and single-use state. XRPC callers submit the full compound token.

## Supported email operations

Entryway sends email for browser sign-in and resend, signup, account verification and email changes, password reset and recovery, account deletion, PLC confirmation, migration proofs, and authorized administrative messages.

Requests that cannot identify an eligible account return neutral responses and send no email. Password reset and recovery queue eligible messages for the worker so responses do not expose SMTP outages. Browser forms can keep an issued selector and accept the emailed code, while protocol clients use the compound proof token included in the email. SMS signup verification remains a separate channel.

### Operator mail format

`com.atproto.admin.sendEmail` takes `content` of up to 16,000 characters. Content containing an HTML tag, comment or doctype is sent as the HTML part, with a plain-text copy made from the markup alone: nothing is fetched, scripts, styles and comments are dropped, entities are decoded and a link's address follows its text. Other content is sent as plain text exactly as written, with no HTML part, so line breaks, `<` and `&` arrive unchanged. Plain text that itself contains a tag such as `<b>` is therefore treated as HTML, and markup with no readable text is refused with 400 `InvalidRequest`. The content never reaches a header; the subject keeps its existing single-line limit. The HTML part is stored in the mail outbox beside the text, and a node of the previous release delivers a queued message as its text copy.

## Durable mail attempts

Queueing a proof message atomically expires and supersedes older proof messages for the same recipient and purpose. Administrative messages are independent and do not supersede proofs or each other.

A mail worker transitions a queued row to `sending` with a unique attempt ID, claim version, and 30-second database-clock lease. Another worker cannot claim an active attempt, and a replaced or superseded attempt cannot mark delivery or change retry state. Completion clears private message content from the row, and SMTP transport runs outside SQL.

Delivery attempts follow fixed retry and outcome rules:

- **Retry budget and lifetime.** Mail keeps a three-attempt budget, 250 ms and 750 ms retry delays, a ten-minute code lifetime, and post-completion retention windows.
- **Expired leases.** An expired `sending` lease can be retried within the attempt budget and lifetime while retaining `delivery_uncertain`. A final attempt whose lease expires becomes failed with an unknown delivery outcome and clears the stored code.
- **SMTP responses.** Positive SMTP acknowledgement marks delivery; 4xx replies record a retryable rejection; 5xx replies record permanent failure (`TransportRejected`). Lost replies and connection errors record an unknown outcome (`DeliveryUnknown`). Retrying after uncertainty can deliver duplicate mail; SMTP delivery is not exactly-once.

Call the authenticated operator endpoints `GET /_operations/pending`, `POST /_operations/status`, and `POST /_operations/account-diagnostics` to inspect aggregate delivery status, failed or uncertain mail rows, pending authority operations, uncertain external writes (`pending-plc-publication`, `uncertain-pds-write`, or `uncertain-external-write`), and per-account independent recovery authority (`independent-user-key-present`, `missing-independent-recovery-authority`, or `custody-unobserved`) without exposing recipients, OTPs, private keys, or message content. Operators with direct database access can also run the following read-only SQL summary.

Queued or sending rows remain eligible for worker retry, terminal rows are pruned after the retention window, and SMTP acceptance does not confirm inbox receipt.

```sql
SELECT state, last_error_code, delivery_uncertain, COUNT(*) AS messages
FROM mail_outbox
GROUP BY state, last_error_code, delivery_uncertain;
```

## Abuse controls and rate/attempt limits

Sensitive authentication, recovery, registration, identity, migration, and administrator actions enforce atomic database-backed rate and attempt limits across SQLite single-node, PostgreSQL single-node, and PostgreSQL multi-node deployments. Per-IP database keys normalize IPv4-mapped IPv6 addresses and group IPv6 addresses by `/56`. Database-backed `429 RateLimitExceeded` responses carry `Retry-After`, while per-process `express-rate-limit` edge endpoints emit draft-8 `RateLimit` headers (plus `Retry-After` on admin HTML rate limits).

The following table lists the rate and attempt limits by surface:

| Surface or action | Scope and window | Limit | Storage and multi-node behavior |
| --- | --- | --- | --- |
| Browser OTP request and resend (`/auth/email`, `/auth/resend`) | Per-IP (`otp-request-ip`), per-flow, per-email, per-auto-DID | 150 / 10m per IP; 5 / flow with 5s cooldown; 5 / 10m per email; 2 / 10m per auto-DID | Shared DB (fleet-wide) |
| Browser OTP verify (`/auth/verify`) | Per-IP (`otp-verify-ip`), per-code, per-email hourly failures | 240 / 10m per IP; 5 guesses / code; 15 failed attempts / hour across resends | Shared DB (fleet-wide) |
| Legacy password login (`com.atproto.server.createSession`, `/recover/email/start`) | Per-IP (`login-ip`), per-account (`legacy:auth-limits`) | 60 / 10m per IP; 10 / 5m per DID or unknown identifier | Shared DB (fleet-wide) |
| Account signup and phone verification (`signup.requestCode`, `createAccount`, `/auth/account`, `requestPhoneVerification`) | Per-IP (`signup-ip`, `create-ip`, `browser-create-ip`, `phone-ip`), per-subject | 30 / 10m per IP (`150 / 10m` for verified browser `/auth/account`); 5 sends / 10m per subject; 5 guesses / code; 15 failed verifications / hour | Shared DB (fleet-wide) |
| Reserve signing key (`com.atproto.server.reserveSigningKey`) | Per-IP (`reserve-ip`) | 30 / 10m per IP | Shared DB (fleet-wide) |
| Account security proofs (email change, backup email, password reset, recovery, deletion, migration, reconfirm) | Per-IP (`reset-ip`, `recover-ip`, `delete-ip` on `deleteAccount`, `recover-verify-ip`), per-email | 30 / 10m request IP and `delete-ip`; 60 / 10m `recover-verify-ip`; 5 sends / 10m per email; 5 guesses / challenge; 15 failed verifications / hour (valid proofs never spend failed slots) | Shared DB (fleet-wide) |
| PLC confirmation (`requestPlcOperationSignature`, `signPlcOperation`) | Per-account (`plc-operation`), hourly failures | 5 sends / 10m; 5 guesses / code (`ExpiredToken` distinct from `InvalidToken`); 15 failed attempts / hour | Shared DB (fleet-wide) |
| Handle change (`com.atproto.identity.updateHandle`, `/account/handle`) | Per-DID (`hosted-handle`, `own-domain`) | 10 / 5m per DID (hosted and own-domain) | Shared DB (fleet-wide) |
| Incoming migration forms and tool create (`/incoming/*`, `createAccount` with arrival code) | Per-IP (`signup-ip`, `create-ip`), per-user action | 30 / 10m per IP; 5 / 10m per user action | Shared DB (fleet-wide) |
| Basic administrator auth (`/_operations/*`, `/admin/pds-registry/*`, `/xrpc/com.atproto.admin.*`, `/xrpc/org.hypercerts.entryway.admin.*` Basic) | Per-IP failed Basic credentials only (`admin-auth-ip`) | 30 failed attempts / 15m (missing credentials and valid calls uncounted) | Shared DB with outage fallback (fleet-wide) |
| Operator readiness status (`GET /_ready`) | Per-IP failed Basic credentials per role (`ready-auth-ip`) | 60 failed attempts / 15m (missing credentials and valid calls uncounted) | Shared DB with outage fallback (fleet-wide) |
| High-frequency edge endpoints (`/oauth/par`, `/auth/check-handle`, `/auth/generate-handle`, `/admin/*` UI, `/xrpc/org.hypercerts.entryway.admin.*`, `/webhooks/resend`) | Per-IP or per-client (`express-rate-limit`) | `/oauth/par`: 3000/5m IP and 50/5m public client; handle lookup: 120/60s; `/admin/login`: 60/15m; `/admin/*` UI: 300/60s; admin XRPC: 300/60s; `/webhooks/resend`: 300/60s | Per-process in-memory to avoid contending on the global authority lock; scales by replica count and resets on restart (no unmeasured fleet throughput claim) |

Unauthenticated `com.atproto.server.deleteAccount` verifies the deletion proof token before checking account existence, takedown state, or password, preventing account enumeration and victim password-lockout abuse. Error boundaries across HTTP/XRPC, browser flows, the account console, admin pages and XRPC, OAuth, and bootstrap mask unexpected 5xx messages and emit allow-listed `request.failed` events without credentials, OTPs, private keys, or repository bodies.

## Authentication ordering

Account challenge replacement and proof-mail queueing commit in the same transaction. Better Auth's supported send-verification API and its OTP queue callback also share one transaction; the callback captures queue errors for the wrapper to rethrow because the pinned provider catches mail callback errors internally. Mail dispatch starts only after commit, leaving the provider and its persistence implementation unchanged.

Email login reserves the persisted flow's count, cooldown, and email intent together with the normalized-email budget, provider verification, and queued mail:

- **Rate limits.** Standard flows enforce five requests per flow, five requests per email per ten-minute bucket, and a five-second flow cooldown. Automatic codes for a handle or DID `login_hint` use a separate two-per-account budget.
- **Flow consistency.** Delayed delivery cannot enqueue again or overwrite a newer flow intent, and resends resolve their destination from the current record.
- **Verification atomicity.** The supported verification API runs in the same authority transaction boundary as issuance, including wrong-guess recreation. Expected invalid-code responses commit the provider's attempt count and preserve the five-guess limit.
- **Proof application.** A valid proof applies only if the persisted email, request count, and send time still match the flow intent. The final flow save and provider device-account association share a transaction, and proof cookies commit afterward. A newer email request causes an older submission to return the current code form with its email, counters, and application context preserved, offering verification, resend, and email correction. Signup and consent preparation cannot restore an older snapshot.

## Managed migration claims, returns, and retention

Managed account moves between registered hosts coordinate through the shared active DID transfer fence and maintain durable move journals and snapshots.

### Active transfer fence and move identity

A managed move is authorized by the owner's emailed proof, by a drain run of the source host, or by an administrator who [moves one account](pds-registry.md#move-one-account-to-another-host). The journal records which. The authorization is checked inside the admission transaction, and everything after the admission is the same for the three.

Managed migration admission claims the shared active DID transfer fence inside the authorization and journal transaction, causing incoming migration admissions to conflict with it. For the owner's move, the challenge binds a distinct server-side move ID used by snapshots and retained move journals. A pending move retains the claim, and only terminal placement refusal or verified local cutover releases its matching owner. Authenticated retries may select the saved challenge, while an ambiguous tokenless retry is refused.

### Qualifying managed returns to an existing host

A managed return to a host that already holds an inactive copy of the account requires the latest completed departure from that host to record a saved host identity, an inactive repository head, and a signing key matching the live host. Ambiguous or incomplete departure history, older journals without host identity, and other existing accounts are refused.

A qualifying return executes the following sequence:

1. **Freeze and verify.** Freeze the active source account, confirm it remains inactive, and independently verify both its signed snapshot and the retained signed baseline.
2. **Import full inventory.** Import the complete source inventory, including edits and deletions, onto the inactive host as an owned and recoverable step.
3. **Publish PLC update.** After verifying the staged root, retained key, inactive source, and saved intent, publish the exact signed PLC operation and checkpoint its canonical CID before activation and guarded re-signing. A lost PLC response requires uncertain-write recovery and observation of the exact canonical head; a different head requires reconciliation.
4. **Audit and commit placement.** Re-verify the target's signed repository and saved records, then complete an independent validated PLC audit matching the exact saved return operation, key, endpoint, and authority. Commit the custody observation, retained-source history, placement update, and matching claim release together. A conflicting newer observation or unavailable audit leaves the move pending for reconciliation. Directory keys alone do not establish private-key custody.

Blobs use standard owned upload, checkpoint, and account-status checks; return does not independently read back each target blob.

### Failed checks, acknowledged mismatches, and snapshot retention

Operators must observe strict recovery and storage boundaries for managed moves:

- **Never force-activate on check failure.** If verification checks fail, keep the operation pending; do not manually activate both hosts or overwrite either repository.
- **Distinguish uncertain attempts from acknowledged mismatches.** Use uncertain-write recovery only when an external attempt is actually uncertain. An acknowledged request whose observed state does not match (such as an acknowledged deactivation or re-sign that had no effect) is not eligible for uncertain-write recovery and is not automatically redispatched. Investigate remote state and escalate for operator reconciliation, because ordinary retry cannot repair it. Observations narrow race windows without making PLC, PDS, and local placement atomic.
- **Plan storage for retained snapshots.** Repository snapshots, blob snapshots, and move journals remain in the database by operation ID with no automatic expiry or garbage collection. Because they can contain account data and grow with transferred data and repeated moves, protect and capacity-plan database storage and backups accordingly, and never delete snapshots needed for recovery.

### Lifecycle refusals and cancelled drain release rules

Claim release depends on how far the move progressed:

- **Initial admission refusal.** A lifecycle refusal at initial admission releases the claim before any remote work starts.
- **Later preflight or target-read refusal.** A later refusal retains the claim because an earlier source action or recovery obligation may already exist, and target-dispatch placement checks alone do not prove release is safe.
- **Cancelled drain or administrator's cancel.** A cancelled host drain, or an administrator who cancels the move they or another administrator started, releases the claim when the move has not started, provided all four conditions hold:
  - The move journal holds no signed operation.
  - Its only recorded external attempts are settled `probe-target` reads.
  - Its placement reservation is `reserved` or `refused`.
  - The account remains on its source host with the status it had at admission.

Destination reads, directory reads, and the custody observation recorded by the move do not block abandon. Abandoning the move leaves every custody row unchanged.

## PLC key rotation of imported accounts

The worker that adds Entryway's keys to imported accounts (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds)) takes the same per-account admission as handle changes and moves, so one owner acts for a DID across nodes. It records no custody history and no external attempt: its journal is `pds_host_key_rotation_items`, and the directory is the authority on what happened.

### Why a late or repeated send is safe

A directory that enforces `If-Match: "<prev-cid>"` refuses every stale `prev` from Entryway directly with HTTP 412. For directories that ignore the header, the directory accepts an operation whose `prev` is not the head only when its signer outranks the signer of the operation it displaces:

- **Repeating a rotation.** The same signer never outranks itself, so a duplicate is refused.
- **A delayed rotation signed with the PDS key.** Until it lands, Entryway's keys are not listed, so no Entryway operation exists for it to displace.
- **An account that already lists Entryway's hot key.** A delayed rotation signed with the PDS key could displace a later handle change, so the worker signs with the hot key whenever it is listed.

A timed-out send therefore needs no operator recovery: the worker reads the head again and acts on what it finds. It does not use the dispatched-attempt recovery that handle changes use, because a lost reply would then leave the account pending until an operator approves recovery.

## Account takedown synchronization

Telling the PDS about a takedown (see [Account takedown](data-custody.md#account-takedown)) takes the same per-account admission as handle changes and moves, under the operation kind `account-takedown`. It records no external attempt and no journal: the stored takedown state is the intent, and the PDS is the authority on what it holds.

- **Why it is not an external attempt.** The call is an absolute write (`applied` with a reference, or not applied) followed by a read that must match, so a lost reply, a repeat and a restart are all safe. Dispatching it as an attempt would leave an account locked after a lost reply until an operator approves recovery, which is the opposite of what a takedown needs. Key rotation uses the same pattern.
- **Retries.** `takedown_sync_pending` stays set until a read matches. Each attempt adds a row to `authority_operations`, so after a failure of the PDS a node skips that DID for five minutes. An attempt refused because a move or another operation holds the account (`MigrationPending`, `OperationPending`) adds no row and gets no pause; the next pass retries.
- **Limit.** A request that times out at Entryway but still reaches the PDS after a later reversal could take the account down there again; the next takedown or reversal corrects it. The 15-second request limit only ends Entryway's wait; it does not bound when a delayed request lands, so the window has no fixed end. While another operation on the account waits for operator recovery, Entryway enforces the takedown but the PDS is told only after that recovery.

## Verification and limits

Focused database and live recovery checks exercise these coordination guarantees across both supported database dialects.

### Database and worker contract coverage

The database contract suite tests account completion, external-attempt recovery, full repository verification, ownership, mail, authentication, and login budgets on both SQLite and PostgreSQL. Separate PostgreSQL processes report distinct process and backend IDs and contend on a held authority transaction. Cases cover renewal, takeover, stale writes and releases, restart, pre-checkpoint expiry, mail supersession, uncertain delivery, challenge replacement, shared budgets, one OTP creating only one new session, and wrong verification contending with resend without restoring the old code. Flow cases pause valid proofs at verification, account lookup, signup, and consent preparation to verify safe rejection and continuation with current intent. PostgreSQL-only multi-process cases are skipped on SQLite.

Independent account-worker tests hold a real HTTP fixture response or pause before dispatch to verify natural lease expiry, conflict exclusion, unrelated progress, old-process `SIGKILL`, and exact verified recovery. Their two-second fixture lease is separate from the 120-second production default. SQLite and PostgreSQL enforce the same core claim and mail outcomes.

### Live recovery harnesses and remaining limits

Controlled transport responses isolate mail and route ordering in focused tests; they do not establish SMTP conformance or multi-replica acceptance. For browser, Mailpit, migration, and replica checks, see [Testing Entryway](testing.md) and [Deployment lifecycle](deployment-profiles.md). Full production recovery qualification remains separate.

The live `SIGKILL` browser harness runs `before-pds` with the default 120-second lease (150-second recovery bound) and `after-pds` with `OPERATION_LEASE_MS=15000` (45-second bound); only `before-pds` exercises default-lease recovery. It verifies old Entryway exit and removal, affected unchanged-PDS stop and restart, desktop and narrow pending states, a retry that stays pending, and post-recovery assertions for the same DID and operation, sign-in, OAuth, and PDS writes.

The managed-migration gate in `fresh` and `all` tests consumed-success recovery and the rejected-request `observe`-to-`retry-if-safe` authorization upgrade while preserving record, blob, session, and write assertions. Desktop and narrow visual outputs aid inspection without replacing full acceptance. For current credential lifetime handling, see [Credential lifetime handling](implementation-assessment.md#credential-lifetime-handling).
