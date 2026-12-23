# How incoming account migration works

Incoming migration moves an existing AT Protocol account from an external Personal Data Server (PDS) to a PDS behind Entryway. The account keeps its decentralized identifier (DID), while its hosting endpoint, repository signing key, and destination login binding change. The migration client transfers records and blobs and verifies its chosen state; Entryway enforces identity, custody, placement, and activation gates rather than certifying repository completeness.

The destination email must be unique within Entryway and may differ from the source email. Individual incoming migration is distinct from whole-PDS joining (which can preserve existing shared-email associations) and from internal fleet moves. Entryway mounts the incoming migration surfaces on every deployment with no configuration opt-out.

## Why Entryway migration differs from standalone PDS migration

With a standalone destination PDS, a migration tool creates a deactivated account, imports the repository and blobs, and then updates the DID's PLC document to point at the destination. Data arrives before the public identity moves.

Entryway supports two destination modes depending on the target PDS capability:

- **Default two-update path (stock reference PDS).** An unchanged reference PDS configured behind Entryway accepts an Entryway-signed PLC operation during account creation, publishes it, and creates the account active. Entryway cannot sign that operation until the source grants rotation authority, so migration uses two PLC updates: a source-signed authority handoff, followed by an Entryway-signed destination move published during creation. Entryway then deactivates the account for data transfer.
- **Staged deferred-cutover path (capable destinations).** A destination PDS that supports authenticated, deactivated creation for an existing DID creates the account deactivated before any PLC change. The client imports and verifies data while the DID still points at the source, and a single source-signed PLC operation moves the DID afterward.

Both modes account for four design constraints:

- **Identity and custody.** The DID stays unchanged. Source authorization, destination email proof, invitation eligibility, and arrival authorization remain separate proofs. Repository keys, Entryway rotation keys, and recovery keys keep distinct roles.
- **Availability.** On the default path, identity cutover happens before data import, with a brief active window before Entryway pauses the destination. Until activation, the DID resolves to a deactivated destination while the source keeps its copy; exporting from the source before requesting destination creation minimizes downtime.
- **Data integrity.** The client keeps the original source endpoint pinned after cutover, transfers records and blobs, checks its chosen state, and decides when to request activation. Concurrent or later source writes and unavailable blobs may be absent.
- **Recovery.** PLC publication, backend provisioning, and local binding are separate writes. Durable admissions and checkpoints preserve ownership when responses are lost or steps partially succeed.

## Stage the transfer before moving the DID

