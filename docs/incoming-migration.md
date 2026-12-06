# How incoming account migration works

**Status:** accepted design, updated November 23, 2026 for staged creation on capable destinations. The routes
below are mounted. The repository's own public-endpoint client runs the whole
journey, its failure cases and post-move access against an independent stock
source PDS in Atmosphere in a Box; the public journey and failure cases run on
every pull request, and a two-node PostgreSQL run is one-off evidence, not a CI
gate. [Testing](testing.md#incoming-migration-targets) lists what each run checks
and what remains outstanding. This is not release qualification: no unmodified
existing migration tool has been shown to run this flow.

**Known defects.** Browser email sign-in of a pending account answers 404
"Account not found" instead of showing the pending page (see the
[pending guard](#development-mounted-surfaces-and-pending-guard)). On the default path, a handoff
signed before the source PLC head moved is refused but claims the arrival first,
so the DID, handle and email stay held at this Entryway with no supported release
(see the [handoff](#2-source-authorized-authority-handoff)). **Known limitation:**
a published handoff whose destination account is never created leaves the
Entryway rotation key on the DID (see [cancellation](#cancellation)).

Incoming migration moves an existing account from an external PDS to a PDS behind
Entryway. The account keeps its DID; the migration client transfers its records
and blobs and checks the transferred state. Entryway does not certify data
completeness. The hosting endpoint, repository signing key and destination login
binding change. The two-update handoff described below is the default for existing placements. Capable destinations can use the staged flow.

## Stage the transfer before moving the DID

The mode is stored on the host’s serving registry revision; the default is `false`. A host whose server supports authenticated, deactivated creation for an existing DID can use staged mode. The sandbox profile runs the reference PDS image plus a port of [upstream PDS PR #5831](https://github.com/bluesky-social/atproto/pull/5831) to its version, committed as `tests/support/pds-stage/entryway-stage-incoming.patch` ([provenance](../tests/atmosphere/PROVENANCE.md)). To change the mode on an associated host, stage a successor with `stagedIncomingMigration: true`, run the stock check and promote it with `modeDeclared: true` ([changing an associated host](database.md#changing-an-associated-host)). The change is refused while the host has unfinished work, and offers prepared earlier are refused with `ArrivalDestinationChanged`. Each arrival records host, revision and mode at preparation.

1. Verify the destination email and prepare the arrival at `/incoming`. A staged response contains `migrationMode: "staged"`, `expectedPlcHead`, `approvedRotationKeys`, the destination endpoint and the one-time arrival code. To remove source keys at cutover, supply their public DIDs as `retireRotationKeys` during preparation. The default preserves the original keys in order. Entryway includes its configured rotation key in the approved list.
2. Call Entryway’s `com.atproto.server.createAccount` with the arrival code and the source’s service JWT for that method. Entryway creates the destination already deactivated. The returned migration credentials work against the selected PDS for repository and blob import. The DID and its rotation keys still belong to the source configuration.
3. Transfer the repository and missing blobs. Compare the imported commit CID with the latest source commit, fetch any later changes, and verify that all required blobs have been imported before signing. Coordinate the last source write before signing. A client that allows writes between its final comparison and cutover can miss them.
4. Read `com.atproto.identity.getRecommendedDidCredentials` at the destination. Have the source sign the move from `expectedPlcHead`, using the staged repository key, destination endpoint and handle. Carry forward unrelated identity fields. After creation, open the saved arrival at `/incoming?operationId=…` and use its displayed approved rotation keys in order, including any recovery key supplied at creation. Replace the recommendation’s rotation keys with that list; the destination recommendation does not include the full approved list. A key selected for retirement cannot serve as that recovery key. Submit to Entryway’s `com.atproto.identity.submitPlcOperation` with the arrival code and a fresh source service JWT for that method.
5. Activate through the destination using the migration credentials, verify the transferred records and blobs, then deactivate the source. The DID update precedes activation. A transfer abandoned before publication leaves the public DID at the source.

Direct submission at the destination PDS is a tested capability only for clients that construct and independently validate all approved identity facts before signing. The PDS checks that its server key is included, but does not enforce Entryway’s exact approved list before publication. Its recommendation alone can produce a published move that Entryway then refuses to activate because custody differs. No unmodified existing migration client has been shown to perform the required checks or complete this staged route.

If the source handle or other metadata changes during the transfer, review the new PLC head and submit its CID at `/incoming/reapprove` with a fresh destination email code. The staged account and imported data are retained. Reapproval requires continuity of the source PDS, repository key and ordered rotation keys. The final operation still needs a source signature over the reviewed head. Keep the approved Entryway signing key available until activation.

If Entryway has already accepted a signed move, it can replace that move before dispatch when the first intervening canonical update used an equal- or higher-priority key. A saved move signed by a higher-priority key stays on hold even after PLC’s 72-hour recovery window appears to have elapsed. Entryway uses signer priority as its proof of supersession. If Entryway recorded a dispatch attempt, the operator must first isolate the dispatcher, drain the upstream request and authorize `retry-if-safe` for that exact attempt. The owner can then reapprove the new head with a fresh email code. Entryway checks the PLC history under the arrival claim and retains the superseded receipt. A move that appears anywhere in the observed history still requires reconciliation. See [operator recovery](shared-operations.md#supported-operator-recovery).

## Why Entryway migration differs from standalone PDS migration

With a standalone destination PDS, the usual sequence is to create a deactivated
account, transfer its repository and blobs, then update the DID's PLC record to
point to the destination. Data can arrive before the public identity changes.

Without the staged capability, a reference PDS configured behind Entryway has a different account-creation
contract. It accepts a PLC operation signed by its configured Entryway rotation
key, checks the destination endpoint and reserved repository key, and publishes
that operation as part of creating an active account. This contract ties account
creation to identity cutover rather than allowing cutover to wait until after import.

For an external DID, Entryway does not initially have the authority needed to sign
that operation. Migration therefore uses two PLC updates:

1. **Authority handoff:** the source signs an operation adding Entryway rotation
   authority while retaining the source endpoint, repository verification key and
   aliases. The account is still hosted at the source.
2. **Destination move:** Entryway signs the operation naming the selected PDS and
   its reserved repository key. The destination PDS publishes it during creation.

Entryway then deactivates the newly created destination account for data transfer.
This preserves the unchanged PDS contract, but means identity cutover happens
before import and there is an active-account window before deactivation. Publication
can also succeed even if the remainder of account creation fails.

Alongside this identity transition, Entryway establishes the destination login
binding and selects the hosting PDS. Destination email verification establishes
who can use that login; source authorization establishes who can move the DID.
Neither proof replaces the other.

The protocol accounts for four considerations:

- **Identity and custody:** the DID stays the same. Source authorization, destination
  email proof, invitation eligibility and arrival authorization are separate. The
  repository key, Entryway rotation key and recovery keys retain distinct roles.
- **Availability:** identity cutover precedes data import. The destination is briefly
  active before deactivation, so provisioning is not an atomic inactive operation.
  From cutover until activation the DID resolves to a deactivated destination, so
  the account is unavailable to the network for as long as the client takes to
  import and activate. The source keeps its copy; nothing is lost. A client shortens
  the window by exporting from the source before it requests destination creation.
- **Data integrity:** the client retains the original source endpoint after cutover,
  exports/imports records and blobs, checks its chosen transferred state and decides
  when to request activation. Entryway does not certify universal data completeness.
- **Recovery:** PLC publication, backend creation and local binding are separate
  writes. Durable operation state preserves ownership and progress when responses
  are lost or only part of the sequence succeeds.

The destination email is unique within Entryway and may differ from the source
email. This individual-arrival flow is distinct from whole-PDS adoption, which may
preserve existing shared-email associations, and from internal fleet moves.

## Migration lifecycle

The following stages describe observable account state, not database status values.

| Stage                           | Identity and hosting                                                                                                           | Destination access                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| 1. Arrival prepared             | DID still points to the source; nothing is reserved or claimed                                                                 | Arrival authorization only; no account binding yet                                |
| 2. Authority handed off         | Source hosting remains unchanged; Entryway has authorized rotation authority; the arrival now claims the DID, handle and email | Destination creation is eligible after canonical PLC observation                  |
| 3. Destination created          | Repository key is reserved under the claim; PLC points to the destination with that key                                        | Backend account is initially active                                               |
| 4. Destination paused and bound | Destination is deactivated; verified user and DID are bound locally                                                            | Migration credentials allow transfer while ordinary Entryway access is restricted |
| 5. Data transferred             | Repository and blobs are copied and source changes caught up                                                                   | Account remains migration-pending until readiness checks pass                     |
| 6. Destination activated        | Identity, binding and data checks pass; destination is active                                                                  | Normal destination access becomes available; the client deactivates the source    |

### Sequence diagram

The numbered stages match the overview above. Recovery behavior is described below.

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
    Browser->>Tool: Explicit user handoff of arrival code

    Tool->>Source: 2. Authenticate and authorize authority-only handoff
    Source-->>Tool: Signed handoff and submit-scoped service JWT
    Tool->>Entryway: Submit handoff with JWT and arrival code
    Entryway->>Entryway: Verify source JWT and handoff, then claim the DID
    Entryway->>PLC: Publish validated source-signed handoff
    PLC-->>Entryway: Observe canonical handoff
    Entryway-->>Tool: Handoff confirmed
    Note over Source,PLC: Source endpoint and repository key remain unchanged

    Tool->>Source: Obtain fresh createAccount-scoped service JWT
    Source-->>Tool: Creation authorization
    Tool->>Entryway: 3. Create account with arrival code and admission fields
    Entryway->>Destination: POST reserveSigningKey with claimed DID (no auth)
    Destination-->>Entryway: Public signingKey; private key stays on PDS
    Entryway->>Destination: POST reserveKemKey with claimed DID (same authorization; not staged)
    Destination-->>Entryway: Public kemKey, or HTTP 501/404/MethodNotImplemented or the 0.5.x "No service configured" 400 (no KEM key)
    Entryway->>Entryway: Persist validated keys with same arrival, DID and PDS
    Note over Entryway,Destination: Entryway rotation authority signs move containing PDS public keys
    Entryway->>Destination: Create with Entryway-signed destination move
    Destination->>PLC: Publish destination move
    Note over Destination,PLC: Identity cutover happens BEFORE data import
    Destination-->>Entryway: Account created ACTIVE
    Note over Entryway,Destination: Active-account window until separate deactivation

    Entryway->>Destination: 4. Deactivate and observe outcome
    Destination-->>Entryway: Deactivated
    Entryway->>Entryway: Atomically bind user and migration-pending account
    Entryway-->>Tool: Tracked access and refresh credentials

    Tool->>Source: 5. Export repository and blobs from pinned source
    Source-->>Tool: Repository and blobs
    Tool->>Destination: Import directly using migration credentials
    Destination-->>Tool: Transfer status
    Note over Tool,Destination: Client checks chosen transferred state; later source writes may be absent

    Tool->>Entryway: 6. Request guarded activation
    Entryway->>Entryway: Verify canonical identity, binding and backend readiness
    Note over Tool,Entryway: Authorized client chooses activation; Entryway does not certify final inventory
    Entryway->>Destination: Activate only after all readiness checks pass
    Destination-->>Entryway: Observe active state
    Entryway->>Entryway: Atomically complete activation checkpoint
    Entryway-->>Tool: Destination ready
    Tool->>Source: Deactivate source. Do not delete
```

### Participants

| Component       | Responsibility                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| Browser         | Verify the destination email through OTP and hand arrival authorization to the tool                                |
| Migration tool  | Obtain source authorization, transfer/check chosen data and choose when to request activation                      |
| Entryway        | Admit arrivals, bind accounts, validate and publish PLC operations, provision the destination and guard activation |
| Source PDS      | Authenticate the source account, authorize PLC signing and serve source data                                       |
| Destination PDS | Store repository and blobs; keep its private repository signing key; apply supported lifecycle operations          |

The migration tool follows an Entryway-specific journey through public APIs and
unchanged PDS contracts. Compatibility depends on support for this sequence, not
on a particular tool name or version. Incoming journey acceptance uses the
repository's public-endpoint client against an independent stock source PDS.
The PDS MOOver fork is optional corroboration; patched goat is a harness outside
acceptance. No unmodified existing tool has been shown to run this incoming flow.

## Admission proofs and credentials

| Proof or credential                    | Establishes                                        | Does not establish                           |
| -------------------------------------- | -------------------------------------------------- | -------------------------------------------- |
| Browser OTP/session                    | Destination login identity                         | Source DID or PLC authority                  |
| Operator invite code                   | Eligibility when invitations are configured        | Email ownership or DID ownership             |
| Arrival code                           | Access to one prepared destination arrival         | Source DID authority by itself               |
| Source service JWT                     | Incoming DID authorization for one Entryway method | Destination email ownership                  |
| Source PLC confirmation and signature  | Authorization for the exact PLC handoff            | Permission for every endpoint                |
| Destination access/refresh credentials | Access to the admitted migration                   | Completion or ordinary active-account access |

### Invitation policy

`inviteCode` remains optional in the public `createAccount` schema.

When Entryway requires invitations, a missing code produces `InvalidInviteCode`
with a message requiring the code. When invitations are optional, omission is
allowed. A supplied code is validated in either configuration. Retrying the same
accepted creation does not consume another invitation.

### Arrival authorization

Preparation requires fresh destination OTP proof and CSRF protection. The resulting
arrival code is unpredictable and bound to the incoming DID and saved verified user.
It lasts 24 hours. Only its hash is stored; the code is excluded from
logs and URLs. The user hands it to the tool explicitly, without exporting browser
cookies.

The preparation page and `Entryway-Arrival-Code` request header are accepted,
implemented Entryway extensions. The header carries arrival authorization on both
handoff and creation without changing the standard XRPC bodies. Reusing
`inviteCode` would conflate an operator's invitation with the migrant's proof
of a prepared arrival; a deployment can require both.

Preparation proves only destination email ownership, so it is non-exclusive. A
prepared arrival holds nothing: not the DID, the handle, the email or a repository
key. The DID, handle and email are claimed only when a source-signed handoff is
admitted (see [source-authorized handoff](#2-source-authorized-authority-handoff)).

## Protocol flow

### 1. Arrival preparation

The user verifies the destination email, supplies the incoming DID and requested
handle, and confirms the migration. Entryway checks that the DID is not hosted or
bound and is not claimed by another arrival, that the requested handle is not hosted
by an account or reserved (`HandleNotAvailable`), and that the email is available. It
then records an unclaimed preparation holding the verified user ID, selected PDS,
source PLC head and key facts, approved custody configuration, arrival ID and the
hash of a 24-hour arrival code.

Preparation is non-exclusive. It takes no claim on the DID, handle or email,
reserves no repository key and does not touch invitations. Any number of users may
prepare the same DID, because a supplied DID or email does not establish account
ownership; source proof is required separately. Each verified user holds at most one
live preparation, and a repeat `prepare` replaces it, so the previous code stops
working. Superseded, cancelled and expired preparations are deleted: there is no
history row and no cleanup job, and an expired preparation is removed when it is
next found. A lost preparation response is recovered by preparing again, or by
renewing the code.

The preparation response contains arrival authorization, the Entryway service DID,
explicit source and destination endpoints, the expected PLC predecessor and public
handoff configuration. Preparation makes no call to the destination PDS and the
response carries no signing key. Admission rate limits bound preparation abuse by
verified destination subject.

### 2. Source-authorized authority handoff

The tool authenticates to the source and obtains its public PLC confirmation and
signature through `requestPlcOperationSignature` and `signPlcOperation`.

The signed handoff retains source hosting, repository verification keys and aliases
while adding the required Entryway rotation authority. Entryway validates the exact
ordered key list against custody policy and protocol limits; a full list is not
silently truncated and recovery authority is not discarded: every key the source
already lists stays in its original order and at most one key is added. Preparation
and handoff validation both reject a list that drops, reorders or over-extends it. User recovery, operator
offline recovery, hot Entryway authority and the repository key remain distinct roles.

The tool obtains source service authentication with Entryway as audience and
`com.atproto.identity.submitPlcOperation` as the method, then sends:

```http
POST /xrpc/com.atproto.identity.submitPlcOperation
Authorization: Bearer <source service JWT>
Entryway-Arrival-Code: <arrival code>
Content-Type: application/json
```

The request body is the standard object with an `operation` property containing
the actual source-signed PLC operation object. It is not an encoded string.

Entryway independently verifies the source credential and destination arrival
ownership, then validates the operation signature, expected predecessor and exact
handoff facts. All of this happens before any claim on the DID, so a holder of an
arrival code without authority over the DID can never affect it. This holds for new
admissions. An exact replay of an already accepted admission with the current code
can drive only the saved, already-authorized steps (see
[the replay rules](#credential-renewal) and the admission-code paragraph under C1).

Only then does Entryway claim the DID for this arrival. In one transaction it
records the claim on the arrival, the replay binding, the signed operation, CID and
publication obligation, and the claim checkpoint, and then submits directly to the
configured PLC directory. If any write in that transaction fails, the whole transaction rolls back, the
DID is free again and the credential is not consumed. A failure after commit,
including PLC submission, keeps the claim pending. From the commit on, this is the
only live claimed arrival for the DID. Stock handoff and staged creation also
acquire the shared active-transfer claim in that transaction. An existing claim
from another transfer refuses admission; pending and uncertain arrivals retain
it until verified activation completes, when the exact arrival releases it in
the account-activation transaction. Managed-move admission also acquires this
shared claim in its admission transaction. Account-state and proof checks can
refuse a competing route before it reaches the shared claim; live cross-entry
qualification is separate from the transactional exclusion guarantee.
Handoff admission refuses:

- another claimed arrival for the DID, or a lease held elsewhere on this arrival,
  with `OperationPending`;
- an existing shared active-transfer claim for the DID with `OperationConflict`;
- a handle or email that a claimed arrival or an account has taken since
  preparation, with `HandleNotAvailable` or `EmailNotAvailable`;
- a DID that became hosted, with `IdentityConflict`;
- a superseded, cancelled or expired code, with `ArrivalExpired`.

**Known defect: a superseded handoff claims the arrival.** A handoff signed on
the saved predecessor passes validation even when the source head has moved on
since, for example after a handle change at the source. Admission then commits
the claim, replay binding and signed operation, and the head-divergence check runs
only inside the handoff dispatch, after the dispatch marker is written
(`src/features/external-migration/submit-handoff.ts`). The handoff is refused with
`OperationRecoveryRequired` and never published, but the arrival stays claimed:
`cancel` returns `OperationRecoveryRequired`, a new `prepare` for the DID returns
`OperationPending`, and the status page shows no unresolved-request notice. The
[operator recovery](shared-operations.md#supported-operator-recovery) cannot
release it, because an approved retry observes the head as diverged and refuses
again, so the DID, handle and email stay held at this Entryway. The source keeps
full authority over the DID. The intended behaviour is a refusal before the claim.
The public failure cases pin the observed behaviour and assert the intended one as
an expected failure.

Destination creation becomes eligible only after Entryway observes the canonical
handoff. The destination PDS's submission handler is constrained to destination
identity facts, so this authority-only handoff goes to the directory instead.
Incoming authorization is separate from hosted-account authorization and does not
require an existing local account.

An exact already-applied operation is reconciled on retry. A changed request or
PLC head cannot silently replace the accepted operation. Signing or sending an
HTTP request is not evidence of publication.

### 3. Destination creation and identity cutover

The observed canonical handoff still retains the source repository key, allowing
fresh source authentication before final cutover.

The tool obtains a new service JWT scoped to `com.atproto.server.createAccount`
and calls Entryway with the standard DID/email/handle fields, operator invite code
when applicable, and arrival-code header. A submit-scoped JWT cannot authorize
creation.

Entryway matches the supplied facts to the saved claimed arrival and applies
invitation policy before backend creation. Under the same claim, after the canonical
handoff is observed and before signing, it reserves the destination repository key.
It persists the allocation intent, including the arrival ID, incoming DID and
selected PDS identity and endpoint. Only then does it dispatch, through the concrete
PDS client, the unauthenticated public request, and persist its result:

```http
POST /xrpc/com.atproto.server.reserveSigningKey
Content-Type: application/json

{"did":"<incoming DID>"}
```

The response is `{"signingKey":"<public did:key>"}`. Although the upstream DID
field is optional, Entryway must supply the claimed DID and validate the public
key. The result is persisted against the same immutable tuple; a changed DID, PDS or
key cannot overwrite it. The private repository key remains on the selected PDS, and
reservation is not source ownership proof. The saved key is used for creation and
for the readiness check. These interfaces are specified in
[C2](#c2-persisted-arrival-contract-accepted) and not implemented.

Right after it, a non-staged arrival dispatches `POST
/xrpc/com.atproto.server.reserveKemKey` with the same body and authorization.
The response is `{"kemKey":"<public did:key>"}`, persisted in the same reservation
record; only an XRPC `MethodNotImplemented` code, HTTP 501, HTTP 404, or the
0.5.x catch-all's HTTP 400 `InvalidRequest` with message exactly `No service
configured for com.atproto.server.reserveKemKey` means the destination holds no
KEM key, and every other outcome fails closed with nothing signed or created
(see C2). A 0.5.x destination with an app view configured answers 401 instead,
so fresh-create moves to it fail closed.

Entryway journals a destination PLC operation containing
the reserved public repository key in `verificationMethods.atproto`, the reserved
public KEM key in `verificationMethods.atproto_kem` when the destination reported
one (never the previous host's key), the target endpoint and approved destination
custody. Entryway signs that operation with its
PLC rotation authority, not the PDS repository private key. The selected PDS consumes
its local private reservation during stock creation, publishes
the identity move and creates the account active.

### 4. Deactivation, binding and migration access

Entryway separately deactivates the destination through the existing lifecycle
hook and observes the result. After confirmed provisioning and deactivation, it
atomically commits the local account, saved verified-user binding, email authority,
placement and migration-pending checkpoint. The standard creation response then
supplies tracked access/refresh credentials.

Successful creation means usable backend storage and credentials exist. Binding
precedes transfer because the client needs credentials to import data.
**Bound and migration-pending does not mean active:** ordinary access remains
restricted until completion. Ordinary signup activation semantics are unchanged.

### 5. Repository and blob transfer

The tool uses creation-response credentials rather than requiring a new destination
password. Entryway refreshes and recovers the tracked credentials. Access JWTs use
the backend audience and scopes understood by stock PDS, not an invented scope.

| Request                                               | Send to                           |
| ----------------------------------------------------- | --------------------------------- |
| Source exports and blob downloads                     | Explicit original source PDS      |
| Repository imports, blob uploads and transfer status  | Explicit selected destination PDS |
| Admission, credential recovery and guarded activation | Entryway                          |

Both data endpoints remain pinned for the transfer. DID resolution now points at
the destination; retaining the original source endpoint keeps source exports
addressed to the correct PDS.

The client owns export/import, record and blob transfer, checking its chosen
transferred state and deciding when to request activation. Concurrent or later
source writes and unavailable blobs may not be transferred. The client must make
these limits clear, without presenting activation as Entryway certification of a
final source head or full inventory. This decision adds no blanket loss
acknowledgement or new wizard policy. Application preferences may use their own
public endpoints; they do not prove repository completeness. Transfer uses public
endpoints, not private source freezing or access to source signing credentials.

Backend deactivation and Entryway's pending-state guards restrict ordinary use.
Pending accounts are blocked from ordinary Entryway OAuth authorization, account
management and unguarded activation. Backend access JWTs still use stock PDS
permissions rather than a universal migration-only method restriction; the exact
permissions of reachable backend endpoints remain an interoperability consideration.

### 6. Readiness checks and activation

Activation requires intent from an authorized client or the saved verified user
under the existing C1/C3 permissions, not an unauthenticated completion claim.
Entryway independently checks canonical PLC identity, destination endpoint,
reserved repository key, rotation custody (the approved list, preceded by the
recovery key when one was supplied, and nothing else) and handle; expected placement,
saved-user binding, backend state and durable operation ownership must agree.
Unresolved external writes retain the C5 isolation/drain and recovery requirements.

The client, not Entryway, checks the chosen transferred records and blobs. Counts,
zero missing blobs and a client completion flag can be diagnostics or intent, but
are neither independent completeness proof nor source-ownership/identity
authorization. Entryway provides no global verification-to-activation write barrier.
Valid empty and blob-free repositories remain supported.
[C4](#c4-client-managed-migration-contract-accepted) records this accepted replacement
for the former stronger completeness guarantee, not satisfaction of that guarantee.

Every activation path for a pending arrival must share the same authorization and
safety gate. Entryway journals activation under current ownership, invokes the
lifecycle hook, observes the outcome and atomically completes its checkpoint.
Lost responses retain uncertain attempts until supported reconciliation is safe;
identity cutover or backend status alone cannot complete the operation.

The client deactivates the source only after confirmed destination activation.
Source deletion is separate and is not scheduled automatically.

The public journey exercises post-move access: destination email-code sign-in
returns the original DID; an independent browser OAuth client authorizes at
Entryway, writes to the destination PDS with DPoP, refreshes and writes again
with a different access token, and its revocation removes the grant at Entryway;
and a confidential client authorizes and writes. On the standalone stock source,
the deactivated account's access token is refused with 401 `AccountDeactivated`
and its refresh token still returns 200 with `active: false`. Other OAuth clients
are not covered.

## Recovery and operation ownership

Each DID has at most one claimed arrival, with completed history preserved. Any
number of users may hold unclaimed preparations for the same DID, at most one per
user, and they hold nothing exclusive. Stable operation IDs, exact request facts, conditional transitions and
database-backed ownership apply on both database profiles. A stale worker cannot
complete a newer operation. Lease expiry does not prove that an earlier remote
write can no longer apply.

### Retries and credential replay

Repeated delivery of an accepted operation does not create another account,
consume another invitation or replace a signed operation. Credential reuse for
different facts is rejected. Replay acceptance is associated atomically with the
arrival and operation, leaving recoverable admission state when a credential is
consumed.

### Credential renewal

Arrival codes last **24 hours** and are renewable after fresh destination OTP.
An unclaimed preparation lapses with its code and is prepared again. Once a handoff
is admitted, credential expiry does not destroy progress or end custody obligations.

Renewal remains available between provisioning and binding. In that state it issues
a replacement code that lets the caller replay the already accepted
`createAccount` exactly. The replay needs no source credential and resumes the saved
provisioning. Renewal grants no credentials and starts no new admission; `recover`
takes over once the binding is committed. This keeps the accepted operation
resumable after the code is lost or expires.

Recovery uses the saved verified user binding, not an email match alone. It may
issue replacement migration credentials only for the same DID and destination.
After cutover, recovery no longer requires a source-key JWT because that key is no
longer the current repository verification key. Replacement credentials recover a
lost response without repeating account provisioning.

### Reservation uncertainty

The inspected stock PDS implementation can return the same saved public key for
sequential calls with the same DID on the same PDS. Its read/generate/write sequence
is not an atomic concurrent-reservation guarantee, nor a promise of indefinite
retention. The reservation runs under the arrival's claim, so a lost response or failed local
persistence requires bounded same-DID/same-PDS reconciliation under the current
operation owner; an uncertain
remote write cannot be made safe merely by lease expiry. Do not switch placement,
blindly allocate again after creation, or overwrite a different recorded key: a differing key is recorded as an uncertain
attempt, and later steps refuse with `OperationRecoveryRequired`.
The upstream reservation contract exposes no expiry or cancel API. Successful
creation attempts remote reservation cleanup on a best-effort, nonfatal basis;
a subsequent reservation is not a safe way to recover the used key. No
local state change, including deletion of a preparation or arrival, removes remote
private material. The exact retry and fencing
contract is specified in [C2](#c2-persisted-arrival-contract-accepted)
and [C5](#c5-dispatch-and-recovery-contract-accepted).

### Cancellation

Cancellation is safe exactly while the arrival is unclaimed. An unclaimed
preparation has no remote obligation, because the PDS has not been called and no
handoff has been admitted. Cancelling it deletes the row. Expiry and supersession delete it
the same way, so a repeated cancel finds nothing and returns `AccountNotFound`.

Once a handoff is admitted the arrival is claimed, and cancellation always returns
`OperationRecoveryRequired` before any read. Publication is then possible, observed
or uncertain, and the arrival and reservations remain available for reconciliation.
Claimed arrivals are not automatically deleted and do not expire.

Deleting local state cannot remove published Entryway authority. Reversal requires
an authorized PLC operation; it is not an expiry side effect. **Known limitation:**
if the authority handoff is published and the destination account is never created,
the Entryway rotation key stays on the DID. It is appended after the existing keys,
so a higher-priority source key can override an Entryway-signed operation within
the PLC recovery window, but Entryway does not remove it. Until a removal procedure
exists, the user removes it through the source PDS with
`requestPlcOperationSignature` and `signPlcOperation`, restoring their earlier
rotation list. The
[shared-operation recovery rules](shared-operations.md) govern mutation retries
and release of conflicting work.

### Partial completion and uncertain outcomes

- Source confirmation expires or is consumed before the signature response arrives.
- PLC publication succeeds but its response is lost, or the canonical head changes.
- Final cutover is published but backend account creation does not finish.
- Creation succeeds but destination deactivation fails or is uncertain.
- Binding/session issuance commits but the client loses the response.
- Imports are partial, source content changes, or blobs are unavailable.
- Activation applies but its acknowledgement is lost.

Recovery records retain public custody evidence and safe operation identifiers.
Reports exclude OTPs, arrival codes, bearer tokens and private keys.

### Development: dormant preparation callable

For contributors wiring the dormant incoming flow, `composeIncomingArrival` now
provides `prepareArrival(request, otp, {did, handle})` alongside admission. It loads
the existing normalized browser session, runs the existing origin/CSRF guard and
verifies a fresh destination OTP against that session's user ID and email. No
public preparation route is mounted. The configured PLC audit is cryptographically
validated and compared with the current head; the original signed modern operation
or legacy `create` encoding and its CID are retained unchanged. Normalization is
used only to inspect public facts. Preparation preserves the existing ordered
rotation authority and appends the Entryway hot key only when absent; invalid or
overfull lists fail rather than being reordered or truncated.

The callable persists an unclaimed preparation through `createArrival`, which
replaces the user's earlier one. It takes no `arrival:<did>` claim and reserves no
repository key, handle, email or invitation, so a lost response is recovered by
preparing again. Replaying preparation cannot recover a stored code. These checks
establish preparation state, not source DID ownership, repository finality or
activation readiness. C4 design is accepted; activation implementation and public
exposure remain deferred.

### Development: authenticated admission and saved continuation

For contributors assembling incoming migration, the dormant composition also exposes:

```text
admitIncoming(request, {operationId, method, body, presentation, arrivalCode})
continueHandoff(request, operationId)
continueCreation(request, operationId)
```

These are internal browser-bound callables; the browser routes that call them are
listed under [mounted surfaces](#development-mounted-surfaces-and-pending-guard). Each loads the normalized verified
browser principal and checks origin/CSRF. Its saved user ID selects the arrival;
`claim.resource` is the separate `arrival:<did>` ownership resource, never a user ID.
Handoff admission verifies the source JWT and validates the handoff before any
lease, then takes the claim with `claimArrival` under `arrival:<did>`. The claim's
request digest is `{did, operationId}`, built by one helper, so another arrival can
never resume it. Continuations resume that claim by its recorded operation ID.

Fresh handoff bodies must be exactly `{operation}` with the signed object. Creation
admission supports stock `handle` plus optional `did`, `email`, `inviteCode`,
`password` and `recoveryKey`. Omitted DID/email use the saved arrival; supplied
values must match it. Handle case and email whitespace/case normalize for
comparison. The other stock optional fields (`verificationCode`,
`verificationPhone`, `plcOp`) and unknown fields are rejected, not stripped.
Incoming admission does not implement phone verification or a caller-supplied PLC
operation.

`password` is optional and checked with the hosted-account rule (12 to 256
characters, `InvalidPassword` 400). It becomes the account's password, as for
ordinary registration, in the creation continuation after the pending account is
bound and before any credential is issued; it only signs in once the account is
active. Without it the account keeps email-code login. The password is transient: it
is never stored in a journal or digest and never logged. Because the request digest
is stored, it carries only a keyed commitment (HMAC-SHA256 under a server secret and
the operation ID) of the password, so an exact replay must repeat the same password,
a different one is `OperationConflict`, and the digest is no offline guessing oracle.
A replay finds the password already set and sets nothing again.

`recoveryKey` is optional and must be a public secp256k1 or P-256 `did:key`
(`InvalidRequest` 400 otherwise, never echoed). It is saved with the creation
admission and becomes the highest-priority rotation key of the destination move
Entryway signs: the list is the recovery key first, then the approved list, with no
duplicate. A list longer than the PLC limit of five keys is `InvalidRequest` before
any effect. The key can only arrive here, after the handoff, which is why only the
move carries it.

No caller digest is accepted. A version-1 server digest binds the saved tuple,
operation, method, DID and normalized semantic request (including the password
commitment and the recovery key), sorting object keys while
preserving array order. Invitation identity contributes a hash, not its raw code.

Fresh source JWTs must verify against that DID document's unique `#atproto` method
and matching document ID/controller. Issuers may be the DID or its `#atproto`
fragment, not an arbitrary fragment. Audience, method, nonempty JTI, integer issued
and expiry times, positive lifetime of at most 300 seconds, unexpired status and
the existing 60-second future-issued clock allowance are checked. Only verified
issuer/JTI and the server digest enter replay storage. Valid public source history
is identity state, not ownership proof.

The signed handoff is validated against saved predecessor, source facts and ordered
custody. The claim, the replay binding, the immutable signed operation/CID and the
pending `arrival-claimed` checkpoint commit in one transaction before dispatch; a
failure leaves the DID unclaimed. Creation admission on an unclaimed arrival is
refused with `OperationRecoveryRequired` before any write. Creation admission calls the existing real invitation
producer in that database transaction, passing its raw invite transiently. Existing
registration invitation inventory/reservation storage is unchanged; no raw invite,
arrival code or bearer is copied into new incoming durable DTOs or logs.

`continueHandoff` uses the accepted admission and journal under live persisted
ownership, without another source JWT after expiry or repository-key cutover.
Publication uses generic `ownership.dispatch` and the configured PLC client. A lost
response remains an uncertain external attempt: trusted dispatcher isolation/drain
and recovery authorization are required before observe/retry. Retries submit only
journaled signed bytes. Publication is recorded only when validated directory
history and the current signed head agree on that exact CID; changed heads are
not caller-authorized replacements.

For contributors continuing an admitted creation, `continueCreation` now provisions
from the saved browser owner and accepted creation admission. It does not require
another source JWT or arrival code. It validates the saved signed handoff and the
configured canonical head. Once the handoff is canonical it reserves the repository
key under the claim, through `ownership.dispatch`, so a lost reservation response
takes the operator recovery path. It then signs the actual destination handle,
endpoint and reserved repository key, and persists the exact signed move before
ordinary PDS creation.
Retries reuse that move rather than signing another. Only the exact saved handoff
or saved move is a permitted canonical head; an unrelated descendant stays pending.

Destination observation uses configured administrator credentials with
`com.atproto.admin.getAccountInfo`, validating the returned DID, handle and timestamps.
Only an authenticated `NotFound` error means absent; malformed responses and transport
failures do not authorize creation. A published move without a backend remains pending,
without fresh reservation or blind creation. An existing backend is observed and paused
with `com.atproto.admin.updateSubjectStatus` using `repoRef` and `deactivated.applied`
set to true, not an account token. Generic creation and pause attempts are associated
under the persisted arrival resource and live fence. Lost responses still require
isolation/drain approval before observation can settle the acknowledged receipt.
The observation reports whether a creation or pause was applied, certainly not
applied, or neither. Creation is not applied only when the saved handoff is still
the canonical head and no backend account exists; pause is not applied while the
backend is active. Only that observation lets an operator's `retry-if-safe`, or
`observe` followed by `retry-if-safe`, resend the effect. An approved retry replaces
the receipt, and every superseded association settles with the applied effect so
binding is not blocked. These associations do not mark or clear
repository-allocation uncertainty.

Recovery selection (`reconcile`) lives in the external-migration feature beside the
continuations; composition only supplies the saved user.

Binding the saved user and completing the invitation share one database transaction.
A bound pending retry returns `{state: "pending", operationId, version}` without
remote effects. Exhaustive
crash/rehydration qualification, activation implementation and public migration qualification remain
deferred.

### Development: tracked credentials and guarded activation

`composeIncomingArrival` also exposes dormant credential and activation callables.
It takes the application's `legacy` credential instance. The mounted routes, XRPC
handlers, stock-callback consumer and pending guard that call these are described
under [mounted surfaces](#development-mounted-surfaces-and-pending-guard).
Failures use stable codes from `DomainError` (`code`) or `HttpError` (`error`).

```text
issueArrivalSession(request, operationId, expectedVersion)      -> session
issueCreationSession({did, operationId, arrivalCode})           -> session
refreshArrivalSession(refreshCredential)                        -> session
recoverArrivalSession(request, otp, {operationId, expectedVersion}) -> session
authorizeArrivalAccess(bearer) -> {operationId, did, userId, familyId}
activateArrivalAsUser(request, otp, {operationId, expectedVersion})
  -> {state: "active", operationId, version}
activateArrivalWithCredential(bearer) -> {state: "active", operationId, version}
```

The C3 `owner` is acquired inside each callable by resuming the arrival's recorded
claim operation (the one taken when its handoff was admitted) because ownership is
scoped to the running operation. An unclaimed arrival has none: it gives
`OperationNoLongerPending` without taking a lease. `issueArrivalSession` takes the
saved user from the normalized browser principal. `issueCreationSession` is the
cookie-less continuation for the standard `createAccount` response, which carries no
browser cookie (C1). Its saved user is never supplied: it is the user saved on the
arrival, reached only through the current, unexpired arrival code for the same DID
and operation (renewal supersedes it; only its hash is stored), so an operation id
alone mints nothing. The arrival must also be bound and carry an accepted
`createAccount` admission for that saved user and DID with a recorded code
generation. The version is read under the fence because the tool cannot know it. The
source JWT is verified by the admission step, not repeated here. A repeat issuance is
`OperationConflict`.

Consequences, stated plainly. Once the creation admission and binding exist, the code
together with the DID and operation id from the same preparation response is enough to
obtain the first family: no source JWT (it cannot verify after cutover) and no browser
session. The window closes at first issuance or code expiry. A repeat call is
`OperationConflict`; a lost or pre-empted first issuance is recovered through
`recoverArrivalSession` with a fresh email code, which revokes the earlier family apart
from the stock access-token expiry gap. The exported `admitIncoming` takes the saved user from
a browser principal; the cookie-less tool admission that precedes this call is
described under
[mounted surfaces](#development-mounted-surfaces-and-pending-guard).

A session holds the standard fields `did`, `handle`, `email`, `emailConfirmed`,
`didDoc`, `accessJwt` and `refreshJwt`, plus `active: false` and
`status: "deactivated"` because the backend is still paused. The access token is
`at+jwt` with the issuer, subject the DID, audience the placement's PDS DID and scope
`com.atproto.access`; the refresh token is `refresh+jwt` for the Entryway service DID
with scope `com.atproto.refresh`. These are the existing legacy families.

Issuance and recovery require observed provisioning, observed deactivation, the
saved-user binding, a pending (`provisioning`) account on the registry host that
matches the saved arrival, and no unresolved attempt. Refresh requires the same saved
facts and bound unfinished state under the fence, but is not refused by an unresolved
attempt (accepted decision). The family, its arrival association and, for recovery, the
revocation of every prior family commit in one authority transaction; tokens are signed
before it but returned only after it. Recovery needs the exact saved version (a
bound-pending continuation returns it without remote effects), no source JWT (the
source key is no longer current after cutover), and does not depend on the arrival
code's expiry. Revoking local families does not revoke access tokens already issued,
which stock PDS accepts until they expire (five minutes); this gap applies to every
recovery.

Ordinary paths are unchanged. A pending account has status `provisioning`, so ordinary
login, access verification and refresh refuse its families with `AccountUnavailable`
without revoking them, even with a real main password. Ordinary status changes stay
refused by the existing `MigrationPending` and pending-arrival guards. After activation
the same families are ordinary account sessions. `refreshArrivalSession` serves only
tracked families of a bound, unfinished arrival (`InvalidToken` for others,
`ArrivalExpired` for finished ones). Replay revokes the family as for ordinary sessions.

Errors: `AccountNotFound` (unknown operation or other user, identical),
`ArrivalProofRequired`, `InvalidRequest`, `OperationConflict` (version, state, host,
account, repeat issuance), `ArrivalExpired` (cancelled or complete, or an unknown,
superseded or expired code for creation issuance), `OperationRecoveryRequired`,
`InvalidToken`, `ExpiredToken`, `AccountMismatch` (binding or missing creation
admission) and `AccountUnavailable`.

Activation is one operation for every consumer. Intent comes from the saved verified
user or from a live tracked access credential for the arrival (exact subject,
audience, type, main-access scope, unrevoked family, bound unfinished arrival,
re-proved under the fence). No client ready flag, count or digest is read. Under live
ownership it checks, before journaling anything: the canonical PLC head is the exact
saved destination move and its endpoint, repository key, ordered rotation custody (the
recovery key first when supplied, then the approved list; any other foreign key is
refused) and handle equal the saved facts (`IdentityConflict`; an unreadable directory is
`AccountUnavailable`); the registry host (a changed or retired placement is `OperationConflict` for
saved-user activation; a credential for a retired host fails its own authorization
first),
local account and saved-user binding match (`OperationConflict`, `AccountMismatch`); no
other unresolved attempt exists; and the backend is observed, is the same DID and
handle, and is paused (`AccountUnavailable` when unobservable; an active backend
without this arrival's journaled activation is `OperationRecoveryRequired`). Raw
transport errors never surface. It then journals the `incoming-activation` attempt and
sets `deactivated: {applied: false}` through the administrator `updateSubjectStatus`
hook. A fresh send requires the backend still paused, otherwise
`OperationRecoveryRequired` with the receipt left unresolved. It observes the backend
active, rechecks identity and, in one transaction, settles the attempt (and any attempt
replaced by an approved safe retry), completes the arrival checkpoint through the
storage primitive (which also marks the local account active), and completes the ownership claim. A
lost acknowledgement keeps the attempt unresolved: backend status alone never
completes, and only isolation/drain recovery allows the exact operation to finish.
An acknowledged receipt whose backend was paused again before the local commit is
resolved the same way, through the activation receipt approval in C5.
Retrying a completed arrival as the saved user returns the committed result. Activation
does not fence in-flight imports and makes no inventory or finality claim (C4).

Accepted decisions for this slice:

- `issueCreationSession` is gated by the current, unexpired arrival code plus an
  accepted `createAccount` admission for the saved user and DID on a bound arrival.
  That gating is the tool's capability for the first family (consequences above).
- Recovery and browser activation each require a fresh destination email code, with
  the separate `incoming-recover` and `incoming-activate` budgets on the existing
  challenge producer at its existing limits.
- Refresh stays allowed while an external attempt is unresolved; issuance and
  recovery are refused.
- While the local account is active, an activation retry can return the committed
  `{state: "active", operationId, version}` without a backend write or a journal
  change. Staged completion revokes the migration families and records a digest
  of the access token that requested activation. Only that exact, unexpired token
  can retrieve confirmation after revocation. Browser activation creates no token
  receipt. The default migration path requires a live tracked family for the same
  arrival, DID and host.
- Marking the local account `active` is part of the storage primitive:
  `completeArrivalActivation` moves the exact placed account (`provisioning`, same
  email, handle and placement) to `active` through the account authority in the same
  transaction, fence and version checks as the checkpoint, and refuses an account that
  does not match. An arrival cannot complete without the account becoming active.

Storage ownership note: this change adds to plan 009's storage code, with no schema
change. `ArrivalAuthority` gains `activatePlacedAccount`, `completeArrivalActivation`
performs the flip, `settleArrivalAttempt` also retires an attempt replaced by an
approved safe retry, and `readArrivalFamilies` and `readArrivalFamily` are read-only.

### Development: mounted surfaces and pending guard

**Status: implemented.** On the two-node PostgreSQL profile the public journey can
be run by hand as one-off evidence, not a CI gate
([testing](testing.md#public-incoming-journey-on-two-nodes)). It pins consecutive
migration stages to different nodes for the same DID and refreshes one OAuth grant
on the node that did not issue it, under one issuer; activation is observed, not
pinned. It does not qualify multi-node deployments for incoming migration: the
failure cases do not run there, and no real CORS preflight is exercised while
requests are routed. `src/app.mjs` mounts the feature on every
deployment (single-node SQLite, multi-node, and deployments with no migration
intent) with no configuration key or opt-out; this is decided. It is mounted through `createIncomingArrival` in
`src/compose-incoming-arrival.mjs` (production arrival storage over the account
authority, real browser authentication and CSRF) and registers
`src/features/external-migration/routes.ts` and `xrpc-routes.ts`. XRPC handlers are
registered before the ordinary protocol routes so an incoming request is selected
explicitly and never by fall-through.

Browser surfaces, all under the issuer host. Each POST takes a strict body, rejects
an unknown field as `InvalidRequest` (400), checks origin and the CSRF `csrf` field
before any code is spent, and sets `Cache-Control: no-store`. A JSON request gets a
JSON response; a form post gets an HTML page. Only `/incoming/prepare` spends the
ordinary signup per-IP budget (`signup-ip`, 30 per ten minutes, the key and limit
ordinary signup uses), only after the same-origin check, so a cross-origin post
spends nothing. The other forms are limited per user by their fresh-code budgets,
and `GET /incoming` has no budget, like the other GET pages. The
`/incoming/resume`, `/activate` and `/code` surfaces and the `GET /incoming` status
page are extra browser surfaces beyond the C1 table; keeping them is decided.

Lost operation ID. Preparing again replaces the saved user's own unclaimed
preparation, so a lost preparation response is recovered by preparing again. When the
SAME saved user repeats `/incoming/prepare` for a DID that their own claimed arrival
holds, the `OperationPending` refusal keeps its code and status and adds that
arrival's `operationId` and current `version` (JSON fields, or shown on the HTML
page), so they can recover, activate or resume. This happens only after
origin/CSRF, session, budget and the fresh code have passed; the claimed arrival is
found by a read by DID, and owner scoping is done by comparing the saved user and
then reading with the owner-filtered `readArrival`. It attaches to no other error, and
if the lookup itself fails the original refusal is what the caller sees. It returns
no arrival code or other secret, changes nothing in storage, and is `no-store`.
Another user's claimed arrival for that DID gets today's refusal with no ID.

| Route                     | Body (plus `csrf`)                      | Proof and result                                                                                     |
| ------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /incoming`           | optional `?operationId=`                | Verified session; secret-free state of the saved user's own arrival                                  |
| `POST /incoming/code`     | none                                    | Sends a sign-in code to the verified email on the `incoming-code` budget                             |
| `POST /incoming/prepare`  | `did`, `handle`, `otp`                  | Fresh code; C1 preparation response, arrival code shown once                                         |
| `POST /incoming/renew`    | `operationId`, `expectedVersion`, `otp` | Fresh code; `{operationId, version, arrivalCode, expiresAt}`                                         |
| `POST /incoming/cancel`   | `operationId`, `expectedVersion`, `otp` | Fresh code; an unclaimed preparation is deleted, a claimed arrival gives `OperationRecoveryRequired` |
| `POST /incoming/recover`  | `operationId`, `expectedVersion`, `otp` | Fresh code; replacement tracked credentials, revoking earlier families                               |
| `POST /incoming/activate` | `operationId`, `expectedVersion`, `otp` | Fresh code; the one guarded activation, `{state, operationId, version}`                              |
| `POST /incoming/resume`   | `operationId`                           | Saved user only; continues saved admitted steps, sends nothing new                                   |

Failures use the stable codes in C1: `InvalidRequest` 400 (shape, origin or CSRF),
`ArrivalProofRequired` 403, `AccountNotFound` 404 (unknown operation, another
user's operation and an already deleted preparation, identical), `ArrivalExpired`,
`OperationConflict`, `OperationPending`, `OperationRecoveryRequired`,
`OperationNoLongerPending`, `HandleNotAvailable`, `EmailNotAvailable` and
`IdentityConflict` 409, `RateLimitExceeded` 429. Statuses follow the
[C1 error table](#c1-wire-and-admission-contract-accepted).

Tool surfaces (no cookie, no CSRF), on the standard XRPC paths:

| Request                                        | Incoming when                                | Needs                                                                                                                    | Success                              |
| ---------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `POST com.atproto.identity.submitPlcOperation` | `Entryway-Arrival-Code` header               | Source JWT bound to that method, Entryway as audience, the arrival's DID; body `{operation}`                             | `{}` once canonical                  |
| `POST com.atproto.server.createAccount`        | `Entryway-Arrival-Code` header               | Source JWT bound to `createAccount`; body `handle` plus optional `did`, `email`, `inviteCode`, `password`, `recoveryKey` | Tracked credentials, `active: false` |
| `POST com.atproto.server.refreshSession`       | refresh token of a tracked unfinished family | The refresh credential                                                                                                   | Rotated credentials                  |
| `POST com.atproto.server.activateAccount`      | access token of a tracked arrival family     | The tracked access credential (also the stock PDS's forwarded call)                                                      | `{}`                                 |

A tool must send only those fields. The strict subset rejects `verificationCode`,
`verificationPhone` and `plcOp` with `InvalidRequest`. An invalid `recoveryKey` is
`InvalidRequest` 400 and an invalid `password` is `InvalidPassword` 400, both before
any effect. A replay must repeat `password` and `recoveryKey` exactly; a different
value or an omission is `OperationConflict`.

`refreshSession` and `activateAccount` now look up the credential's family before the
ordinary route (an ordinary refresh does that one lookup and no arrival read), and
fall through on `InvalidToken` or `ArrivalExpired`; this fall-through design is
decided. The lookup happens only after the
credential's signature is verified (expiry tolerated), so a genuine credential is
judged "tracked or not" before its expiry or revocation is judged. An ordinary
credential that is expired, revoked, replayed or untracked always reaches the
ordinary route, which alone decides its answer and any replay handling; the arrival
path writes nothing for it. While its arrival is unfinished, a tracked family that
is revoked or expired keeps the incoming `ExpiredToken` refusal, since the ordinary
route does not serve a pending account. On the default migration path, an expired or revoked family falls through
to ordinary activation. On the staged path, the exact access token that completed
activation can retrieve confirmation until it expires. Both paths check that the
local account is still active. After deactivation, ordinary activation handles the
request. With the header present these never fall through to hosted or managed movement, so
an invalid incoming credential is refused, not rerouted. Without it, and for any
token that is not a tracked arrival credential, the ordinary route runs unchanged;
a source service JWT is never offered to activation and cannot reach hosted
authority for a pending DID. Incoming `createAccount`
spends the ordinary `createAccount` per-IP budget (`create-ip`, 30 per ten minutes,
the same key and limit as ordinary `createAccount`) before admission, so retries
after `OperationRecoveryRequired` spend it. `submitPlcOperation` with the arrival
header is not rate limited. The method is fixed by the route, so an
unsupported method cannot reach admission. Identity-layer failures are
`InvalidPlcOperation` 400 and `IdentityConflict` 409 only for a definitive
refusal. A transient directory outage or a head change during observation is
`OperationRecoveryRequired` 409 and is never reported as an identity conflict. The
handoff observation runs before any dispatch marker is written, so the exact same
request is retried and succeeds once the directory answers; only an external attempt
that stays unresolved needs the
[operator recovery](shared-operations.md#supported-operator-recovery). A head that
moved past the saved predecessor before the handoff was submitted is the exception:
its refusal is raised after the marker and nothing releases it (a known defect, see
the [handoff](#2-source-authorized-authority-handoff)). For
`createAccount` before the destination move, a head race returns 409 and the exact
replay then succeeds, while a raw directory 503 there is 503 `RequestFailed`.

**Accepted by both developers.** Tool requests carry no
browser cookie, but admission and continuation resolve their owner from a browser
principal. The tool surfaces therefore select the arrival with the presented
current, unexpired arrival code, taking the saved user from the arrival and never
from an email or a request value; the DID is read from the credential's unverified
issuer only to look the code up. The code check comes first and permits only a read of
the arrival row. The feature's admission then verifies the method-bound source JWT
(same verifier, method, audience, DID and request digest) before it takes any
ownership lease, and then takes the claim itself, so a leaked code with an invalid
credential cannot contend for the arrival, record, sign or dispatch. The tool surface
never duplicates the claim transaction. Every failure to select an arrival, including
an unparsable credential, is the same `ArrivalExpired`. The resolution lives in
`select` in `tool-admission.ts`.

Retry semantics that follow from stored admissions (decided). An exact replay is the same body presented with the
current arrival code, with any credential: it is not re-verified and not re-admitted,
so it works after the identity has moved to the destination, when the source key no
longer verifies. It runs the saved continuation under the recorded claim: provisioning
for `createAccount` and the saved handoff dispatch for `submitPlcOperation`; once the
identity head has moved past the handoff, the handoff continuation reports it as saved
but not observed (`OperationRecoveryRequired`) rather than as `{}`. A
different body for an already admitted method is `OperationConflict`, and a new
admission always needs full source verification. A `createAccount` replay cannot mint
a second family once credentials were issued (`OperationConflict`); the saved user
recovers them with `/incoming/recover`, and a stalled continuation resumes with
`/incoming/resume`.

Pending guard. A pending arrival is a `provisioning` account whose DID has a claimed,
unfinished saved arrival; an unclaimed preparation is never pending and blocks
nothing for anyone, including another user's preparation for a DID that is hosted
later. The predicate and the reviewed action names live in
`src/accounts/pending-arrival.ts` and read saved arrival facts. Existing checks
refuse status, handle, deletion and PLC changes (`MigrationPending` 409), and ordinary
XRPC authentication, ordinary refresh and ordinary login refuse a `provisioning`
account (a refused refresh does not revoke the family). Browser email sign-in is
designed to succeed: it should create a session and then show the pending page rather
than settings or a reactivation prompt. The console, OAuth consent and signup pages show an
honest pending page. A single enforced guard is follow-up work; this is decided.

**Known defect:** today browser email sign-in of a pending account does not succeed.
`/auth/verify` answers 404 "Account not found" and commits no session, at `/login`
and in OAuth authorization, because `assertLoginEmail`
(`src/features/account-settings/security.mjs`) calls
`syncBoundAccountEmailVerification`, whose account lookup refuses `provisioning`
accounts. The OAuth consent guard for a pending account is therefore not reached
live. The public failure cases pin the observed page and assert the designed
behaviour as an expected failure.

Credential limits, stated plainly. Recovery revokes local families, but the stock PDS
accepts an access token already issued until it expires (five minutes). The browser
`recover` response contains credentials and is `no-store`. Nothing here deletes the
source account, and activation makes no claim about repository or blob completeness.

Decided by the owner: the refresh and activate fall-through design with its extra
arrival lookup, the extra browser surfaces (`/incoming/activate`, `/incoming/resume`,
`/incoming/code` and the `GET /incoming` status page), the optional `password` and
`recoveryKey` on `createAccount`, and sharing Entryway's existing per-IP signup and
`createAccount` limiters. No incoming-specific per-IP bucket exists.

## Contract qualification gates for implementers

These are delivery contracts for implementers, not implemented APIs. Where a contract
names a callable signature, no such callable exists in the repository yet; the owning
repository area must produce it. Where this guide says a behavior is qualified, that means a
bounded committed test observed the stated stock behavior. It does not mean Entryway
exposes, accepts or gates it.

Read each gate as a producer/consumer handoff. A contract becomes usable by
downstream code only when this section states both the exact call shape and the
failure behavior, and a maintainer accepts it per case. C1–C5 are **ACCEPTED**
design contracts; M1–M4 retain their existing meanings. The user accepted the C4
client-managed responsibility decision on 2026-11-11. Design acceptance does not
complete credentials, activation, public integration or qualification.

Source and destination versions stay distinct. The upstream facts here are
inspection of pinned PDS 0.6.0, and the standalone qualification source is the
separately pinned 0.5.34 image. No contract may treat the two as interchangeable.

### Owning repository areas

Contracts name owners by repository area. Storage and conditional persistence
(arrival, reservation, claim and binding writes) belong to `src/database`. Arrival
preparation, claim, creation, renewal, cancellation and readiness belong to
`src/features/external-migration`. Arrival-session issuance belongs to the external-migration feature, built on the
tracked-credential primitives in `src/oauth/legacy-credentials.mjs`. Outbound
destination requests use the concrete PDS client in `src/pds`. The pending guard is
consumed by several features, so it belongs in the shared `src/accounts` area and
reads its projection from `src/database`.
Routes and pages belong to the external-migration feature, assembled by the
composition root.

### Existing policy these contracts reuse

Contracts below cite existing repository policy rather than inventing limits. A
consumer must use these named producers, not restate the numbers.

| Policy                                                            | Existing producer                                                                             | Limit                                                                                                      |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Destination OTP proof                                             | `src/authentication/better-auth.mjs:22-27`                                                    | Eight digits, 600-second code lifetime, five attempts, digest-only storage                                 |
| Extra challenge proof and budget                                  | `src/accounts/challenges.mjs:22-29,36-45`                                                     | Default five requests per 600-second bucket per purpose and subject; code digest expires after 600 seconds |
| Login rate limit                                                  | `src/features/email-login/xrpc-routes.mjs:28`                                                 | 60 requests per IP                                                                                         |
| Signup and create rate limits                                     | the `signup-ip:` and `create-ip:` keys in `src/features/account-registration/xrpc-routes.mjs` | 30 requests per IP each                                                                                    |
| Inbound reservation route limit (not used by arrival preparation) | `src/plc/xrpc-routes.mjs:7`                                                                   | 30 requests per IP                                                                                         |
| Password-reset rate limit                                         | `src/features/account-recovery/xrpc-routes.mjs:7`                                             | 30 requests per IP                                                                                         |
| Pending-operation block                                           | `assertNoMigration` in `src/accounts/primitives.mjs`                                          | 409 `MigrationPending` while any migration is not complete                                                 |

The accepted 24-hour arrival code lifetime is the lifetime of an unclaimed
preparation's code. It does not bound a claimed arrival. It is not an OTP freshness window and does not extend any proof above.

### C1 wire and admission contract (ACCEPTED)

Owner: `src/features/external-migration` prepares and manages the arrival lifecycle
and owns its routes. Consumers: the browser pages and the migration tool through the
standard XRPC bodies.

Implemented Entryway-only POST surfaces. These are Entryway extensions, not AT Protocol
methods. They never accept or export browser cookies on behalf of a tool.

| Path                | Request body                     | Response                                                                                                                     |
| ------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/incoming/prepare` | `{did, handle}`                  | `{operationId, version, arrivalCode, expiresAt, entrywayDid, sourceEndpoint, destinationEndpoint, expectedPlcHead, handoff}` |
| `/incoming/renew`   | `{operationId, expectedVersion}` | `{operationId, version, arrivalCode, expiresAt}`                                                                             |
| `/incoming/cancel`  | `{operationId, expectedVersion}` | `{operationId, version, state}`                                                                                              |
| `/incoming/recover` | `{operationId, expectedVersion}` | Standard tracked credential fields, only after C3 prerequisites                                                              |

Authentication per surface:

- All four require a normalized verified browser principal. `prepare` additionally
  requires a fresh destination OTP proof and CSRF protection. `prepare` is
  non-exclusive: it records an unclaimed arrival for the verified user and takes no
  claim on the DID and no reservation of a key, handle, email or invitation.
- `prepare` derives the saved user and email from that verified proof. The body never
  supplies an email or a user.
- `renew`, `cancel` and `recover` select only the saved arrival bound to that user. A
  different user receives the same not-found shape as an unknown operation, so the
  response cannot confirm that another user's operation exists.
- `recover` is refused until C3 prerequisites hold. Before cutover it must not accept
  source authority as a substitute for the saved binding.

Secret response handling. `arrivalCode` is returned once to the browser and only its
hash is stored. Secret responses set `Cache-Control: no-store` and are excluded from
logs, URLs, metric labels and error messages. Renewal issues a new code and
generation and invalidates the previous code for authentication; the previous code
must fail with the expired error rather than a distinct replay signal.

A lost preparation response leaves the caller holding nothing usable, because the
saved hash cannot reproduce the code. Before a handoff is admitted, recovery is to
`prepare` again or to `renew` from a fresh destination proof, which issues a new code
and generation for the same arrival and invalidates the previous code. An expired
unclaimed preparation gives `ArrivalExpired`; prepare again. After handoff admission,
renewal remains available and gives `OperationRecoveryRequired` only while the
reservation is uncertain.
Renewal is allowed in the provisioned-but-unbound state, where it issues a code valid
for exact replay of the already accepted `createAccount`, which resumes the saved
provisioning without a source credential; it never authorizes a new admission. Once the arrival is bound, the caller resumes through `recover` from
C3 instead.

Errors. Each code is stable and mapped explicitly, and no message carries a secret.

| Condition                                                                                    | Error code                  | HTTP status |
| -------------------------------------------------------------------------------------------- | --------------------------- | ----------- |
| Body fails schema                                                                            | `InvalidRequest`            | 400         |
| Missing or stale OTP proof                                                                   | `ArrivalProofRequired`      | 403         |
| Unknown arrival or verified principal does not own it                                        | `AccountNotFound`           | 404         |
| Saved arrival is no longer actionable, or the arrival code is superseded, unknown or expired | `ArrivalExpired`            | 409         |
| `expectedVersion` differs from the saved version                                             | `OperationConflict`         | 409         |
| Concurrent claimed work for the DID, at `prepare` or at handoff admission                    | `OperationPending`          | 409         |
| Per-IP or per-subject budget exhausted                                                       | `RateLimitExceeded`         | 429         |
| Arrival is claimed (`cancel`) or its reservation is uncertain (`renew`)                      | `OperationRecoveryRequired` | 409         |
| `prepare`: DID is hosted or bound                                                            | `IdentityConflict`          | 409         |
| `prepare`: handle is hosted by an account or reserved                                        | `HandleNotAvailable`        | 409         |
| `prepare`: email is not available                                                            | `EmailNotAvailable`         | 409         |
| Handoff admission: handle taken since preparation                                            | `HandleNotAvailable`        | 409         |
| Handoff admission: email taken since preparation                                             | `EmailNotAvailable`         | 409         |
| Handoff admission: DID became hosted or bound                                                | `IdentityConflict`          | 409         |
| Handoff or creation admission: the source service JWT fails verification, including expiry   | `AccountMismatch`           | 403         |

Handoff admission takes the DID claim only after the source JWT verifies, so
`OperationPending` at that site requires DID authority.

Replay. A repeat `prepare` by the same verified user replaces that user's unclaimed
preparation with a new `operationId` and code; the old code fails as `ArrivalExpired`.
If the user or any other user has a claimed arrival for the DID, `prepare` gives
`OperationPending`. Another user's unclaimed preparation does not block. A lost
`prepare` response is recovered by preparing again.

`cancel` releases an unclaimed preparation by deleting it, since no remote
obligation exists before the claim; a repeat finds nothing and returns
`AccountNotFound`. After handoff admission `cancel` returns
`OperationRecoveryRequired` with the arrival still saved. A claimed arrival is
resolved by completion or the operator recovery in
[shared operations](shared-operations.md#supported-operator-recovery), not by
cancellation.

Standard XRPC bodies keep their shapes. The client sends the arrival code in the
`Entryway-Arrival-Code` header at `com.atproto.identity.submitPlcOperation` and
`com.atproto.server.createAccount`. The arrival code never substitutes for
`inviteCode`, and invitation policy is unchanged.

Callables. The external-migration feature owns all four:

```text
prepareArrival(principal, proof, {did, handle}) -> prepared arrival
renewArrival(principal, proof, {operationId, expectedVersion}) -> renewed arrival
cancelArrival(principal, proof, {operationId, expectedVersion})
  -> cancelled (unclaimed) or reconciliation-required (claimed)
recoverArrival(principal, proof, {operationId, expectedVersion})
  -> standard tracked credential fields
```

Implemented behavior of the first two lifecycle callables, both taking
`(request, otp, {operationId, expectedVersion})`. Each validates the body after the
origin/CSRF check, the session check and the presence of an OTP, but before the OTP is
verified, so a malformed body spends neither code nor budget. It then re-verifies a
fresh destination OTP and spends the existing challenge budget under `incoming-renew`
or `incoming-cancel`.

Renewal of an unclaimed preparation calls storage `rotateArrivalCode` directly and
takes no lease, because the preparation holds no claim. Renewal of a claimed arrival
resumes the arrival's recorded claim operation. A request that loses a race with a
finished claim maps to `ArrivalExpired`. An expired, cancelled or deleted
preparation gives `ArrivalExpired` or `AccountNotFound` as in C1. Renewal is also
refused with `OperationRecoveryRequired` while the saved allocation is uncertain and
with `ArrivalExpired` once the arrival is bound. Admissions already recorded survive
renewal.

Cancellation is one storage call and takes no lease and no PLC read: an unclaimed
preparation is deleted, a claimed arrival gives `OperationRecoveryRequired`, and a
repeated cancel finds nothing and gives `AccountNotFound`.

Admission checks the presented code before any request comparison: it must be the
current, unexpired code for the arrival. A superseded, unknown or expired code fails
with `ArrivalExpired` whether or not an admission exists for that body, and neither
consumes the code nor advances the arrival version. A new admission needs the
current code. An already accepted admission is compared under the code generation it
was recorded with. An exact replay with the current code, including a renewed one,
does not verify the source credential and does not admit again: after the identity
moves the source key no longer verifies. It runs the saved continuation under the
recorded claim, which is the saved creation for `createAccount` and the saved
handoff dispatch for `submitPlcOperation`. Any other body for that method is
`OperationConflict`, and every new admission still needs full source verification.
Continuations do not re-verify the request digest or any credential. They check the owner, DID, method and that the recorded code
generation is at least 1 and no greater than the current one, then dispatch only
saved or freshly journaled signed facts. Renewal never reserves, signs, dispatches or
releases anything.

Accepted decision (proof and budget): renewal and cancellation each require a fresh
destination OTP and spend their own existing-limit buckets, `incoming-renew` and
`incoming-cancel`.

Accepted decision M1 (budgets). Arrival wiring reuses the existing limits in
[existing policy](#existing-policy-these-contracts-reuse) and adds no new numeric
budget. Preparation and renewal use the existing challenge producer in
`src/accounts/challenges.mjs:22-29`, which is five requests per 600-second bucket per
purpose and subject. A consumer must call that producer rather than restate or retune
these numbers. The 30-per-IP limit in `src/plc/xrpc-routes.mjs:7` guards Entryway's
own inbound `server.reserveSigningKey` route, which arrival preparation never calls,
so it is not the arrival budget. Claim-time exclusivity is bounded by source DID
authority, not by a request budget.

### C2 persisted arrival contract (ACCEPTED)

Owner: `src/features/external-migration` produces the reservation result and
`src/database` owns conditional persistence. Consumers: destination creation
signing and readiness, both in the external-migration feature. Both consume the
immutable tuple defined in [destination creation](#3-destination-creation-and-identity-cutover).

The allocation intent and reservation run in the creation continuation, under the
arrival's claim, after the canonical handoff is observed and before the destination
move is signed. Preparation persists no intent and calls no PDS.

The optional `recoveryKey` is saved on the arrival row (`recovery_key`, null when
absent) by the same transaction that records the creation admission, so the signed
move, its saved-move comparison and the activation check all use one custody list:
the recovery key first, then the approved list. Storage refuses a signed
destination move whose rotation keys differ from that list.

Required persistence order. Intent is durable before any network call, and the
validated result is durable against that same tuple:

1. Persist allocation intent: operation/arrival ID, incoming DID, selected PDS ID and
   endpoint, saved verified user ID and email.
2. The feature dispatches the unauthenticated `reserveSigningKey` request with the
   claimed DID through `ownership.dispatch` (its `observe` is `replay-safe`) and
   validates a public `did:key`.
3. For a non-staged arrival, dispatch `reserveKemKey` for the same DID with the
   same authorization as step 2 (step `incoming-kem-reservation`, `replay-safe`).
   The destination's reserved public `#atproto_kem` key is a `did:key`.
   "Reports none" is a definite not-implemented answer only: an XRPC
   `MethodNotImplemented` code, HTTP 501, HTTP 404 for the unknown method, or
   HTTP 400 `InvalidRequest` whose message is exactly
   `No service configured for com.atproto.server.reserveKemKey` (the 0.5.x
   catch-all's pre-auth answer; a 0.5.x host with an app view answers 401, which
   fails closed). It
   persists `kemKey` as absent and the move names no KEM key. Every other outcome,
   including a 200 reply whose `kemKey` is null, missing or not a `did:key`, fails
   closed with `AccountUnavailable` (502) before any move is signed or account
   created. A staged arrival reserves none; its key is read from
   `getRecommendedDidCredentials` when the staged move is validated.
4. Persist the validated public keys against the same operation, DID and PDS.
   `signingKey` and the optional `kemKey` are written by the same conditional
   update in the existing transaction, so they share one reservation record; a
   differing saved `kemKey` is recorded as reconciliation-required
   (`saved-key-differs`), never overwritten. The move names the saved `kemKey`
   or none and never the previous host's `#atproto_kem` key.

Callables, all owned by `src/database`. Each returns a new version or a stable
outcome, and none overwrites an already-saved tuple member.

```text
claimArrival(tx, owner, expectedVersion, {operationId, did})
recordAllocationIntent(tx, owner, expectedVersion, {operationId, did, pdsId, endpoint})
recordReservationResult(tx, owner, expectedVersion, {operationId, did, pdsId, endpoint, signingKey, kemKey?})
retainUncertainAttempt(tx, owner, expectedVersion, attemptBinding)
recordSignedOperation(tx, owner, expectedVersion, {operationId, did, kind, operation, cid})
```

`recordSignedOperation` journals a signed public PLC operation before it is
dispatched, where `kind` is `handoff` or `destination-move`. The CID must match the
normalized operation bytes, a destination move cannot be recorded before its
handoff, and private key material is rejected. Repeating the same operation and CID
for a kind is idempotent and does not advance the version; a different operation or
CID for that kind is a conflict. A caller holding the pre-record version may receive
`already-settled`, so it must not treat that version as a fresh baseline. The
retained bytes carry the operation signature, and the stored CID is computed over
those signed bytes, so it matches the value the PLC directory reports as the head.

Binding rules these calls must enforce:

- The tuple `{operationId, did, pdsId, endpoint}` is immutable after intent. A
  mismatched DID, PDS or host is a conflict and must not overwrite it.
- An already-saved `signingKey` cannot change. A second reservation returning a
  different key is not an update. In the same fenced transaction it records the
  reservation as uncertain (`saved-key-differs`) with an attempt row, and later steps
  refuse with `OperationRecoveryRequired`.
- `claimArrival` sets the arrival's claim operation and DID in one transaction with
  the destination checks, and an exact retry by the same owner is already settled.
  Other callables run under the arrival's recorded claim operation and the expected
  version. A stale owner, attempt or fence returns a stable conflict and writes
  nothing.

Prohibitions the implementation must preserve:

- No network call belongs inside a database transaction. Intent and result are
  separate fenced transactions around the external call.
- Reconciliation may not race a live or possibly delayed reservation. Sequential
  same-DID retry asserted by the committed contract test is not concurrency fencing.
- Do not switch placement, reallocate blindly after creation, or treat a new public
  key as proof that the earlier allocation was unapplied.

Existing seams to extend rather than replace: the checkpoint and external-ready
assertions in `src/accounts/operation-ownership.ts` (`store.checkpoint`,
`store.assertExternalReady`, `store.assertActive`) and its validated
`signingKeyResult` projection. The working producer pattern is
`reserveTargetRepositoryKey` in `src/pds/migration-client.ts`, which journals
step `external-target-key` with intent `{did}` and projects only the validated public
key. Its `observe` reports `replay-safe` for an isolated and drained allocation and
never claims that the earlier allocation was unapplied.

Reconciliation after response loss. The same-DID, same-PDS case is the only supported
path: the current operation owner re-reads the saved attempt, and an isolated and
drained allocation may allocate again. Any uncertain or divergent result retains
`OperationRecoveryRequired` until the operator recovery in
[shared operations](shared-operations.md#supported-operator-recovery) applies.

Accepted decision M2 (retry). Existing operator isolation and drain evidence is
sufficient for an arrival reservation. Automatic retry is permitted only for the
worker that still owns the live operation and whose fence is current, and only after
it has re-read the saved attempt and confirmed that no other dispatch is in flight.
Every other case retains `OperationRecoveryRequired`. A worker may not retry after
lease expiry, after losing ownership, or on behalf of another worker, and no caller
may promote the sequential same-DID observation into a concurrency guarantee.

### C3 lifecycle and credential contract (ACCEPTED)

Owner: `src/database` owns the atomic association, binding, claims and checkpoint
writes. The external-migration feature and the composition root consume the
projection, guard and credential interfaces below.

Order: create active, observe deactivation, atomically bind as pending, then issue
tracked credentials. Pending is an operation condition, not an account class. It is
derived from the current operation and never stored as a permanent imported-account
category. Account status values remain `provisioning`, `active`, `deactivated` and
`deleted` as enforced at `src/accounts/rules.ts:19-39`; no new status value is added.

Pending projection. `hasPendingExternalMigration` in
`src/database/drizzle/account-storage.ts` is true while any migration reservation or
claimed incoming arrival is not complete. The projection and guards read claimed arrivals only: an unclaimed
preparation never makes a DID, handle or email pending or unavailable. The proposed
richer projection is owned by `src/database`:

```text
readArrivalAccess(did) -> {operationId, version, did, userId, pdsId, provisioned,
                           deactivationObserved, bound, complete, unresolvedAttempt}
```

Every field derives from saved records. `complete` is true only when the activation
checkpoint is complete and is never inferred from account status alone.

Shared guard. Proposed predicate, owned by the shared `src/accounts` area
over the `src/database` projection:

```text
requireArrivalAction(projection, action) -> allowed, or a stable refusal
```

It must reject ordinary OAuth authorization, account management and unguarded
activation while an arrival is pending, and it must not block read-only diagnosis.
The existing partial precedent is `assertNoMigration` in
`src/accounts/primitives.mjs`, consumed by handle change
(`src/features/handle-change/change-handle.ts:73,127`), account deletion
(`src/features/account-deletion/delete-account.mjs:16`) and account status change
(`src/features/account-settings/change-status.mjs:16`). It is not applied to OAuth
authorization today.

Activation must invoke the same readiness operation on every path: the browser
action, the Entryway XRPC route and the stock backend callback. The current Entryway
route at `src/features/account-settings/xrpc-routes.mjs:29-48` calls
`accounts.setStatus` and does not run arrival readiness.

Stock backend behavior the guard must account for, from the pinned 0.6.0 inspection.
Package-relative paths below are under
`node_modules/@atproto/pds/dist/api/com/atproto/`:

- Stock activation delegates to Entryway when configured. The installed
  `@atproto/pds` `server/activateAccount.js:14-24` forwards the Entryway passthrough
  headers and performs no local activation, so delegation inherits Entryway's
  readiness gate rather than bypassing it.
- Stock import and blob upload check takedown, not deactivation. The installed
  `repo/importRepo.js:65-67` uses `checkTakedown: true` with the `ACCESS_FULL` access
  scope, and `repo/uploadBlob.js` uses `checkTakedown: true` through
  `authorizationOrUserServiceAuth`. Neither sets `checkDeactivated`, so a deactivated
  destination stays writable to a valid backend bearer, which is intentional for
  transfer.
- A standard backend bearer is not a migration-only credential. Access tokens use
  the backend audience with stock PDS scope (`com.atproto.access` and app-password
  scopes) as issued by the token issuing code in `src/oauth/legacy-credentials.mjs`. There is no
  universal migration-only permission, and this contract must not promise one.

Credential interfaces. Proposed extensions of the tracked legacy credentials in
`src/oauth/legacy-credentials.mjs`, owned by the external-migration feature, built on the
existing primitives:

```text
issueArrivalSession(owner, expectedVersion, arrivalId)
refreshArrivalSession(refreshCredential)
recoverArrivalSession(principal, freshProof, arrivalId, expectedVersion)
```

Rules: no issuance before observed provisioning, observed deactivation and saved-user
binding. Token return follows the committed association and never precedes it.
Existing refresh replay and revocation semantics remain: a replayed refresh
invalidates the family (`invalidateFamily(…, "refresh-replayed")` in
`src/oauth/legacy-credentials.mjs`), and a family bound to another PDS DID is
rejected there (the `pdsDid` audience check and the `currentAccount` check),
without revoking that family.
After cutover, recovery does not require a source-key JWT, and no contract may
require one.

Saved-user recovery after cutover is distinct from source JWT authorization before
it. Recovery uses the saved verified user binding and never an email match alone.

Accepted decision M3 (recovery families). `recoverArrivalSession` revokes every prior
refresh family for that arrival in the same committed association that issues the new
one. Earlier families cannot be refreshed afterwards. Revoking local family state
does not revoke stateless stock-PDS access tokens already issued, so already-issued
access tokens remain usable until they expire. Entryway must state that gap wherever
it describes recovery rather than implying full revocation.

The destination permission and callback runtime proof also remains unrun; authoring
the guard contract does not qualify it.

### C4 client-managed migration contract (ACCEPTED)

Accepted user decision, 2026-11-11: adopt the Rust-like client-managed responsibility
contract. This explicitly replaces the former requirement for Entryway to certify
an agreed final source snapshot, exhaustive record/blob inventories and a global
verification-to-activation mutation barrier. It does not establish that the old
stronger guarantee was met. Implementation and runtime qualification are pending.

The client/tool exports and imports, transfers records and blobs, checks its chosen
transferred state and chooses when to request activation. Concurrent or later source
writes and unavailable blobs may be absent from that transfer. Counts, a zero
missing-blob result or a client completion flag are diagnostics/intent only, not
independent proof or a replacement for source ownership and identity authorization.
No historical final-source attestation or source-admin freeze is a prerequisite.

Entryway retains C1/C3 activation permissions and the identity, canonical PLC,
endpoint, reserved-key, rotation-custody, handle, placement, saved-user binding,
backend-state and current durable-owner checks described in
[activation](#6-readiness-checks-and-activation). All pending activation paths share
that gate. C5 journals, idempotent continuation, lost-response uncertainty and
isolation/drain recovery are unchanged; client-managed data does not excuse unsafe
external writes. Source deactivation is the client's action after confirmed
destination activation, never automatic deletion.

Owners: this policy and its stock-mechanism qualification are maintained in
`docs/` and the contract tests; `src/database` supplies the durable
arrival, projection and attempt APIs; `src/features/external-migration` supplies the
preparation, admission and continuation flow, and must integrate tracked
credentials and guarded activation and mount and qualify the public consumers. This
decision adds no wire field, namespace, fictional source-attestation producer or
optional future evidence schema. Any missing concrete activation adapter contract
must be declared by its owner before implementation.

Qualification limits. The committed contract test
(`tests/contracts/incoming-public-mechanisms.test.mjs`) asserts the following stock
source and inactive destination behaviors within its explicit byte and phase
budgets. Its offline cases cover only the managed request boundary and phase
budgets; its live cases need a managed sandbox. Neither is a full migration
qualification:

- Source CAR exports verify against the observed repository key, including a
  nonempty snapshot. Two export requests are started before a write is dispatched,
  which shows request ordering only and does not establish server-side overlap. The
  case asserts a CAR size limit and per-phase budgets. The withheld final client
  byte belongs to the separate destination import case below, not source export.
- Source snapshot capture, signature verification and record inventory comparison are
  asserted only within those budgets for that snapshot.
- Inactive destination: an Entryway-hosted inactive destination accepts a streamed
  import and destination readback, within the observed limits. Withholding the final
  client byte does not establish server receipt of the prefix or universal finality.
- Reservation: sequential same-DID retry and placement isolation only.

Limitations of those observations: blob retention across pages, pagination of a mutable
missing-blob set, a consistent export under concurrent writes, and any write barrier
between verification and activation. The stock export reads one root and then pages
blocks (`sql-repo-reader.js` under `node_modules/@atproto/pds/dist/actor-store/repo/`), so
a read is not a consistent snapshot under writes, and the missing-blob set can change
between pages. A callback guard alone does not fence an in-flight import or write.

These remain limitations, not blockers requiring the abandoned certification
mechanism. They do not change the client's responsibility for its chosen transfer.

Release qualification still needs a full supported public client journey on stock
PDS: records and blobs, valid empty/blob-free repositories, integrity assertions for
the chosen transferred state, activation authorization across every entrypoint and
bounded interrupted/lost-response recovery. Sample assertions demonstrate those
scenarios; they do not certify all source data or all concurrent writes. The
repository's own public client covers records and blobs, the four repository
shapes (by hand; the per-PR job runs the blob-bearing shape), the integrity assertions, a lost `createAccount` response and a restart
between admitted steps ([testing](testing.md#incoming-migration-targets)).
Activation authorization across every entrypoint and an interruption during
provisioning remain outstanding, and no unmodified existing tool has been shown to
complete the journey.

Only the responsibility contract is adopted from Rust. Entryway's accepted early
PLC cutover, create-active then pause, pending-backend guards and recovery ordering
remain unchanged. No Rust autoactivation timer, custom session-revocation endpoint,
forwarding proxy, lost-blob waiver, PDS fork or new wizard policy is adopted.

### C5 dispatch and recovery contract (ACCEPTED)

Owner: `src/database` and the external-migration feature share one owner/fence and
observation contract. The only callable seam today is the generic `dispatch` in
`src/accounts/operation-ownership.ts`, consumed as `ownership.dispatch` by the
migration client above and by the `ownership.dispatch` call in
`src/accounts/primitives.mjs`.

Owner value. The owner is the arrival's claim operation. Every physical write
transaction checks it with the lease and expected version:

```text
owner = {operationId, workerId, executionAttemptId, fence}
```

Callables:

```text
beginExternalAttempt(tx, owner, expectedVersion, {target, method, publicIntent}) -> attemptId
recordExternalObservation(tx, owner, expectedVersion, {attemptId, outcome, evidence})
reconcileAcceptedOperation(owner, {operationId, requestDigest}) -> exact saved facts
```

These callables extend the existing `ownership.dispatch` seam rather than creating a
second dispatch path, and the owning areas reconcile its `beginExternal` and
`acknowledgeExternal` store calls instead of duplicating them.

Rules:

- `beginExternalAttempt` returns an immutable attempt ID. The persisted descriptor is
  step, target, method and public intent digest only. It never stores credentials,
  proof codes or raw response bodies, matching `ExternalAttemptInput` at
  `src/database/operation-ownership.port.ts:27-32`.
- `recordExternalObservation` accepts typed public evidence only. Outcomes distinguish
  acknowledged, definitively rejected, uncertain and divergent. A status match does
  not drain an earlier request.
- `reconcileAcceptedOperation` resumes the exact saved facts. It never signs or sends
  a new operation, and a changed request digest is a conflict.
- Caller authorization is separate from continuation. Exact durable accepted replay
  after JWT expiry or key cutover is continuation, not fresh authorization. A lost
  credential uses saved-user recovery from C3.

Admission order. Handoff admission runs verify; then claim, record and checkpoint
in one transaction; then dispatch. See
[handoff](#2-source-authorized-authority-handoff).

Uncertainty and recovery. Any interruption after the dispatch marker requires
dispatch-source isolation and drain, which is why lease expiry alone may not permit a
new remote write. The existing operator path is
[shared operations](shared-operations.md#supported-operator-recovery): trusted
isolation and drain attestations, an `observe` to `retry-if-safe` upgrade, and a fresh
fenced execution that observes remote state before acknowledging. It is a candidate
reuse for public arrival, not automatic coverage.

Activation receipts. When the destination acknowledged activation but Entryway did
not observe the active state (for example the local commit failed and the backend was
paused again before the retry), the ownership store can approve that acknowledged but
unobserved receipt (`pendingExternal` reports it and `approveRecovery` accepts it)
once no worker holds the lease. The same isolation and drain attestations apply. The
`POST /_operations/status` accepts the `arrival:<did>` resource, so an operator sees the receipt over
HTTP with the Entryway administrator credential. Recovery takes no resource: it
approves the attempt IDs that status reports. A first approval may be `observe` or `retry-if-safe`, and
`observe` may later be upgraded to `retry-if-safe`. `observe` lets the next retry
complete only if the backend is observed active for this DID and handle, without
resending. `retry-if-safe` also lets it resend, only if the backend is observed
paused; the replaced receipt's association settles with the new one. Only activation
receipts have this approval; every other acknowledged receipt is final. Without
approval the arrival retains `OperationRecoveryRequired`.

Cancellation safe point. Cancellation is safe exactly while the arrival is
unclaimed, because no allocation intent, remote reservation or admitted handoff exists. Once a
handoff is admitted the arrival is claimed and stays pending for reconciliation, and
cancellation gives `OperationRecoveryRequired`. Once publication is possible,
observed or uncertain, custody and admission are retained.

Partial outcomes. A partial PLC publication with an absent backend stays pending
unless an explicitly reviewed repair applies; the managed migration exact-head repair
must not be extrapolated to public arrival. Activation response loss retains its
attempt until exact completion or drain evidence permits reconciliation, or until
operator approval of the activation receipt described above.

Accepted decision M4 (repair permission). The affected user may resume the exact
accepted operation at any time, through exact `createAccount` replay with a
renewed code where needed; the replay needs no source credential, never creates new
authority and always continues from the saved signed facts. An operator may additionally reconcile a
partial outcome, but only with canonical observation evidence recorded for that
attempt. Lease expiry alone authorizes no repair and permits no new remote write, and
no automatic repair exists. A repair whose evidence is missing, uncertain or
divergent retains `OperationRecoveryRequired`.

## Related documentation

- [Data custody](data-custody.md): identity, key roles and atomic authority boundaries.
- [Shared operations](shared-operations.md): ownership and uncertain-write recovery.
- [Testing](testing.md): sandbox execution rules.
- [Migration and custody matrix](https://linear.app/hypercerts/document/migration-and-custody-matrix-b0c0d263da7c): maintained acceptance criteria and evidence.
- [Account specification](https://atproto.com/specs/account), [migration guide](https://atproto.com/guides/account-migration) and [XRPC specification](https://atproto.com/specs/xrpc): protocol references. The guide's usual ordering does not describe this backend's Entryway provisioning mode.
