# Database configuration and contracts

Entryway uses Drizzle ORM and Drizzle Kit `1.0.0-rc.4`, `pg` `8.16.3`, and
Better Auth `1.7.3`. Existing account password and app-password APIs remain active.

| Setting            | Values and behavior                                            |
| ------------------ | -------------------------------------------------------------- |
| `DATABASE_BACKEND` | `sqlite` (default), or `postgresql`                            |
| `DEPLOYMENT_MODE`  | `single-node` (default), or `multi-node`                       |
| `DATABASE_URL`     | Required PostgreSQL URL for `postgresql`; forbidden for SQLite |
| `STATE_DIRECTORY`  | SQLite authority location; defaults to `/data`                 |

Single-node mode accepts either backend. Multi-node mode requires PostgreSQL;
SQLite plus multi-node fails with `InvalidDatabaseConfiguration` before startup.
Configuration errors exclude the supplied URL. Accepting the PostgreSQL multi-node
configuration is not evidence of replica failover or of operation lease behavior.
Those contracts have separate acceptance gates. [Shared operation ownership](shared-operations.md)
documents durable admissions, attempt fences, integrated account/PDS workflows,
operator-verified recovery, mail attempts and authentication ordering.
[Deployment lifecycle and profiles](deployment-profiles.md) define bounded
database probing, request/worker drain and replica checks. Placement is
implemented: new accounts go to enabled, healthy, trusted hosts by configured order
then host id (see [activating a fresh registry authority](#activating-a-fresh-registry-authority)
and the lifecycle paragraph under [health incident notifications](#health-incident-notifications)).

## Staging a PDS configuration

For operators preparing a host, staging records its configuration and credentials
without associating it or making it eligible for placement. A fresh authority
supports explicit operator-attested association for an empty stock PDS. Inbound pairing
remains unobserved. Stage requires a supported `did:plc` or `did:web` service identity and HTTPS public and internal URLs. An associated host is not restaged; change it with a successor revision as described in [Changing an associated host](#changing-an-associated-host). For the stock PDS profile, the public URL must be an HTTPS origin with no path. Entryway uses the canonical URL for transport and OAuth resources and its origin without a trailing slash as the exact PLC service endpoint required by the reference PDS. A staged host nominated by a root URL is identified the same way, by its origin; a staged host nominated with a path keeps that exact URL. Previously saved offers and signed operations keep their recorded endpoint.

Mount a protected JSON keyring on every Entryway node and set
`PDS_REGISTRY_KEYRING_FILE` to its path before starting the nodes. The file must
be a regular file, accessible to the service and unreadable and unwritable by
group and others; symlinks to a protected mount are supported. Its format is
`{"activeKeyId":"key-2026","keys":{"key-2026":"<base64-encoded-32-byte-key>"}}`.
Supply keys through your secret manager. Retain every referenced encryption and
request-replay key on every node, including after changing the active key;
startup refuses to serve if a stored reference is unavailable. To change the active
key and retire an old one, follow [Rotating the registry keyring](#rotating-the-registry-keyring).
In the container image, `PDS_REGISTRY_KEYRING` takes the file contents instead;
see [Deploying Entryway](deployment.md).

Use the global Entryway administrator password in a protected file with mode
`0600`. Prepare a second protected file containing the stage request as JSON:

```json
{
  "host": {
    "hostId": "pds-new",
    "serviceDid": "did:web:pds.example.org",
    "publicUrl": "https://pds.example.org",
    "internalUrl": "https://pds.internal.example.org",
    "order": 10,
    "stagedIncomingMigration": false
  },
  "credentials": {
    "outboundPassword": "<PDS-admin-password>",
    "inboundToken": "<32-random-bytes-as-unpadded-base64url>"
  },
  "expectedRevision": 0,
  "idempotencyKey": "<unique-request-id>"
}
```

Generate the inbound token securely and deliver it to the PDS operator through a
protected channel. The global password, existing host administrator credentials,
and the two new credential values must be distinct. Stage and inspect using a
verified HTTPS origin; the CLI reads secrets from the files, never arguments:

```sh
node scripts/pds-registry.mjs stage --url https://entryway.example.org --auth-file /secure/admin --request-file /secure/stage.json
node scripts/pds-registry.mjs status --url https://entryway.example.org --auth-file /secure/admin
node scripts/pds-registry.mjs list --url https://entryway.example.org --auth-file /secure/admin
```

To run an outbound check, mount a second protected JSON file on every node and
set `PDS_REGISTRY_TARGETS_FILE` to its path. Map each exact HTTPS origin to a
nonempty ordered list of approved IP addresses, for example
`{"https://pds.example.org":["192.0.2.10"],"https://pds.internal.example.org":["192.0.2.11"]}`.
The file has the same protection requirements as the keyring. The check dials
the first approved address for each origin, verifies the URL hostname against the
TLS certificate, and does not follow redirects or fall back to DNS. Configure
an explicit PEM CA bundle and set `PDS_REGISTRY_CA_FILE` to its path. Entryway
uses that bundle for these checks instead of ambient system roots. The target
file, CA bundle and fixed verification settings form a fingerprint; changing
that policy makes old receipts unusable. Before changing a host's verifier policy,
inspect the database generation and this node's intended fingerprint, then
explicitly transition it using the displayed values:

```sh
node scripts/pds-registry.mjs policy-status --url https://entryway.example.org --auth-file /secure/admin --host pds-new
node scripts/pds-registry.mjs policy --url https://entryway.example.org --auth-file /secure/admin --host pds-new --revision 1 --expected-generation <current-generation> --fingerprint <intended-fingerprint>
```

The first check initializes generation 1. A changed verifier policy, or a restaged
host that is not yet associated, requires an explicit transition. A successor of an
associated host is checked under the serving revision's policy without a transition.
Each transition invalidates pending and
previous checks, including when returning to an older fingerprint. In the
container image, `PDS_REGISTRY_TARGETS` and `PDS_REGISTRY_CA` take the file
contents instead; see [Deploying Entryway](deployment.md).

Export the public Entryway trust settings for the PDS operator, then check the
exact staged revision after the operator applies them and restarts the PDS:

```sh
node scripts/pds-registry.mjs trust --url https://entryway.example.org --auth-file /secure/admin
node scripts/pds-registry.mjs check --url https://entryway.example.org --auth-file /secure/admin --host pds-new --revision 1
```

The staged revision binds a public manifest fingerprint to both endpoints, the
trust settings, capability claim and credential versions. An absent
`stagedIncomingMigration` defaults to false. A true value is only an untrusted
candidate claim and does not establish staged-migration support.

The check verifies the service DID and OAuth protected-resource identifier and
issuer at both public and internal URLs. Only if those checks pass does Entryway
call the stock PDS's `com.atproto.admin.getAccountInfos` with the outbound admin
credential stored for that host revision. This authenticated Entryway-to-PDS
read is the required callback check for unchanged stock PDS. It neither sends
nor proves receipt of a PDS-to-Entryway callback.

The check records its direction, generation, receipt ID, manifest fingerprint
and verifier policy for that revision, and returns nonzero on failure. Receipts
expire ten minutes after the check starts. A new check immediately invalidates
the previous result and supersedes an in-flight attempt; a late result cannot
replace it. The empty-stock association procedure consumes this evidence.

### Associating an empty stock PDS

In a fresh authority, use `show --host pds-new` with the
same URL and admin file to inspect the host DID, both endpoints, manifest
fingerprint, check results and expiry. Ask the PDS operator to confirm through
your existing relationship that the host is empty, the exact manifest and
inbound credential version were applied, and the PDS was restarted before the
check. The outbound read does not prove emptiness, physical equivalence of the
two endpoints, or inbound credential use; `inbound: "unproven"` is expected. See
[the limits of the stock check](#changing-an-associated-host).

Only after receiving all four confirmations, prepare a protected JSON file with `revision`, the displayed `receiptId`, a unique `idempotencyKey`, and the four explicitly affirmed fields `emptyStock`, `manifestApplied`, `callbackCredentialApplied` and `restartedBeforeCheck`, each set to `true`. Then run:

```sh
node scripts/pds-registry.mjs show --url https://entryway.example.org --auth-file /secure/admin --host pds-new
node scripts/pds-registry.mjs attest --url https://entryway.example.org --auth-file /secure/admin --host pds-new --request-file /secure/attest.json
```

Attestation alone grants no membership or callback authority. For the separate association, prepare another protected JSON file containing `revision`, the returned `attestationId`, and a unique `idempotencyKey`, then run:

```sh
node scripts/pds-registry.mjs associate --url https://entryway.example.org --auth-file /secure/admin --host pds-new --request-file /secure/associate.json
node scripts/pds-registry.mjs show --url https://entryway.example.org --auth-file /secure/admin --host pds-new
```

The transaction requires the current passing authenticated receipt for this host
and revision, rechecks the manifest, verifier policy and expiry, and records the
association with placement disabled. A missing, failed, expired, superseded or
other-host receipt cannot be used, even with an operator confirmation. Bootstrap
requires no product records; registry serving checks retained host references.
Both reject conflicting historical aliases. Exact retries return their original
result; use new IDs for new requests. Unknown DID methods and encoded endpoint
paths fail closed. Association does not enable account serving or placement.

For a new host use revision `0`. A retry with the same request ID and identical
input returns the original revision; changed input conflicts. To stage a new
revision, use the current revision and a new request ID. Store these IDs with
the operator's deployment records. The staged credential has no callback or
global administrator authority.

Schemas are fresh, explicit dialect assets in `src/database/schema/`. Startup
serializes initialization, stores the schema asset hash in `schema_identity`, and
rejects a mismatched identity. Better Auth never runs separate schema mutations.
There is no old database upgrade chain. Public account migration and conversion
of an existing ePDS deployment are separate product requirements and are not
replaced by this initialization path.

Database readers and mutations return Promises. Features use the focused account,
authentication-state, OAuth, and mail contracts. Schema-backed Drizzle CRUD and
native drivers stay inside `src/database/`; explicit SQL is limited to schema
initialization, transaction control/locking, and dialect expressions. Better Auth's
public Drizzle adapter uses the same physical transaction context as account
identity, claims, browser sessions, and revocation mutations.

SQLite has one application connection and a gate covering every reader, mutation,
and provider adapter call. An async authority transaction holds that gate through
commit or rollback; nested operations reuse its connection with savepoints.
Concurrent startup in one process is gated before opening the file. No async
callback is passed to better-sqlite3's synchronous transaction API. PostgreSQL
pins one client per transaction and takes an advisory transaction lock for
multi-statement authority mutations. Shared authority transactions, including Better
Auth adapter calls within them, explicitly use `READ COMMITTED`, overriding even a
nondefault session isolation level. A transaction waiting for the advisory lock
must see the preceding holder's commit in its subsequent statements; a repeatable-read
snapshot established while waiting could instead retain stale authority state. This
deliberately serializes writes for the foundation; independent connections still read
committed state. Closing rejects
new work and drains admitted transactions before closing the driver or pool.

OAuth rotation retains revocation-only links
from historical token IDs to their successors, so delayed revocation invalidates
the current family while historical IDs remain unavailable to access-token reads.
Challenge issuance revalidates its captured account/email inside the transaction
that records its security version; SMTP remains outside that transaction.

Fresh exports are reproducible. Inside an owned AiaB tooling/test container, run
`npm run schema:export` to regenerate the two checked-in SQL assets, or
`npm run schema:check` to compare fresh exports without changing them. The exporter
uses a new ignored scratch directory on every invocation. Build copies both SQL
assets into `dist/src/database/schema/`. Runtime evidence hashes source and copied
SQL, package pins, schema configurations, and the export/copy scripts.

After the normal managed `prepare` and `up`, `./tests/local.sh database-contracts`
runs the same schema/authority/provider/mail contracts against fresh SQLite and
PostgreSQL fixtures, then creates a separate fresh AiaB project for the one-node
PostgreSQL application profile. Contract receipts name the backend, exact command,
actual exit, test files, and source manifest; JUnit contains individual case
results. PostgreSQL races use distinct backend PIDs and an observed advisory lock
wait before releasing the first transaction. SQLite isolation and draining-close
contracts include real Better Auth adapter calls.

The application profile performs real HTTPS email OTP login through `main.mjs`
and Mailpit, restarts the single Entryway instance, then uses `pg_dump` and
`pg_restore` inside the owned PostgreSQL container to restore to a different
database. It verifies the same browser session and DID binding after restore and
checks that no SQLite fallback file exists. Its initial hosted account is a
fixture; this profile does not establish signup, independent migration, replica
failover, or production readiness. Cookies, credentials and dumps remain in
private volumes. Failed profile state is retained with its recorded identity;
successful cleanup targets only that profile's project.

For a standalone profile use `./tests/local.sh database-profile`. It owns a new
`tests/.runtime/postgresql-profile-<run>` checkout and distinct Compose project.
Do not reuse another worker's runtime. Full baseline acceptance remains
`./tests/local.sh fresh`, `./tests/local.sh database-contracts` and
`./tests/local.sh resilience-profiles` after independent review, with the known
raw interoperability moderation blocker reported separately.

### Registry bootstrap authority

The registry is the only authority mode. The service configuration carries no `pds` list, and startup refuses a configuration that has a `pds` key; the former mode environment variable is no longer read. Hosts exist only as registry records. A fresh authority starts in a bootstrap phase that starts health, readiness and globally authenticated registry administration only; account routes, synthetic clients, product mail and reconciliation workers are absent. A separate worker delivers health notifications. Staging, outbound checks and attestation do not associate a host or enable placement; the separate association operation retains disabled placement.

The schema records a single authority phase row, `bootstrap` until an operator explicitly activates the registry and `registry-serving` afterwards. A missing, duplicated or unrecognized phase fails startup. There is no static-to-registry conversion: use a fresh database for a new authority.

### Observing registered host health

Entryway samples an associated host's public and internal `/xrpc/_health` routes without credentials. The same approved IP allowlist and explicit CA bundle used for registry verification apply; redirects are rejected. Configure `PDS_HEALTH_INTERVAL_MS` (default 10000; at least 1000) and `PDS_HEALTH_TIMEOUT_MS` (default 3000; 100–10000) on each node. Twice the interval plus the timeout must be less than 45000 milliseconds, allowing for a scheduler tick immediately before the database due time. Use matching settings across nodes. Each process probes at most four hosts concurrently and rotates their starting order. For N associated hosts, allow at least `ceil(N / 4) * timeout` plus database and scheduling overhead for a full cycle; if this plus twice the interval approaches 45 seconds, observations can go stale. Add capacity or reduce the host count and monitor freshness; the interval and deadline bounds alone do not guarantee fleet capacity. The database fences duplicate samplers and records the sample start time, outcome and freshness; `show` includes the safe health status. Two successful aggregate observations establish or restore healthy status, three consecutive failures establish unhealthy, and observations expire after 45 seconds. A split result reports which route failed. No health result enables placement or changes lifecycle; enabling placement is a separate lifecycle command.

### Health incident notifications

Operators should mount a protected JSON file on every Entryway node and set `PDS_HEALTH_CONTACTS_FILE` to its path. Use the same file contents on every node, for example `{"fleet":"entryway-ops@example.org","hosts":{"pds-new":"pds-ops@example.org"}}`. The file must be a regular file unreadable and unwritable by group and others, like the registry keyring. Restart each node after updating it. Configure the existing SMTP transport for delivery.

The first failed aggregate health observation opens an incident and creates a durable notice obligation for each role. Further failures while open create no additional opening notice. Two passing aggregate observations close it and create recovery obligations. If both roles have the same normalized email address, one message is sent to that address per transition. A recovery waits until that recipient's opening notice is delivered or permanently failed, and uses its recorded opening recipient. A missing contact remains an unresolved obligation visible through `show`; after the contact is configured and nodes restart, the worker reconciles it.

Health notices use the existing mail outbox but do not share OTP expiry or supersession. Transient rejection and unknown outcomes retry independently with backoff up to five minutes; permanent rejection remains visible as `failed` and requires operator attention. A recovery may still be attempted to that recorded address after a permanent opening failure. A lost SMTP acknowledgement can cause a duplicate even though the intent is deduplicated; delivery is not exactly once. Status exposes roles and states rather than addresses. An independently scheduled database-fenced sweep opens a monitoring-stale incident when an associated host has not produced a completed sample for 45 seconds. A host with no sample uses its association time as the initial deadline. The sweep examines up to 50 hosts per pass and persists its cursor; allow enough capacity for all hosts to be visited within the freshness window. Two later passing samples close the same incident. External monitoring for complete authority outages remains necessary; this worker cannot notify when the authority is unavailable.

The registry database includes an internal lifecycle version and audited transition contract. It checks consumed association evidence and current verifier policy, requires a fresh both-pass health result to enable, and conservatively refuses retirement whenever product authority records remain. The selection contract orders eligible candidates by configured order and host ID and rejects an ineligible explicit target. After activation, global administrators can issue lifecycle commands through the protected CLI. Retirement stops new health probes and stale-monitoring checks; prior incident records remain visible. Unknown retained journals, reservations and custody evidence block retirement and further association until their host references can be reconciled. For a newly completed registry signup, the guard can identify the original host from its retained signed genesis, reservation, acknowledged target attempts and linked custody evidence, so an unrelated empty host can be associated and retired. Older signup records without that signed evidence remain blocked.

For operators, that reference proof covers completed registry signup with genesis-only custody history. A routine handle change adds a separate journal, a signed PLC update and later directory observations. This history blocks both association and retirement, even for an unrelated host, until reference reconciliation (TECH-689) can account for it. Migration and other unrecognized custody histories can also block these operations. Today a handle change, a migration (incoming, import or managed move) or a standalone `reserveSigningKey` leaves history that blocks associating any host and retiring any host. Stage, associate and enable every host before the authority serves its first handle change, migration or standalone key reservation. The guard stays until TECH-689. Independent user-authorized PLC signing remains available for any destination. Signing grants no placement authority, and its retained evidence can block later association or retirement.

For operators, a standalone `reserveSigningKey` request without a DID creates an unbound key obligation on the selected registry host. The public protocol provides no request identifier that can correlate a later retry or account with that allocation. Entryway records each invocation separately; a lost response may therefore leave an uncertain allocation and a retry may allocate another key. Both successful and uncertain dispatched allocations remain retirement blockers. Settling those obligations requires reference reconciliation (TECH-689); draining a host does not erase them.

For operators, Entryway-signed moves (arrivals, imports and managed moves) also call `reserveKemKey` right after `reserveSigningKey`, under the same operation and reservation. Those KEM reservation attempts (`incoming-kem-reservation`, `external-target-kem-key`, `reserve-target-kem-key:<head>`) are recorded like the signing-key attempt, are not registration signup evidence, and likewise block host association and retirement. An arrival stores the reserved public key in `arrival_reservations.kem_key` with its signing key; fresh schemas add the column and no upgrade is provided.

For operators, registry-backed outbound calls authorize the saved host revision against the database verifier-policy generation and the consumed association evidence immediately before dispatch. Each process uses a startup snapshot of its approved target addresses and CA bytes; changing those files takes effect only after restart. The authorization check is the linearization point: a later policy transition prevents new authorizations but does not cancel a request already authorized under the previous generation.

After changing a verifier policy for an associated host, use `check` on the same host revision to obtain a fresh passing outbound receipt under the new policy. Write `{"revision":1,"policyGeneration":2,"receiptId":"<check-receipt-id>","idempotencyKey":"<unique-key>"}` to a protected request file, then run `node scripts/pds-registry.mjs reauthorize --url <entryway-origin> --auth-file <operator-secret-file> --host <host-id> --request-file <request-file>`. Use the revision and policy generation from the receipt. Reauthorization restores the existing revision's outbound authorization and retains the original association, credentials, account targets and lifecycle. New placement also requires fresh health samples under the new policy. If another policy transition invalidates the receipt before reauthorization, run a new check and use a new request key.

For operators, `scripts/pds-registry.mjs revoke-callback --url <entryway-origin> --auth-file <operator-secret-file> --host <host-id> --revision <revision>` permanently revokes the stored inbound verifier named by that revision. Revocation is by token within the host: every stored credential row of that host with the same token is revoked, on any revision (active, pending or superseded), so a revoked token is never valid again on any revision of the host. The command uses global administrator authentication and is safe to repeat; run it again to finish a partly revoked host. Supplying a revoked or reused inbound token when staging a successor, or promoting a candidate whose token has since been revoked on another revision of the host, is refused with `OperationConflict`. A successor that omits `inboundToken` carries a revoked token forward as revoked and can be staged and promoted normally. Revocation does not change the outbound PDS password, prove an inbound callback, or grant the host access to administrator routes. To replace a revoked token, stage a successor with a new `inboundToken` as described below. Keep the global operator credential separate from each host's inbound and outbound secrets.

### Changing an associated host

For operators changing a host that is already associated: its association, accounts, lifecycle and historical revisions are kept, and the change is a new revision of the same host that serves only after you promote it. The same mechanism changes the staged incoming migration mode and rotates the outbound PDS admin password and the inbound callback token. All commands use the global administrator password; there is no narrower credential tier. The PDS is run either by the Entryway operator or by an independent trusted operator.

1. **Stage a successor.** Write a request like the stage request above, with `hostId`, `serviceDid`, `publicUrl`, `internalUrl` and `order` unchanged (a successor cannot change them; one that does is refused with `PdsSuccessorIdentityChanged`, HTTP 409), `expectedRevision` set to the host's current `revision` from `show`, and a new `idempotencyKey`. Supply only the secrets you are changing; an omitted secret is carried forward from the serving revision, including a revoked inbound token, which is carried as revoked. State `stagedIncomingMigration` explicitly: omitting it means `false`. Run `node scripts/pds-registry.mjs stage-successor --url <entryway-origin> --auth-file <operator-secret-file> --request-file <request-file>`. A successor that changes nothing is refused as an invalid request. Staging leaves the serving revision, lifecycle, verifier policy and health untouched, so the host keeps serving; the candidate serves nothing until promoted.
2. **Apply the change to the PDS and restart it.** Entryway never writes to the PDS. Set the new admin password, callback token or capability build there.
3. **Check the candidate.** Run `check --host <host-id> --revision <candidate-revision>`, the same stock check used for enrollment: service identity, authorization-server metadata on both URLs and an authenticated administrator read, under the serving verifier policy. Entryway performs no test write. Verifier policy changes and reauthorization are refused while a candidate is pending.
4. **Review the saved work.** Run `show --host <host-id>`: `candidate` lists the revision and what it changes (`outbound`, `inbound`, `mode`), and `unfinished` counts claimed incoming migrations and reservations of every purpose whose destination is this host. It does not count managed moves that have this host as their source, which any promotion of the host also strands (see below). Check `unfinished`, and any managed moves out of the host, before promoting.
5. **Promote.** Write `{"revision":2,"receiptId":"<check-receipt-id>","idempotencyKey":"<unique-key>","configurationApplied":true,"restartedBeforeCheck":true}` to a protected file, add `"modeDeclared":true` if and only if the mode changes, and run `promote --host <host-id> --request-file <request-file>`. The receipt must be this revision's latest passing, unexpired check. The declarations record that the configuration is applied and the PDS restarted before the check; `modeDeclared` records that you confirmed the PDS build supports the new mode, which Entryway cannot observe. A missing or surplus `modeDeclared` is an invalid request. Promotion changes only the serving revision and the verifier policy's revision: lifecycle is unchanged and health is not carried forward, so the host is excluded from new placement until two passing health samples under the new revision (about two health intervals). A fleet with one host refuses signups meanwhile. Between the PDS restart and the promotion, administrator calls for existing accounts use the old credential and may be rejected.
6. **Withdraw instead.** To abandon a pending candidate, write `{"revision":2,"commandKey":"<unique-key>"}` and run `withdraw --host <host-id> --request-file <request-file>`. It is safe to repeat and restores the serving revision as the staged one. A withdrawn candidate can be neither checked nor promoted.

**Mode change.** A mode change is a successor whose `stagedIncomingMigration` differs from the serving revision. There is no drain for a restart, upgrade or mode change. It is refused with `PdsModeChangeBlocked` (HTTP 409), at staging and again at promotion, while any of this is unfinished on the host: a claimed incoming migration or a reserved or dispatched incoming-arrival reservation, an external import, a managed move whose destination is the host, a signup, or a standalone signing-key reservation, whose operation is not complete. Managed moves that merely have the host as their source are not counted and are handled as saved work below. It is allowed once that work finishes. After a mode change, an unclaimed offer prepared under the old revision is refused with `ArrivalDestinationChanged`, and the user prepares the arrival again; fresh preparation records the new revision and mode once the host is healthy under it.

**Saved work stays pinned.** Promotion of any kind changes nothing about pins. Work in progress stays on the revision it started under and never switches credentials. After a promotion, an unclaimed incoming offer is refused with `ArrivalDestinationChanged` and a reserved but undispatched registration, import or move reservation on the old revision is refused. Work already claimed or dispatched on the old revision (claimed arrivals, dispatched signups and managed moves) is refused before any further request to the host and stays pending until operator recovery; no command releases it. An external import is the exception. Only its first dispatch to the host is checked against the host's serving revision; after that it is not refused before further requests, and a promotion alone does not strand it. Its requests go to the client's configured origin, which matches the pinned revision's URLs, and it uses the administrator credential its destination client was configured with, not the credential of the pinned revision. For that reason a credential rotation can strand such work, and a stranded item counted in `unfinished` also blocks a later mode change and retirement of the host. A managed move that has this host as its source is pinned to the source revision, so any promotion of the host strands it the same way; it is not counted in `unfinished` and does not block a mode change. Check `unfinished` in `show`, and any managed moves out of the host, before promoting, and promote when nothing is in progress where you can. Settled accounts, and account-scoped operations that saved no revision, follow the host's serving revision.

**Limits of the stock check.** Entryway confirms a host only by the stock check: service DID, authorization-server metadata on both URLs and an authenticated administrator read with the stored password. It cannot detect a different backend placed behind the same URLs that answers with the same DID and accepts the same admin password. A plain restart or upgrade is not re-checked at all, because health sampling is unauthenticated. This is acceptable because the PDS is run by the Entryway operator or by an independent trusted operator; the operators confirm the PDS build between themselves.

**Rotating the outbound PDS admin password.** Stage a successor with a new `outboundPassword`, change the password on the PDS and restart it, run `check`, then `promote`. The PDS operator chooses the new password and delivers it to the Entryway operator through a protected channel, as for the stage request's `outboundPassword`, then sets it on the PDS after the successor is staged. Work already claimed or dispatched on the old revision is refused and stays pending until operator recovery (see _Saved work stays pinned_). An external import is not refused, but once the PDS password changes its later administrator calls fail unless its client is configured with the new password, which leaves it pending until operator recovery (`OperationRecoveryRequired`). Rotate when `show` reports nothing `unfinished` and no managed move out of the host is in progress. Administrator calls for existing accounts fail between the PDS restart and promotion.

**Rotating the inbound callback token.** Stage a successor with a new `inboundToken` (32 random bytes as unpadded base64url, never one used by another host), configure it on the PDS and restart it, check, then promote. The old token verifies until promotion and the new one only afterwards. The stock check does not use the inbound token (`inbound: "unproven"`) and the reference PDS does not send it today, so this rotation changes only Entryway's stored verifier. Inbound tokens are generated by the Entryway operator and delivered to the PDS operator. Entryway does not revoke the superseded token for you; run `revoke-callback` for it once nothing needs it.

### Rotating the registry keyring

For operators retiring a registry encryption key. Add the new key to the keyring file on every node, keep the old key, set `activeKeyId` to the new key and restart every node. Then run `node scripts/pds-registry.mjs rewrap --url <entryway-origin> --auth-file <operator-secret-file> --active-key-id <new-key-id>`. It re-encrypts every stored host credential, of every revision, under the new key; it prints `rewrapped`, `alreadyCurrent`, `conflicts` and `retiredReplays`, is safe to repeat or run concurrently, and is refused with `PdsRegistryKeyringMismatch` (HTTP 409) if the node's loaded active key differs. A non-zero `conflicts` means a row changed during re-encryption: run it again. Run `status` until `referencedKeyIds` lists only the new key, then remove the old key from every node and restart. An exact replay of a stage request made before the rotation then fails with `PdsHostIdempotencyConflict`, reported over HTTP as `OperationConflict`. A node still on the old active key encrypts new stages with it, so restart every node on the new key before running `rewrap`. `rewrap` acts on the authority's stored rows, so one run against any node covers every node; start it after every node runs the new active key. Health, lifecycle and placement are unaffected.

## Activating a fresh registry authority

For operators bringing a fresh, empty registry authority into service, first stage, verify, attest and associate at least one empty stock host. Association leaves placement disabled. Write `{"expectedGeneration":1,"commandKey":"<unique-key>"}` to a protected file and run `node scripts/pds-registry.mjs activate --url <entryway-origin> --auth-file <operator-secret-file> --request-file <request-file>`. The command changes the shared phase once; use `phase` with the same URL and auth file to inspect it. Stop and drain all bootstrap nodes, then restart every node with the same registry keyring, target allowlist, CA and public signing configuration. Old bootstrap processes continue to expose only administration and health until restarted. A fresh registry authority may serve with zero eligible hosts; new placement requests then refuse until an operator enables a healthy associated host.

To enable, drain or retire a host, write `{"command":"enable","revision":1,"expectedLifecycleVersion":0,"commandKey":"<unique-key>"}` to a protected file and run `node scripts/pds-registry.mjs lifecycle --url <entryway-origin> --auth-file <operator-secret-file> --host <host-id> --request-file <request-file>`. Use the current revision and lifecycle version shown by `show`; replace `enable` with `drain` or `retire` as appropriate. Enable requires fresh passing health checks and matching consumed trust evidence. Drain immediately stops new placements while retained accounts and operations keep their saved target. Retirement refuses known or unmapped retained references. Host callback credentials do not grant global administrator access. This procedure applies to a fresh authority.