Staged mode is stored per host on its serving registry revision (`stagedIncomingMigration`, default `false`). A host whose server supports authenticated, deactivated creation for an existing DID can enable it; upstream `@atproto/pds` added this in [atproto #5831](https://github.com/bluesky-social/atproto/pull/5831). The reference PDS image recorded in `tests/atmosphere/pds-release.json` (`@atproto/pds` 0.7.1) includes it, so every sandbox profile runs it (see [Atmosphere in a Box provenance](../tests/atmosphere/PROVENANCE.md)).

To change the mode on an associated host, stage a successor revision with `stagedIncomingMigration: true`, pass the stock check, and promote it with `modeDeclared: true` (for the full procedure, see [Change an associated host](pds-registry.md#change-an-associated-host)). Mode changes are refused while the host has unfinished work, and unclaimed offers prepared under a prior revision fail with `ArrivalDestinationChanged`. Each arrival records its host, revision, and mode at preparation.

Follow these steps for a staged incoming migration:

1. Verify the destination email and prepare the arrival at `/incoming`. The response includes `migrationMode: "staged"`, `expectedPlcHead`, `approvedRotationKeys`, the destination endpoint, and the one-time arrival code. Optional: supply public DIDs in `retireRotationKeys` during preparation to remove source keys at cutover; by default, existing keys stay in order with Entryway's rotation key appended.
2. Call Entryway's `com.atproto.server.createAccount` with the `Entryway-Arrival-Code` header and a source service JWT scoped to `com.atproto.server.createAccount`. Entryway acquires the arrival claim and shared active-transfer claim, creates the destination account already deactivated, and returns tracked migration credentials while the DID and rotation keys remain at the source.
3. Import the repository and missing blobs to the destination PDS using those migration credentials. Compare the imported commit CID with the latest source commit, copy any newer changes, and confirm required blobs are uploaded before signing cutover. Coordinate the final source write before signing so concurrent writes are not missed.
4. Collect the destination identity facts before signing:
   - Call `com.atproto.identity.getRecommendedDidCredentials` at the destination to read the staged repository key (`verificationMethods.atproto`) and, if reported, the destination's KEM key (`verificationMethods.atproto_kem`).
   - Open `/incoming?operationId=<id>` and copy Entryway's ordered `approvedRotationKeys` list (which includes any `recoveryKey` supplied at creation; a key listed in `retireRotationKeys` cannot serve as `recoveryKey`).
5. Have the source sign the PLC move from `expectedPlcHead` and submit it to Entryway's `com.atproto.identity.submitPlcOperation` with the arrival code and a fresh source service JWT scoped to that method. Include:
   - The staged repository key (`verificationMethods.atproto`), destination endpoint, destination handle, and carried-forward unrelated identity fields.
   - The destination's recommended `verificationMethods.atproto_kem` key when reported (replacing any source KEM key); leave `verificationMethods.atproto_kem` absent when the destination reports none.
   - Entryway's exact `approvedRotationKeys` list (replacing the destination recommendation's rotation keys, which omit the full approved list).
6. Activate the destination with the migration credentials, verify the transferred data, and deactivate the source. A move abandoned before PLC publication leaves the public DID unchanged at the source.

Direct PLC submission to the destination PDS works only for clients that independently construct and validate Entryway's full approved identity facts before signing. The destination PDS checks only that its server key is present; submitting its recommendation directly can publish custody that Entryway refuses to activate.

### Reapprove after mid-transfer source changes

If the source handle or other identity metadata changes during a staged transfer, review the new PLC head and submit its CID to `POST /incoming/reapprove` with a fresh destination email code. The staged account and imported data remain intact. Reapproval requires continuity of the source PDS endpoint, repository key, and ordered rotation keys, and the final move still needs a source signature over the reviewed head while keeping the approved Entryway signing key available until activation.

If Entryway already accepted a signed move before dispatching it, Entryway can replace that saved move when the first intervening canonical update used an equal- or higher-priority key. A saved move signed by a higher-priority key stays on hold even after PLC's 72-hour recovery window appears to have passed; Entryway uses signer priority as proof of supersession. If Entryway already recorded a dispatch attempt, an operator must isolate the dispatcher, drain the upstream request, and authorize `retry-if-safe` for that attempt before the owner reapproves the new head (see [Supported operator recovery](shared-operations.md#supported-operator-recovery)). A move already present in observed PLC history still requires reconciliation.

## Migration lifecycle

The following table summarizes observable account state across both migration modes rather than internal database status columns:

| Stage | Default two-update path | Staged deferred-cutover path | Destination access |
| --- | --- | --- | --- |
| 1. Arrival prepared | DID points to source; nothing reserved or claimed | DID points to source; nothing reserved or claimed | Arrival code only; no account binding |
| 2. Claim and cutover or staging | Source-signed handoff claims DID, handle, and email and adds Entryway rotation key on PLC | `createAccount` claims DID, handle, and email and creates deactivated destination; DID stays at source | Default: ready for creation; staged: bound and migration-pending |
| 3. Destination provisioned | Entryway reserves destination keys, signs move, and PDS publishes cutover active | Already created deactivated in stage 2 | Default: briefly active before pause |
| 4. Destination paused and bound | Entryway deactivates destination and binds verified user and DID locally | Destination already paused and bound | Tracked migration credentials issued; ordinary access blocked |
| 5. Data transferred | Client copies repository and blobs from pinned source to destination | Client copies repository and blobs, then submits source-signed PLC cutover to Entryway | Remains migration-pending until activation checks pass |
| 6. Destination activated | Entryway verifies identity, binding, and backend state, then activates destination | Same readiness and activation gate after canonical PLC cutover | Ordinary destination access enabled; client deactivates source |

### Sequence diagram

The following diagram traces the default two-update path from arrival preparation through activation and source deactivation. In staged mode, destination creation happens deactivated right after preparation and acquires the claim without reserving any key. Data transfer precedes PLC publication, and the source signs the single final PLC cutover before activation.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'background': '#FFFFFF', 'primaryColor': '#DBEAFE', 'primaryTextColor': '#172033', 'primaryBorderColor': '#475569', 'lineColor': '#334155', 'textColor': '#172033', 'actorBkg': '#F1F5F9', 'actorBorder': '#475569', 'actorTextColor': '#172033', 'actorLineColor': '#475569', 'signalColor': '#334155', 'signalTextColor': '#172033', 'labelBoxBkgColor': '#EDE9FE', 'labelBoxBorderColor': '#475569', 'labelTextColor': '#172033', 'loopTextColor': '#172033', 'noteBkgColor': '#FFEDD5', 'noteBorderColor': '#9A3412', 'noteTextColor': '#172033'}}}%%
sequenceDiagram
    box rgb(219, 234, 254) Clients
        participant Browser
        participant Tool as Migration tool
    end
    box rgb(237, 233, 254) Admission and policy
        participant Entryway
    end
    box rgb(220, 252, 231) Data and hosting
        participant Source as Source PDS
        participant Destination as Destination PDS
    end
    box rgb(255, 237, 213) Identity authority
        participant PLC as PLC directory
    end

    Browser->>Entryway: 1. Verify email with OTP and prepare arrival
    Entryway->>Entryway: Persist unclaimed preparation; reserve nothing
    Entryway-->>Browser: Arrival code and public preparation facts
    Browser->>Tool: User hands arrival code to tool

    Tool->>Source: 2. Authorize authority-only handoff
    Source-->>Tool: Signed handoff and submit-scoped service JWT
    Tool->>Entryway: Submit handoff with JWT and arrival code
    Entryway->>Entryway: Verify JWT and handoff, then claim DID
    Entryway->>PLC: Publish source-signed handoff
    PLC-->>Entryway: Observe canonical handoff
    Entryway-->>Tool: Handoff confirmed
    Note over Source,PLC: Source endpoint and repository key stay unchanged

    Tool->>Source: Request createAccount-scoped service JWT
    Source-->>Tool: Creation authorization
    Tool->>Entryway: 3. Create account with arrival code and admission fields
    Entryway->>Destination: POST reserveSigningKey with claimed DID
    Destination-->>Entryway: Public signingKey (private key stays on PDS)
    Entryway->>Destination: POST reserveKemKey with claimed DID
    Destination-->>Entryway: Public kemKey or definite unsupported answer
    Entryway->>Entryway: Persist validated keys for arrival, DID, and PDS
    Entryway->>Destination: Create account with Entryway-signed destination move
    Destination->>PLC: Publish destination move
    Note over Destination,PLC: Identity cutover precedes data import
    Destination-->>Entryway: Account created active
    Note over Entryway,Destination: Brief active window until deactivation

    Entryway->>Destination: 4. Deactivate destination and observe result
    Destination-->>Entryway: Deactivated
    Entryway->>Entryway: Atomically bind user and migration-pending account
    Entryway-->>Tool: Tracked access and refresh credentials

    Tool->>Source: 5. Export repository and blobs from pinned source
    Source-->>Tool: Repository and blobs
    Tool->>Destination: Import directly using migration credentials
    Destination-->>Tool: Transfer status
    Note over Tool,Destination: Client verifies chosen state; later source writes may be absent

    Tool->>Entryway: 6. Request guarded activation
    Entryway->>Entryway: Verify canonical identity, binding, and backend state
    Entryway->>Destination: Activate only after all readiness checks pass
    Destination-->>Entryway: Observe active state
    Entryway->>Entryway: Atomically complete activation checkpoint
    Entryway-->>Tool: Destination active
    Tool->>Source: Deactivate source (do not delete)
```

### Participants

The following table lists each participant's role in incoming migration:

| Component | Responsibility |
| --- | --- |
| Browser | Verify destination email by OTP and pass the arrival code to the migration tool |
| Migration tool | Obtain source authorization, transfer and check chosen data, and request activation |
| Entryway | Admit arrivals, bind accounts, validate and publish PLC operations, provision destinations, and guard activation |
| Source PDS | Authenticate the source account, authorize PLC signing, and serve source exports |
| Destination PDS | Store the repository and blobs, keep its private repository signing key, and apply lifecycle actions |

Compatibility depends on following this public sequence rather than a specific tool name. Repository acceptance tests run Entryway's public-endpoint client against an independent stock source PDS (the separately pinned `0.5.34` standalone qualification image, distinct from the recorded destination image, `@atproto/pds` 0.7.1). No unmodified third-party migration tool has been qualified against this flow yet.

## Admission proofs and credentials

Incoming migration separates destination login proof from source DID control. The following table maps each proof or credential to what it establishes:

| Proof or credential | Establishes | Does not establish |
| --- | --- | --- |
| Browser OTP and session | Destination login identity | Source DID or PLC authority |
| Operator invite code | Eligibility when invitations are required | Email ownership or DID ownership |
| Arrival code | Access to one prepared destination arrival | Source DID authority by itself |
| Source service JWT | Source DID authorization for one Entryway XRPC method | Destination email ownership |
| Source PLC confirmation and signature | Authorization for the exact PLC operation | Permission for other endpoints |
| Destination migration credentials | Access to the admitted migration | Completeness or ordinary active-account access |

### Invitation policy

The `inviteCode` field stays optional in the public `createAccount` schema. When Entryway requires invitations, omitting `inviteCode` returns `InvalidInviteCode`. When invitations are optional, omitting it succeeds. A supplied code is validated in either mode, and an exact replay of an accepted creation does not consume a second invitation.

### Arrival authorization

Preparing an arrival requires a fresh destination OTP and CSRF protection. Entryway returns an unpredictable 32-character arrival code once, stores only its hash, marks secret responses `Cache-Control: no-store`, and excludes the code from logs, URLs, metrics, and error messages. The user passes the code to the migration tool explicitly without exporting browser cookies.

The `Entryway-Arrival-Code` request header carries arrival authorization on `submitPlcOperation` and `createAccount` without modifying standard XRPC request bodies or conflating arrival authorization with `inviteCode`. Arrival codes last 24 hours; an unclaimed preparation expires with its code, whereas a claimed arrival does not expire.

Preparation is non-exclusive and holds no DID, handle, email, or key claim. Exclusive claims on the DID, handle, email, and shared active-transfer fence are acquired at handoff admission on the default two-update path, or at `createAccount` admission on the staged path.

### Source service JWT requirements

Fresh tool requests to `submitPlcOperation` and `createAccount` must carry a source service JWT that meets all of the following checks:

- Verifies against the source DID document's unique `#atproto` verification method with matching document ID and controller.
- Sets `iss` to the DID or its `#atproto` fragment (not an arbitrary fragment).
- Sets `aud` to Entryway's service DID and `lxm` to the exact invoked XRPC method.
- Includes a nonempty `jti`, integer `iat` and `exp`, positive lifetime of at most 300 seconds, unexpired status, and at most 60 seconds of future clock skew.

## Protocol flow

This section details the wire rules, persistence invariants, and safety checks for each step of incoming migration.

### Arrival preparation

The user signs in with a verified destination email, enters the incoming DID and requested handle, and confirms preparation. Entryway verifies that:

- The DID is not hosted, bound, or claimed by another arrival.
- The requested handle is free and unreserved. It is either one label of 3 to 18 characters under a hosted domain, or a domain that resolves to the DID by DNS TXT record or HTTPS file (`HandleNotAvailable`, `InvalidHandle` or `InvalidRequest`). A handle the DID still holds from an earlier stay is not looked up again. Repeating preparation for the user's own claimed arrival returns `OperationPending` before the handle is checked. When the account returns to its former host with a different handle, activation makes that PDS look the domain up itself: keep the record published until activation. If the PDS cannot see it, activation stops with 502 "The destination account cannot be observed" and can be repeated once the record is visible.
- The destination email is available (`EmailNotAvailable`).
- The source PLC audit log validates cryptographically against the current head, preserving the original signed modern or legacy `create` encoding and CID.
- The ordered rotation key list preserves all existing source keys in order and appends Entryway's hot rotation key only if absent (lists exceeding the PLC maximum of five keys fail instead of truncating).

Entryway records an unclaimed preparation holding the verified user ID, selected PDS host/revision/mode, source PLC head and key facts, approved custody configuration, operation ID, and hashed 24-hour arrival code. Preparation makes no call to the destination PDS and reserves no signing key.

Each verified user holds at most one live unclaimed preparation; repeating `POST /incoming/prepare` replaces the user's previous unclaimed preparation and invalidates its code. Superseded, cancelled, and expired preparations are deleted immediately (expired ones on next lookup). If the same verified user repeats `/incoming/prepare` for a DID held by their own claimed arrival, the `OperationPending` refusal includes that arrival's `operationId` and `version` (after fresh OTP, origin, CSRF, and rate-limit checks pass) so the owner can recover, resume, or activate; another user receives `OperationPending` with no ID.

### Source-authorized authority handoff

On the default two-update path, the tool obtains a source PLC signature via `requestPlcOperationSignature` and `signPlcOperation` that keeps the source endpoint, repository key, and aliases while adding Entryway's rotation key. The tool then sends a `submitPlcOperation`-scoped source service JWT and `Entryway-Arrival-Code` header to Entryway:

```http
POST /xrpc/com.atproto.identity.submitPlcOperation
Authorization: Bearer <source service JWT>
Entryway-Arrival-Code: <arrival code>
Content-Type: application/json
```

The request body must be exactly `{"operation": <signed PLC operation object>}` (an object, not an encoded string). Entryway validates the arrival code, source service JWT, operation signature, saved predecessor, source facts, and ordered custody before taking any ownership lease or DID claim. It then reads the DID's live PLC head, also before any claim and outside any transaction. A head that is no longer the saved predecessor, and is not this handoff, means the source changed the identity after preparation: the handoff is refused and nothing is claimed. A replay of an already admitted handoff skips this check.

In one database transaction, Entryway claims `arrival:<did>`, acquires the shared active-transfer claim, records the replay binding, signed operation, CID, and `arrival-claimed` checkpoint, and then dispatches the signed operation to the PLC directory. If the database transaction fails, everything rolls back and the DID stays unclaimed. Once committed, failures during dispatch keep the arrival pending for retry or reconciliation.

Handoff admission refuses:

- Another claimed arrival or held lease for the DID (`OperationPending`, 409).
- An existing shared active-transfer claim for the DID (`OperationConflict`, 409).
- A handle or email taken since preparation (`HandleNotAvailable` or `EmailNotAvailable`, 409).
- A DID that became hosted or bound (`IdentityConflict`, 409).
- A source PLC head that changed since preparation (`IdentityConflict`, 409). Nothing is claimed, so the user prepares the arrival again.

If the directory cannot be read during the check, nothing is claimed; repeat the same request.
- A superseded, cancelled, unknown, or expired arrival code (`ArrivalExpired`, 409).

If the source changes the DID between this check and the submission, Entryway releases the claim and answers `IdentityConflict` once the directory proves it can never accept the handoff. The same release applies to an arrival already held this way, when its owner chooses **Resume saved steps** or the tool repeats the exact handoff. See [Uncertain writes and operator recovery](#uncertain-writes-and-operator-recovery).

Destination creation becomes eligible only after Entryway observes the exact signed handoff as canonical in the PLC directory. An exact already-applied handoff reconciles on retry; a changed body or PLC head never silently replaces the accepted operation.

### Destination creation and identity cutover

The tool requests a fresh source service JWT scoped to `com.atproto.server.createAccount` and calls Entryway's `POST /xrpc/com.atproto.server.createAccount` with `Entryway-Arrival-Code`. A `submitPlcOperation`-scoped JWT is refused.

Creation accepts `handle` plus optional `did`, `email`, `inviteCode`, `password`, and `recoveryKey`:

- Omitted `did` and `email` default to the saved arrival; supplied values must match (handles compare case-insensitively; emails normalize whitespace and case).
- Unknown fields and unused stock optional fields (`verificationCode`, `verificationPhone`, `plcOp`) are rejected with `InvalidRequest` (400), not stripped.
- `password` must be 12 to 256 characters (`InvalidPassword`, 400). It is set on the account during creation after binding and signs in only after activation. The raw password is never stored in journals or logs; Entryway stores only an HMAC-SHA256 commitment under a server secret and operation ID inside the v1 server request digest so replays must supply the exact same password (`OperationConflict` otherwise).
- `recoveryKey` must be a public secp256k1 or P-256 `did:key` (`InvalidRequest`, 400, never echoed). It is prepended as the highest-priority rotation key ahead of the approved list (no duplicates, maximum five keys total).

Provisioning then depends on the destination mode. In both modes, invitation consumption commits atomically with creation admission, and retries reuse any already-journaled signed operation rather than signing a new one. Interrupted steps recover as described in [Uncertain writes and operator recovery](#uncertain-writes-and-operator-recovery).

#### Staged mode

Staged creation is the same flow as migrating to a PDS without an entryway: the destination creates the account deactivated with fresh repository and KEM keys, and the source signs the move after data transfer. Entryway reserves no key, because no PLC operation names one before the account exists.

1. If the arrival is unclaimed, `createAccount` verifies that the source PLC head still matches `expectedPlcHead` (`IdentityConflict`, 409 otherwise). It acquires `arrival:<did>` and the shared active-transfer claim in one transaction with the creation admission and `arrival-claimed` checkpoint.
2. Entryway persists the allocation tuple `{operationId, did, pdsId, endpoint}` and sends `createAccount` with the DID and handle, no `plcOp`, under its own service JWT (step `incoming-creation`). This is the arrival's first request to the host, so it passes the host placement eligibility check.
3. Entryway accepts the creation only when the source PLC head is unchanged and the account exists for the same DID and handle, deactivated, with this arrival's creation receipt. Any other account already on the host returns `OperationRecoveryRequired` (409). The exception is a same-host [public return](data-custody.md#what-is-implemented), which adopts the retained deactivated actor and its keys instead of creating one.
4. Entryway reads the installed `#atproto` key from `com.atproto.identity.getRecommendedDidCredentials` and saves it before binding. The database refuses that first write until the creation receipt has settled. Entryway reads `#atproto_kem` from the same credentials when it validates the later staged PLC move.

#### Default two-update mode

A stock destination without entryway migration support publishes a PLC move at creation, and Entryway signs that move. Entryway therefore reserves the destination's keys first so the move can name them:

1. Creation on an unclaimed arrival is refused with `OperationRecoveryRequired` (409) before any write.
2. Under the arrival claim, after confirming the canonical handoff, Entryway persists the allocation tuple and dispatches unauthenticated `POST /xrpc/com.atproto.server.reserveSigningKey` with `{"did":"<incoming DID>"}` (`replay-safe`).
3. Entryway then dispatches `POST /xrpc/com.atproto.server.reserveKemKey` (step `incoming-kem-reservation`, `replay-safe`). Only XRPC `MethodNotImplemented`, HTTP 501, HTTP 404, or a 0.5.x PDS catch-all HTTP 400 `InvalidRequest` with exact message `No service configured for com.atproto.server.reserveKemKey` records `kemKey` as absent. Every other failure, including a 401 from a 0.5.x host with an app view or a malformed 200, fails closed with `AccountUnavailable` (502).
4. Entryway persists both keys atomically, journals the Entryway-signed destination move (`verificationMethods.atproto`, optional `atproto_kem`, target endpoint, and ordered rotation keys), and invokes destination creation. The destination PDS consumes its private reservation, publishes the PLC move, and creates the account active.

### Deactivation, binding, and migration credentials

On the default path, Entryway observes the destination via administrator `com.atproto.admin.getAccountInfo` (only authenticated `NotFound` means absent) and pauses it via `com.atproto.admin.updateSubjectStatus` (`repoRef` with `deactivated: {applied: true}`). Once provisioning and deactivation are observed, Entryway atomically commits the local `provisioning` account, saved-user binding, email authority, placement, invitation completion, and migration-pending checkpoint.

Entryway then returns tracked legacy credentials (`did`, `handle`, `email`, `emailConfirmed`, `didDoc` (omitted while the directory cannot be read), `accessJwt`, `refreshJwt`, `active: false`, `status: "deactivated"`). The access token is an `at+jwt` with audience equal to the destination PDS DID and scope `com.atproto.access`; the refresh token is a `refresh+jwt` with audience equal to Entryway's service DID and scope `com.atproto.refresh`.

Credential lifecycle rules:

- First-family issuance runs once per bound arrival; repeating `createAccount` after issuance returns `OperationConflict` (409).
- Issuance and recovery require observed provisioning, observed deactivation, the saved-user binding, a matching `provisioning` account on the registry host, and no unresolved external attempts.
- Refresh requires the same bound unfinished state under the ownership fence, remains allowed while an external attempt is unresolved, and invalidates the family on refresh replay.
- Ordinary XRPC sign-in, access verification, and refresh refuse `provisioning` accounts with `AccountUnavailable` without revoking the tracked family. On the default path, that family becomes an ordinary session after activation; on the staged path, activation revokes the tracked migration families so clients must sign in for a new session.

### Repository and blob transfer

Both data endpoints stay pinned throughout transfer so source exports continue reaching the original PDS after PLC cutover. The following table shows where each request goes:

| Request | Target service |
| --- | --- |
| Source CAR exports and blob downloads | Explicit original source PDS |
| Repository imports, blob uploads, and transfer status | Explicit selected destination PDS |
| Admission, credential refresh or recovery, and guarded activation | Entryway |

Stock reference PDS `importRepo` and `uploadBlob` check takedown status rather than deactivation, allowing imports with a valid `com.atproto.access` bearer while the destination stays paused. Entryway does not enforce a custom migration-only token scope or a write barrier between client verification and activation. Stock PDS repository exports read a root and page blocks (so exports are not snapshot-isolated under concurrent source writes), and missing-blob pagination walks a mutable set. Valid empty and blob-free repositories are supported.

### Readiness checks and activation

Every activation entrypoint — the browser (`POST /incoming/activate`), Entryway XRPC (`POST /xrpc/com.atproto.server.activateAccount`), and the stock destination PDS's forwarded `activateAccount` — invokes the same guarded activation operation. Intent comes from the saved verified user (with fresh OTP) or from a live tracked access credential for the arrival; Entryway ignores any client-supplied completeness flags, counts, or digests.

Before journaling activation, Entryway verifies under live ownership that:

- The canonical PLC head matches the exact saved destination move, endpoint, saved repository key, handle, and ordered rotation keys (`recoveryKey` first when supplied, then the approved list, with no foreign keys; `IdentityConflict` on mismatch, `AccountUnavailable` if the directory is unreadable).
- The registry host placement, local `provisioning` account, and saved-user binding match (`OperationConflict` or `AccountMismatch`).
- No unrelated external attempt is unresolved.
- The destination PDS is observed paused for the same DID and handle (`AccountUnavailable` if unobservable; an active backend without this arrival's journaled activation returns `OperationRecoveryRequired`).

Entryway journals the `incoming-activation` attempt, calls administrator `updateSubjectStatus` with `deactivated: {applied: false}`, observes the destination active, rechecks identity, and in one database transaction settles the attempt, marks the local account `active`, completes the arrival checkpoint, and releases the ownership and shared active-transfer claims.

On staged completion, Entryway revokes the migration credential families and records a digest of the completing access token so only that exact unexpired token can retrieve confirmation on retry. After confirmed activation, the client deactivates the source PDS; source deletion is never scheduled automatically.

## Mounted surfaces and pending guard

Incoming migration exposes browser pages under the issuer host and tool-facing XRPC handlers registered ahead of ordinary protocol routes.

### Browser routes

Every browser `POST` route accepts a strict body (unknown fields fail with `InvalidRequest` 400), checks request origin and the `csrf` field before spending any code or budget, and responds with `Cache-Control: no-store`. JSON requests receive JSON; HTML form posts render pages. The following table lists all mounted browser routes:

| Route | Request fields (plus `csrf` on `POST`) | Proof, rate limit, and behavior |
| --- | --- | --- |
| `GET /incoming` | Optional `?operationId=` | Verified session; secret-free status of the saved user's arrival |
| `POST /incoming/code` | None | Verified session; sends a fresh OTP on the `incoming-code` budget (5 per 600 seconds) |
| `POST /incoming/prepare` | `did`, `handle`, `otp` (optional `retireRotationKeys` when staged) | Fresh OTP (8 digits, 600s, 5 attempts); shares `signup-ip` (30 per 10 minutes); returns arrival code once |
| `POST /incoming/reapprove` | `operationId`, `expectedVersion`, `expectedPlcHead`, `otp` | Fresh OTP (`incoming-reapprove`, 5 per 600s); updates reviewed source PLC head for an active staged arrival |
| `POST /incoming/renew` | `operationId`, `expectedVersion`, `otp` | Fresh OTP (`incoming-renew`, 5 per 600s); rotates arrival code and returns `{operationId, version, arrivalCode, expiresAt}` |
| `POST /incoming/cancel` | `operationId`, `expectedVersion`, `otp` | Fresh OTP (`incoming-cancel`, 5 per 600s); deletes unclaimed preparation or returns `OperationRecoveryRequired` if claimed |
| `POST /incoming/recover` | `operationId`, `expectedVersion`, `otp` | Fresh OTP (`incoming-recover`, 5 per 600s); revokes prior refresh families and returns replacement tracked credentials |
| `POST /incoming/activate` | `operationId`, `expectedVersion`, `otp` | Fresh OTP (`incoming-activate`, 5 per 600s); runs guarded activation and returns `{state, operationId, version}` |
| `POST /incoming/resume` | `operationId` | Saved verified user; resumes already-admitted steps without submitting new client input |

### Tool XRPC routes

Tool requests carry no browser cookie and no CSRF token. For `submitPlcOperation` and `createAccount`, Entryway selects the arrival using `Entryway-Arrival-Code` and the unverified issuer DID from the presented bearer token (`ArrivalExpired` on any lookup failure, including an unparsable credential), loads the saved user from the arrival row, and verifies the source service JWT before taking any claim or lease.

The following table lists all four tool-facing XRPC routes:

| XRPC endpoint | Selected as incoming when | Required input and rate limit | Success response |
| --- | --- | --- | --- |
| `POST /xrpc/com.atproto.identity.submitPlcOperation` | `Entryway-Arrival-Code` header is present | Source JWT (`submitPlcOperation`), body `{operation}`; not rate limited | `{}` once canonical |
| `POST /xrpc/com.atproto.server.createAccount` | `Entryway-Arrival-Code` header is present | Source JWT (`createAccount`), body `{handle, did?, email?, inviteCode?, password?, recoveryKey?}`; shares `create-ip` (30 per 10 minutes) before admission | Tracked credentials (`active: false`) |
| `POST /xrpc/com.atproto.server.refreshSession` | Verified signature matches a tracked unfinished arrival family | Tracked refresh token (falls through to ordinary route if untracked) | Rotated credentials |
| `POST /xrpc/com.atproto.server.activateAccount` | Verified signature matches a tracked arrival family (or completing staged token) | Tracked access token (including stock PDS forwarded calls; falls through if untracked) | `{}` |

When `Entryway-Arrival-Code` is present on `submitPlcOperation` or `createAccount`, requests never fall through to ordinary or managed-migration routes. For `refreshSession` and `activateAccount`, Entryway verifies the token signature (tolerating expiry) and checks family membership first so untracked tokens reach ordinary routes untouched; revoked or expired tokens belonging to an unfinished arrival keep returning `ExpiredToken`.

### Error codes

The following table summarizes the stable error codes and HTTP statuses returned by incoming migration routes:

| Error code | HTTP status | Condition |
| --- | --- | --- |
| `InvalidRequest` | 400 | Invalid body schema, unknown field, invalid `recoveryKey`, requested domain that does not resolve to the migrating DID, or failed origin/CSRF check |
| `InvalidPassword` | 400 | Optional `password` outside 12–256 characters |
| `InvalidPlcOperation` | 400 | Malformed or invalid signed PLC operation |
| `ExpiredToken` | 400 | Revoked or expired tracked arrival token while the arrival is unfinished |
| `ArrivalProofRequired` | 403 | Missing or stale destination OTP proof |
| `AccountMismatch` | 403 | Source service JWT fails verification or binding/admission mismatch |
| `AccountNotFound` | 404 | Unknown operation, another user's operation, or already-deleted preparation |
| `ArrivalExpired` | 409 | Superseded, unknown, or expired arrival code, or non-actionable arrival |
| `OperationConflict` | 409 | Stale `expectedVersion`, changed replay body, repeat credential issuance, or active transfer conflict |
| `OperationPending` | 409 | Concurrent claimed work or held lease for the DID |
| `OperationRecoveryRequired` | 409 | Cancel on claimed arrival, renew with uncertain reservation, unresolved external attempt, or transient PLC observation race |
| `OperationNoLongerPending` | 409 | Operation no longer has an active pending claim |
| `HandleNotAvailable` | 409 | Requested handle hosted or reserved |
| `InvalidHandle` | 400 | Requested handle is not one free label of 3 to 18 characters under a hosted domain, and is not a domain with a valid top-level domain |
| `EmailNotAvailable` | 409 | Destination email already taken |
| `IdentityConflict` | 409 | DID already hosted/bound or canonical PLC state disagrees with saved facts |
| `MigrationPending` | 409 | Account mutation blocked while an arrival is unfinished |
| `ArrivalDestinationChanged` | 409 | Unclaimed offer prepared under an earlier host revision or migration mode |
| `PdsLifecycleIneligible` | 409 | Selected registry host is currently ineligible for new arrivals |
| `RateLimitExceeded` | 429 | Per-IP (`signup-ip`, `create-ip`) or per-subject challenge budget exhausted |
| `AccountUnavailable` | 403 or 502 | Ordinary auth or refresh refusal on a `provisioning` account (403); unreadable directory or destination PDS, or closed failure on KEM reservation (502) |
| `RequestFailed` | 503 | Raw upstream directory 503 during pre-move creation |

### Pending-arrival guard

A pending arrival is a `provisioning` account whose DID has a claimed, unfinished arrival (read via `src/accounts/pending-arrival.ts` and `hasPendingExternalMigration`). Unclaimed preparations never make a DID, handle, or email pending.

While an arrival is pending:

- Status, handle, account-deletion, and PLC-change operations return 409 `MigrationPending`.
- Ordinary XRPC authentication, login, and refresh refuse the `provisioning` account with `AccountUnavailable` without revoking tracked migration families.
- `/.well-known/atproto-did` returns 404 until activation.
- Browser email-code sign-in succeeds, at `/login` and during OAuth authorization. It creates a session and shows the pending notice with a link to `/incoming`; it offers no consent and issues no authorization code. That session cannot open account settings.
- Account console, signup, and OAuth consent pages render a pending-migration notice instead of ordinary settings or reactivation controls.

## Recovery, cancellation, and known limits

Stable operation IDs, exact request digests, fenced conditional updates, and database-backed ownership apply on both SQLite and PostgreSQL. Lease expiry alone never clears an uncertain external write or permits blind retries.

### Retries, exact replay, and credential renewal

Presenting the exact same request body with the current (or renewed) arrival code replays an already-admitted `submitPlcOperation` or `createAccount` without re-verifying the source JWT. This allows continuation after PLC cutover when the source key is no longer active. Submitting a different body for an already-admitted method returns `OperationConflict` (409).

Arrival code renewal (`POST /incoming/renew`) remains available while unclaimed and between provisioning and binding, allowing exact `createAccount` replay after code loss or expiry. Renewal returns `OperationRecoveryRequired` if a key reservation is uncertain and `ArrivalExpired` once the arrival is bound.

After binding, the saved verified user recovers lost migration credentials via `POST /incoming/recover` with a fresh OTP (no source JWT required). Recovery revokes every prior refresh family for that arrival atomically in the same transaction that issues the replacement family.

### Uncertain writes and operator recovery

A lost response during key reservation, PLC publication, destination creation, deactivation, or activation leaves an uncertain external attempt:

- Only the active worker holding the current lease and fence may retry a `replay-safe` key reservation after re-reading the attempt and confirming no other dispatch is in flight.
- A destination key that differs from the saved one, whether returned by a retried reservation or read again from a staged destination, records `saved-key-differs` and blocks later steps with `OperationRecoveryRequired`.
- A staged creation whose receipt has settled needs no recovery: a retry reads the installed key again and never sends a second creation.
- A default-path handoff the source has since overtaken is released without operator approval when the directory can never accept it: the handoff is absent from the whole audit log, nullified entries included, and the operation that now follows its predecessor was signed by a key of equal or higher priority (PLC's 72-hour recovery window is ignored, as for staged moves). One transaction closes the open handoff receipt as superseded, cancels the arrival and releases the DID, handle, email, destination reservation and pending operation, and the request answers `IdentityConflict` (409). A handoff that is in the log, or that was signed by a higher-priority key than the operation that replaced it, stays pending and is not released. Operator recovery (`observe` or `retry-if-safe`) refuses a diverged head, so such an arrival stays held; see [Known defects and limitations](#known-defects-and-limitations). The release reads the handoff receipt first and never releases on a settled receipt or one for another directory or intent.
- Every other uncertain external write requires operator inspection via `POST /_operations/status` with resource `arrival:<did>` and explicit approval via `POST /_operations/recovery` (`observe` or `retry-if-safe`) after isolating the old dispatcher and draining upstream work (see [Supported operator recovery](shared-operations.md#supported-operator-recovery)).
- Only acknowledged-but-unobserved `incoming-activation` and `incoming-cutover` receipts accept recovery approval (`observe` or `retry-if-safe`; for `incoming-activation`, `observe` completes if observed active and `retry-if-safe` resends only if observed paused; for `incoming-cutover`, see [Supported operator recovery](shared-operations.md#supported-operator-recovery)). Every other acknowledged receipt is final.

Key reservations apply only to the default mode. The stock reference PDS can return the same saved public key for sequential `reserveSigningKey` calls for the same DID, but that behavior is neither a concurrent-reservation guarantee nor indefinite storage, and the PDS exposes no cancel or expiry endpoint. Best-effort remote cleanup runs on creation; deleting local arrival rows never removes remote private keys.

Failure points handled by durable checkpoints include:

- Source PLC confirmation expiring before signing finishes.
- Lost PLC submission response or concurrent canonical head change.
- Published cutover where backend account creation or deactivation did not finish.
- Committed binding where the client lost the creation credential response.
- Partial imports, source edits after export, or unavailable blobs.
- Applied activation whose acknowledgement was lost.

Recovery logs and status responses retain only public custody evidence and safe operation IDs, never OTPs, arrival codes, passwords, bearer tokens, or private keys.

### Cancellation

Cancellation (`POST /incoming/cancel`) is safe only while an arrival is unclaimed, because no PDS reservation or PLC submission exists yet. Cancelling deletes the preparation row, so a repeated cancel returns `AccountNotFound` (404).

Once an arrival is claimed — at handoff admission on the default path, or at `createAccount` admission on the staged path — cancellation always returns `OperationRecoveryRequired` (409) without reading remote services. A handoff refused for a changed source head never claims the arrival, so it can be cancelled or prepared again. Claimed arrivals never auto-expire or auto-delete; they finish by completion or operator recovery, except a superseded handoff, which is released as described under [Uncertain writes and operator recovery](#uncertain-writes-and-operator-recovery), and the held arrivals described under [Known defects and limitations](#known-defects-and-limitations). Deleting local state never reverses published PLC operations.

### Known defects and limitations

The following defects and limits apply to the current implementation:

- **A handoff the source overtook can stay held.** If the head moved after the handoff was sent or could be sent, and the directory has not proved it can never accept the handoff, the arrival stays claimed: the handoff is in the audit log (a published handoff whose reply was lost, or one later nullified), a higher-priority key signed it, or its predecessor was itself nullified. The DID, handle and email stay held, and cancel, a new preparation and operator recovery (`observe` or `retry-if-safe`) all refuse it. Operator recovery still works while the head has not moved or is the handoff itself. Because Entryway submits handoffs with `If-Match: "<prev-cid>"`, a directory that enforces `If-Match` refuses even a higher-priority handoff with HTTP 412 when a lower-priority key moved the head between Entryway's head check and `POST`, leaving that arrival held.
- **Abandoned published handoff retains Entryway's rotation key.** If a default-path handoff publishes and destination creation never occurs, Entryway's rotation key stays appended after the source's keys on the DID. Until automated removal exists, the user removes it through the source PDS via `requestPlcOperationSignature` and `signPlcOperation`.
- **Recovered access tokens remain valid on the PDS until expiry.** Credential recovery revokes Entryway refresh families immediately, but stateless access JWTs already issued continue working against the stock PDS until their 5-minute expiry.
- **Qualification scope.** Repository acceptance tests cover the full public journey and failure suite using Entryway's public-endpoint client on single-node sandboxes; two-node PostgreSQL testing is manual rather than a CI gate, and no unmodified third-party migration tool has been qualified yet.

## Related documentation

- [Data model, identity custody, and migration](data-custody.md)
- [Shared account operation ownership and recovery](shared-operations.md)
- [PDS registry operations](pds-registry.md#change-an-associated-host)
- [Testing Entryway](testing.md#incoming-migration-targets)
- [AT Protocol account specification](https://atproto.com/specs/account), [account migration guide](https://atproto.com/guides/account-migration), and [XRPC specification](https://atproto.com/specs/xrpc)
