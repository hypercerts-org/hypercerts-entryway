# PDS registry operations

Entryway manages Personal Data Server (PDS) hosts exclusively through its database-backed registry. This guide covers staging, verifier policies, empty-stock and existing-stock association and account import, authority activation, host health monitoring, incident notifications, successor revisions, draining and retirement, and registry keyring rotation.

For database backend configuration and schema details, see [Database configuration](database.md). For container setup, environment variables, and Railway deployment, see [Deploying Entryway](deployment.md).

## Registry authority model

Entryway stores every Personal Data Server (PDS) host in its database registry:

- **No static host list.** Startup rejects any configuration file containing a `pds` key (`StaticPdsConfigurationUnsupported`).
- **Two authority phases.** New databases start in `bootstrap` and switch to `registry-serving` once activated. Missing or unknown phase rows fail startup.
- **Bootstrap routes.** Before activation, Entryway serves `/_health`, `/_readyz`, `/admin` (including AT Protocol OAuth login), `/xrpc/org.hypercerts.entryway.admin.*`, and the health notification worker. Account and mail routes start only after activation and node restart.

### Administrator access and XRPC surface

Operators manage the fleet through the web UI at `/admin` by signing in with an AT Protocol handle (OAuth 2.1). Access is verified against the `admins` table:

- **Initial seed (`ADMIN_SEED_DID`).** Entryway seeds `ADMIN_SEED_DID` (`adminSeedDid`) once on startup. Any admin can add or remove admins at `/admin/admins`, including removing the seed DID; removing the last admin is refused atomically.
- **Headless fallback (`ADMIN_PASSWORD`).** Automation scripts can call `/xrpc/org.hypercerts.entryway.admin.*` with HTTP Basic authentication (`admin:<ADMIN_PASSWORD>`). `ADMIN_PASSWORD` never grants browser `/admin` access, and host callback credentials never grant admin access.
- **Deleting an account.** Call `com.atproto.admin.deleteAccount` at Entryway with the same Basic credentials, never on the PDS; see [Account deletion by an operator](data-custody.md#account-deletion-by-an-operator).

The following table maps each admin area to its web page and XRPC endpoints under `/xrpc/org.hypercerts.entryway.admin.*`:

| Area | Web page | XRPC endpoints |
| --- | --- | --- |
| Authority and keyring | `/admin/authority` | `getAuthorityPhase`, `activateAuthority`, `getPublicTrust`, `getKeyringStatus`, `rewrapKeyring` |
| PDS fleet and staging | `/admin`, `/admin/pds/new` | `listPdsHosts`, `getPdsHost`, `stagePdsHost` |
| Onboarding and updates | `/admin/pds/<hostId>` | `checkPdsHost`, `attestPdsHost`, `associatePdsHost`, `promotePdsHost`, `withdrawPdsHost`, `reauthorizePdsHost` |
| Existing-stock account import | `/admin/pds/<hostId>` | `getPdsImport`, `startPdsImport`, `importPdsAccountBatch`, `completePdsImport`, `cancelPdsImport` |
| PLC key rotation | `/admin/pds/<hostId>` | `getPdsKeyRotation`, `setPdsRotationKey`, `discardPdsRotationKey` |
| Policy and credentials | `/admin/pds/<hostId>` | `getPdsPolicy`, `transitionPdsPolicy`, `revokePdsCallback` |
| Lifecycle, drain, and retirement | `/admin/pds/<hostId>` | `transitionPdsLifecycle`, `getPdsDrain`, `startPdsDrain`, `cancelPdsDrain`, `getPdsRetirement`, `releasePdsRetention` |
| Administrators | `/admin/admins` | `listAdmins`, `addAdmin`, `removeAdmin`, `resolveHandle` |
| Clients and settings | `/admin/clients` | `listTrustedClients`, `addTrustedClient`, `removeTrustedClient`, `getRuntimeSettings`, `updateRuntimeSettings`, `setResendWebhook` |

## Stage a PDS configuration

Staging records a host's configuration and credentials without associating the host or enabling account placement. Inbound pairing remains unobserved (`inbound: "unproven"`).

Follow these host identity and URL rules when preparing a stage request:

- Supply a supported `did:plc` or `did:web` service DID and HTTPS `publicUrl` and `internalUrl` values. Unknown DID methods and encoded endpoint paths fail closed.
- For the stock PDS profile, `publicUrl` must be an HTTPS origin with no path. Entryway uses the canonical URL for transport and OAuth resources and its origin without a trailing slash as the exact PLC service endpoint required by the reference PDS.
- A staged host nominated by a root URL is identified by its origin; a staged host nominated with a path keeps that exact URL. Previously saved offers and signed operations keep their recorded endpoint.
- Never restage an already associated host; update it with a successor revision as described in [Change an associated host](#change-an-associated-host).

### Configure the registry keyring

Mount a protected JSON keyring file on every Entryway node and set `PDS_REGISTRY_KEYRING_FILE` to its path before starting the nodes. In the container image, you can set `PDS_REGISTRY_KEYRING` to the JSON contents instead; see [Deploying Entryway](deployment.md).

- The file must be a regular file, readable by the service, and unreadable and unwritable by group and others (`0600`). Symlinks pointing to a protected mount are supported.
- Supply keys through your secret manager in this format:

  ```json
  {
    "activeKeyId": "key-2026",
    "keys": {
      "key-2026": "<base64-encoded-32-byte-key>"
    }
  }
  ```

Retain every referenced encryption and request-replay key on every node, including after changing `activeKeyId`. Startup refuses to serve if any stored key reference is unavailable. To retire an older key, see [Rotate the registry keyring](#rotate-the-registry-keyring).

### Stage and inspect the host

In the web admin UI, open `/admin/pds/new` and fill in the structured form fields. For headless automation, write a `0600` JSON request file:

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

Observe these rules when populating the stage request:

- **Distinct secrets.** Generate `inboundToken` as 32 random bytes encoded as unpadded base64url and deliver it to the PDS operator through a protected channel. The global administrator password, existing host administrator credentials, `outboundPassword`, and `inboundToken` must all be distinct.
- **Revisions and idempotency.** Set `expectedRevision` to `0` for a new host. Retrying with the same `idempotencyKey` and identical input returns the original revision; changing the input conflicts. To stage another revision for an unassociated host, pass the current revision and a new `idempotencyKey`. Store these request IDs with your deployment records.
- **Capability flag.** Omitting `stagedIncomingMigration` defaults to `false`. Setting it to `true` is only an untrusted candidate claim and does not verify staged-migration support.
- **No authority granted.** Staged credentials grant no callback authority and no global administrator access.

To submit the stage request and inspect status from a script, call the XRPC endpoints with HTTP Basic authentication (`admin:<ADMIN_PASSWORD>`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/stage.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.stagePdsHost
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getKeyringStatus
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.listPdsHosts
```

### Configure the outbound verifier policy

Before running an outbound check, mount a protected JSON target allowlist on every node and set `PDS_REGISTRY_TARGETS_FILE` to its path, and provide an explicit PEM certificate authority (CA) bundle via `PDS_REGISTRY_CA_FILE`. In the container image, `PDS_REGISTRY_TARGETS` and `PDS_REGISTRY_CA` accept the document contents instead; see [Deploying Entryway](deployment.md).

- **Allowlist format and permissions.** Map each exact HTTPS origin to a nonempty ordered list of approved IP addresses, using the same `0600` regular-file protection as the keyring:

  ```json
  {
    "https://pds.example.org": ["192.0.2.10"],
    "https://pds.internal.example.org": ["192.0.2.11"]
  }
  ```

- **Strict transport verification.** Outbound checks dial the first approved IP address for each origin, verify the URL hostname against the TLS certificate using the explicit PEM CA bundle (not ambient system roots), reject HTTP redirects, and never fall back to DNS.
- **Startup snapshot and linearization.** Each process loads a startup snapshot of its target allowlist and CA bytes; edits take effect only after restart. Outbound registry calls authorize the saved host revision against the database verifier-policy generation and consumed association evidence immediately before dispatch. That check is the linearization point: a later policy transition blocks new authorizations without cancelling an already-authorized request.
- **Policy generations and transitions.** The host's target addresses and fixed verification settings form a fingerprint; the CA bundle does not. The first check initializes generation `1`. Changing verifier policy, or restaging an unassociated host, requires an explicit transition that invalidates pending and previous checks (including returning to an older fingerprint). A successor of an associated host is checked under the serving revision's policy without a transition.

To inspect the current database policy generation and a node's intended fingerprint, then commit a policy transition, open `/admin/pds/pds-new` or call the XRPC endpoints. In the admin interface, **Verifier policy & inbound callback credentials** offers **Record verifier policy as generation 1** before a host's first check. `getPdsPolicy` also returns `authorized`: for an associated host, whether its serving revision is authorized under the stored policy generation; `null` for an unassociated host.

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsPolicy?hostId=pds-new"
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"hostId":"pds-new","revision":1,"expectedGeneration":<current-generation>,"fingerprint":"<intended-fingerprint>"}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsPolicy
```

### Export trust settings and run the outbound check

Export Entryway's public trust settings for the PDS operator (from `/admin/authority` or `getPublicTrust`), wait for the operator to apply them and restart the PDS, and then check the exact staged revision (from `/admin/pds/pds-new` or `checkPdsHost`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPublicTrust
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"hostId":"pds-new","revision":1}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.checkPdsHost
```

The staged revision binds a public manifest fingerprint to both endpoints, the trust settings, the capability claim, and the credential versions.

The outbound check performs these steps:

1. Verifies the service DID and OAuth protected-resource identifier and issuer at both `publicUrl` and `internalUrl`.
2. Only if both checks pass, calls the stock PDS `com.atproto.admin.getAccountInfos` endpoint with the revision's stored outbound administrator password.

This authenticated Entryway-to-PDS read is the required check for an unchanged stock PDS. It neither sends nor proves receipt of a PDS-to-Entryway callback.

The check records its direction, generation, receipt ID, manifest fingerprint, and verifier policy for that revision, and exits nonzero on failure. Receipts expire 10 minutes after the check starts. Starting a new check immediately invalidates the previous result and supersedes any in-flight attempt so a late response cannot overwrite it.

### Reauthorize after a verifier policy change

After changing the verifier policy (`PDS_REGISTRY_TARGETS`) for an already associated host, or after a release that changes how the policy is computed, reauthorize the host. First restart every Entryway node with the updated target allowlist or release; with several nodes, read [With several nodes](#with-several-nodes) first. Then follow the steps from the admin interface or through XRPC.

#### From the admin interface

The fleet overview at `/admin` lists every host whose policy needs attention and marks it **Verifier policy changed** or **Reauthorization required**. The host's page opens with a **Verifier policy changed** card that shows each step as done, next or waiting, and offers the form for the next one:

1. Select **Advance to generation N**. Health sampling resumes on its own.
2. Select **Run outbound check**. If the check fails, the receipt under **Outbound Verification** shows which probe failed.
3. Select **Reauthorize revision N under generation N**. The card disappears once the host is authorized.

The card adjusts the steps in two cases:

- **Pending successor.** The transition, the check and the reauthorization all refuse while a successor revision is staged, so the card first offers **Withdraw successor revision N**. Without a policy change, checking and promoting the successor also resolves it.
- **Retired host.** Entryway never places accounts on, calls, departs from or samples a retired host, so its policy needs no steps and the card does not appear.

`listPdsHosts` and `getPdsHost` report the same next step as `policyAction`: `resolve-successor`, `advance`, `check`, `reauthorize` or `null`.

#### Through XRPC

1. Run `getPdsPolicy` and `transitionPdsPolicy` to advance the host's verifier policy generation.
2. Run `checkPdsHost` against the serving revision to obtain a fresh passing receipt under the new policy generation.
3. Write a `0600` request file using the revision and policy generation from the receipt:

   ```json
   {
     "revision": 1,
     "policyGeneration": 2,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>"
   }
   ```

4. Submit the reauthorization through `reauthorizePdsHost`, including `"hostId": "pds-new"` in the JSON payload:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/reauthorize.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.reauthorizePdsHost
   ```

Reauthorization restores outbound authorization for the existing revision while retaining its association, credentials, account targets, and lifecycle. New account placement also requires fresh passing health samples under the new policy. If another policy transition invalidates the receipt before reauthorization, run a new `checkPdsHost` and use a new `idempotencyKey`.

#### With several nodes

Restart the nodes one at a time and compare `fingerprint.verifier.targetsDigest` and `caDigest` on every node (see [Compare what each node loaded](deployment.md#compare-what-each-node-loaded)).

- **Adding an origin for a new host** is not a policy change for existing hosts: their fingerprints are computed per host. Restart the nodes one at a time. Stage and check the new host only after every node reports the new `fingerprint.verifier.targetsDigest`.
- **Changing an existing host's addresses** is a cutover for that host:
  1. A restarted node intends a new fingerprint. The policy status (`getPdsPolicy`) on it shows `intended` different from `current`; the check (`checkPdsHost`) on it answers 409 `OperationConflict`; it stops sampling the host's health. Nodes not yet restarted keep working and keep sampling.
  2. Do not run `transitionPdsPolicy` yet, even though a restarted node's admin pages already show the host as **Verifier policy changed** with the advance step next. A node that has not restarted refuses the new fingerprint with 409, and after a transition it would refuse the host until it restarts.
  3. When every node has restarted, no node samples the host until the transition. Run the policy transition (`transitionPdsPolicy`), `checkPdsHost` and the reauthorization (`reauthorizePdsHost`) without delay, either through XRPC or from the host's **Verifier policy changed** card at `/admin/pds/<host>`; any node can run each of them. A host that is not sampled for 45 seconds opens a monitoring-stale incident.
  4. Done when every node reports the same `fingerprint.verifier.digest` and `getPdsPolicy` shows `intended` equal to `current` and the host `healthy` and `fresh`. Read the digest from each node's `/_ready`, repeating the request with `-si` until every instance ID in `x-entryway-instance` has answered:

     ```sh
     curl -si -u "admin:$ADMIN_PASSWORD" https://entryway.example.org/_ready
     ```

     Then run `getPdsPolicy` once: the policy and the host's health are shared state, so one answer covers every node.
- **Changing the CA bundle** is not a policy change: restart every node (one at a time is fine). Each node's `fingerprint.verifier.caDigest` shows which bundle it loaded; nodes may differ briefly while you roll.

## Associate an empty stock PDS

Association records host membership in the registry after explicit operator attestation. Attestation alone grants no membership or callback authority, and association leaves account placement disabled.

1. Inspect the staged host at `/admin/pds/pds-new` or via `getPdsHost` to verify its service DID, both endpoints, manifest fingerprint, outbound check results, and receipt expiry:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsHost?hostId=pds-new"
   ```

2. Confirm four facts with the PDS operator through your out-of-band relationship:
   - The host is empty.
   - The exact manifest fingerprint was applied.
   - The inbound credential version was applied.
   - The PDS was restarted before the outbound check ran.

   The outbound read does not prove emptiness, physical equivalence of the public and internal endpoints, or inbound credential use (`inbound: "unproven"` is expected). For details, see [Limits of the stock check](#limits-of-the-stock-check).

3. Prepare a `0600` JSON attestation file containing `revision`, `receiptId`, a unique `idempotencyKey`, and all four confirmations set to `true`:

   ```json
   {
     "revision": 1,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "emptyStock": true,
     "manifestApplied": true,
     "callbackCredentialApplied": true,
     "restartedBeforeCheck": true
   }
   ```

4. Record the attestation from `/admin/pds/pds-new` or via `attestPdsHost` (include `"hostId": "pds-new"` in the JSON payload):

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/attest.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.attestPdsHost
   ```

5. Prepare a separate `0600` JSON association file with `revision`, the returned `attestationId`, and a unique `idempotencyKey`:

   ```json
   {
     "revision": 1,
     "attestationId": "<attestation-id>",
     "idempotencyKey": "<unique-key>"
   }
   ```

6. Associate the host from `/admin/pds/pds-new` or via `associatePdsHost` (include `"hostId": "pds-new"` in the JSON payload) and verify the result:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/associate.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.associatePdsHost
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsHost?hostId=pds-new"
   ```

The association transaction verifies the current passing receipt for the exact host and revision, rechecks the manifest, verifier policy, and expiry, and saves the association with placement disabled:

- Missing, failed, expired, superseded, or other-host receipts are rejected even with an operator attestation.
- In `bootstrap` phase, association requires no product records. In `registry-serving` phase, association checks retained host references (see [Inspect retirement blockers and reference reconciliation](#inspect-retirement-blockers-and-reference-reconciliation)). Both phases reject conflicting historical aliases.
- Exact retries return their original result; use a new `idempotencyKey` for any new request.
- Association does not enable account serving or placement.

## Onboard an existing stock PDS

An already-populated Bluesky reference PDS can join Entryway in place without moving repositories or blobs to another host. Existing-stock onboarding reuses staging, target allowlisting, and outbound verification, adds an operator export manifest and chunked live-verified import, and blocks authority activation and host placement until the import completes.

### Prerequisites and trust model

- **Pinned stock PDS contract.** The joining PDS runs the unmodified reference PDS build and switches to Entryway delegation (`PDS_ENTRYWAY_*`) at cutover.
- **Schema cutover on multi-node PostgreSQL.** Existing-stock import uses `pds_host_imports`, `pds_host_import_items`, `pds_host_key_rotations`, `pds_host_key_rotation_items`, and new columns on `pds_hosts`, which advances `schema_identity`. Multi-node deployments must perform a [coordinated cutover](deployment.md#upgrade-several-nodes) before onboarding an existing host.
- **Confirmed emails bind automatically.** Accounts with a non-null `emailConfirmedAt` on the PDS receive an `account_bindings` row on import for browser Email OTP login, preserving shared-email multi-DID accounts in the account chooser without merging accounts.
- **Unconfirmed emails stay unbound by default.** Accounts with `emailConfirmedAt: null` are imported into `accounts` and `email_claims` without an `account_bindings` row when `trustUnconfirmedEmails` is `false` (the default). Email OTP sign-in denies those addresses (`409` "Account requires repair") so an unverified address cannot hijack an account. Users with an imported main password set or confirm their address at `/recover/email` on Entryway, which the sign-in pages link to; tell them before the cutover. Apps cannot change an unconfirmed email (`400 InvalidRequest`), but can still confirm the address on file with a mailed code. The page relies on the main password alone, so a user who signed in to an app through a PDS they no longer trust should change their password in account settings. A user whose imported email is wrong and who has no main password to sign in with needs an operator. Changing the address (not confirming the one on file) revokes the account's sessions and app passwords, so the user signs in again afterwards. Operators who have verified email ownership out of band may explicitly opt in with `trustUnconfirmedEmails: true` on `attestPdsHost` (and `--trust-unconfirmed-emails` on `scripts/import-pds-accounts.mjs`) to bind unconfirmed accounts immediately on import.
- **Opt-in password and app-password migration.** Exporting from a stopped PDS SQLite snapshot with `--include-passwords` imports `atproto-scrypt-v1` main password hashes (transparently rehashed to Better Auth scrypt on first `createSession`); `--include-app-passwords` imports `atproto-app-scrypt-v1` base32 app passwords (`com.atproto.appPass` / `com.atproto.appPassPrivileged` scope, visible in `listAppPasswords` and revocable via `revokeAppPassword`). HTTP export (`--pds-url`) omits passwords and app passwords. The export refuses an account with more than 50 app passwords, or with an app-password name Entryway cannot store (longer than 64 characters, containing control characters, or identical to another name after trimming); remove the app password on the stock PDS and export again.

### Step-by-step runbook

1. **Export accounts from the stock PDS.** Stop the stock PDS cleanly so SQLite WAL state checkpoints completely, copy `account.sqlite` together with any `account.sqlite-wal` and `account.sqlite-shm` beside it (confirm they are absent after a clean stop) to a `0700` directory, and run `scripts/export-pds-accounts.mjs` in `--sqlite` mode (or use `--pds-url` over HTTP when password hashes are not needed; `--pds-url` also requires `--public-url`, the PDS's public origin rather than its internal address, and the PDS admin password in the environment variable named by `--admin-password-env`, `PDS_ADMIN_PASSWORD` by default. Over HTTP the exporter reads takedowns from `com.atproto.sync.listRepos` (status `takendown`); the admin API does not expose `deleteAfter`, so prefer `--sqlite` when password hashes are needed):

   ```sh
   node scripts/export-pds-accounts.mjs \
     --sqlite /secure/account.sqlite \
     --service-did did:web:pds.example.org \
     --public-url https://pds.example.org \
     --out /secure/export.json \
     --include-passwords \
     --include-app-passwords
   ```

   Record `manifestDigest` and `summary.total` from stdout. The exporter writes `/secure/export.json` atomically with mode `0600`. It exports every account, whatever its state. If any account cannot be imported (no usable DID, handle, email or timestamp, or no account information), it writes nothing and lists those DIDs with the failing fields; repair them on the PDS and export again.

2. **Stage the PDS, apply Entryway trust settings, and run the outbound check.** Stage the host with `stagePdsHost` (and add its origins to `PDS_REGISTRY_TARGETS`), export Entryway's public trust settings via `getPublicTrust`, configure `PDS_ENTRYWAY_URL`, `PDS_ENTRYWAY_DID`, `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`, and `PDS_ENTRYWAY_PLC_ROTATION_KEY` on the PDS, restart the PDS, and run `checkPdsHost` to obtain `receiptId`.

3. **Attest with `onboardingMode: "existing-stock"`.** Submit the attestation via `/admin/pds/<hostId>` or `attestPdsHost`, matching `exportDigest` (`manifestDigest`), `expectedAccountCount` (`summary.total`), and your chosen `trustUnconfirmedEmails` policy (`false` by default):

   ```json
   {
     "hostId": "pds-existing",
     "revision": 1,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "onboardingMode": "existing-stock",
     "exportDigest": "<manifest-digest>",
     "expectedAccountCount": 4,
     "manifestApplied": true,
     "callbackCredentialApplied": true,
     "restartedBeforeCheck": true,
     "emptyStock": false,
     "trustUnconfirmedEmails": false
   }
   ```

4. **Associate the host.** Call `associatePdsHost`. Entryway saves the association with `onboardingMode: "existing-stock"`, `importState: "pending"`, and `lifecycle: "disabled"`. If the authority is still in `bootstrap`, `activateAuthority` fails closed with HTTP `409` (`AuthorityPhaseImportPending`) until every associated host's `importState` is `"complete"` (or `"none"`).

5. **Provide the PDS rotation key on the server, then name it.** The key (`PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` on the PDS) never goes through the admin page or XRPC. Both accept only a reference, `keyRef`: 1 to 32 letters, digits, hyphens or underscores, starting with a letter or digit. Entryway reads the key itself from `<hostId>.<keyRef>.key` in the directory `PDS_ROTATION_KEY_DIR` (an absolute path). The file holds the 64 hexadecimal characters with an optional trailing newline, has mode `0600`, and is not a symbolic link. Then enter the reference on `/admin/pds/<hostId>` in the **PLC Key Rotation** card, or call `setPdsRotationKey` with `{"hostId":"<hostId>","keyRef":"<keyRef>"}`. Do this after associating the host and before running the import, even while the registry is in `bootstrap`: `completePdsImport` answers `409 PdsRotationKeyRequired` until a key is stored, and the import script then stops with that error, so run it again after entering the reference to resume the same session. Rotation starts once the import has completed and the nodes serve the registry. A key that fits no account still lets the import complete and stays stored. Entryway stores the key encrypted under the registry keyring, adds its own hot key and the offline recovery key to every imported `did:plc` (existing keys, handles and services are kept, and the new keys follow the existing ones), checks each account against the PLC directory, and deletes the stored key in the same transaction that settles the last account. Backups of the database taken while a rotation is open contain the encrypted key.

   If the key is Entryway's own hot or recovery key, the page says so. Any other refusal (no such file, wrong mode, wrong length, a symbolic link) gets one message that names no path and shows no content.

   Every node that can receive the request needs the source when you enter the reference: Entryway reads it on whichever node answers, and a node without it refuses the request with `400`. Provision every node (for `PDS_ROTATION_KEYS`, redeploy each one) before entering the reference.

   On a host with a file system, create the file with `umask 077` and put it in the directory. The container image also accepts a content variable, for platforms such as Railway that mount no files: set `PDS_ROTATION_KEYS` to one line per key, `<hostId>.<keyRef>=<64 hexadecimal characters>`. At start the entrypoint writes each line as `<hostId>.<keyRef>.key` with mode `0600` in a key directory, sets `PDS_ROTATION_KEY_DIR` to it, and unsets `PDS_ROTATION_KEYS` before the service starts. It refuses to start when `PDS_ROTATION_KEYS` and `PDS_ROTATION_KEY_DIR` are both set.

   **Remove the key source after it is stored.** Entryway deletes only its own encrypted copy, when the rotation completes or you discard the key. The file, or the `PDS_ROTATION_KEYS` variable, stays on the server until you remove it, and on every node that has it: delete the file, or delete the variable and redeploy each node. Once the reference is stored, no node needs the source.

   Read progress with `getPdsKeyRotation` or the card. The response never contains the key, only whether one is stored, its `did:key`, per-account counts and the accounts left unaltered. Each account ends in one state:

   | State      | Reason                    | Meaning                                                                          |
   | ---------- | ------------------------- | -------------------------------------------------------------------------------- |
   | `verified` | none                      | Both Entryway keys are listed in the PLC directory                               |
   | `excluded` | `not-did-plc`             | A `did:web` identity has no PLC log                                              |
   | `excluded` | `account-left-host`       | Deleted, departed or moved to another host since the import                      |
   | `excluded` | `points-elsewhere`        | The PLC head names another PDS; forwarded calls are refused, except deactivation |
   | `excluded` | `tombstoned`              | The identity is tombstoned                                                       |
   | `excluded` | `too-many-rotation-keys`  | Adding the keys would exceed five                                                |
   | `excluded` | `unsupported-identity`    | The head fails Entryway's own signing rules, for example it has no handle        |
   | `blocked`  | `rotation-key-missing`    | No key is stored                                                                 |
   | `blocked`  | `rotation-key-not-listed` | The stored key is not one of the account's rotation keys                         |
   | `blocked`  | `rotation-discarded`      | The key was discarded first                                                      |

   Excluded accounts are never signed for. Each one is written to the node's log as a single line, `{"event":"pds-key-rotation.excluded","hostId":…,"did":…,"reason":…}`, and the card offers every account that is not `verified` as a CSV download (`/admin/pds/<hostId>/key-rotation.csv`, columns `did,state,reason,last_error`) because the page shows at most 500. A `did:web` identity is not rotated; its holder changes the DID document. The rotation completes, and the key is deleted, when no account is `pending` or `blocked`. A wrong key leaves the account `blocked` and the key stored until you replace or discard it. Entering a reference again loads the file again, replaces the stored key and retries every account that is not `verified`, even after completion (`getPdsKeyRotation` then reports `open` again). `discardPdsRotationKey` deletes the stored key at once. Before the import completes the rotation stays open without a key; afterwards it ends and the unfinished accounts are listed as `blocked`. Entryway needs no restart for either.

6. **Dry-run and run the live account import.** Execute `scripts/import-pds-accounts.mjs` first with `--dry-run`, then live without `--dry-run` (include `--trust-unconfirmed-emails` if and only if the attestation set `trustUnconfirmedEmails: true`):

   ```sh
   node scripts/import-pds-accounts.mjs \
     --entryway-url https://entryway.example.org \
     --host-id pds-existing \
     --revision 1 \
     --file /secure/export.json \
     --admin-password-env ADMIN_PASSWORD \
     --dry-run

   node scripts/import-pds-accounts.mjs \
     --entryway-url https://entryway.example.org \
     --host-id pds-existing \
     --revision 1 \
     --file /secure/export.json \
     --admin-password-env ADMIN_PASSWORD
   ```

   The script calls `startPdsImport`, streams batches of up to 50 accounts (56 KiB payload limit) to `importPdsAccountBatch`—where Entryway verifies every batch live against the PDS via `com.atproto.admin.getAccountInfos` and commits DID, email/handle claims, bindings, and legacy credentials atomically—and finishes with `completePdsImport` (omitted on `--dry-run`). Inspect session state and item counts anytime via `getPdsImport`, or abort an open session with `cancelPdsImport`; cancelling does not release the host, so run the import again to completion before enabling placement or activating the authority. Re-running an import that already completed sends no batches and reports `alreadyCompleted: true`.

7. **Securely delete password-bearing exports.** Once the import completes, securely delete `/secure/export.json` and any copied `account.sqlite` snapshot so exported password hashes do not linger on disk.

8. **Activate authority (if in `bootstrap`) and enable placement.** Confirm `getPdsImport` shows `session.state: "completed"` and `getPdsHost` shows `importState: "complete"`. If the registry is in `bootstrap`, run `activateAuthority` and restart all Entryway nodes into `registry-serving` as described below. Once `getPdsHost` reports fresh healthy samples (`health.state: "healthy"`, `health.fresh: true`), enable placement with `transitionPdsLifecycle` (`command: "enable"`).

### Documented limits

- **Delete accounts only after the import completes.** A batch that is sent again is checked against the PDS, and a deleted account makes the whole batch fail with `PdsAccountNotFound`.
- **Pre-existing PLC `rotationKeys` are preserved, and Entryway's keys are added.** Rotation never removes or reorders an existing key, so the old PDS key stays listed and outranks Entryway's keys; whoever holds the PDS configuration can still change those identities. Until an account is rotated (it is blocked or excluded), Entryway-signed PLC operations (`updateHandle`, `signPlcOperation`) fail closed for that DID. `updateHandle` refuses with `409 AuthorityNotDelegated` and leaves the PLC log unchanged.
- **HTTP export is all or nothing.** `--pds-url` fails and writes nothing when a listing page has no `repos` array, a repository has no DID, or the PDS repeats a cursor.
- **Takedowns are carried; scheduled deletions stay on the PDS.** The export marks a taken-down account with `takenDown: true` (the `summary` counts them), and the import keeps it taken down at Entryway without telling the PDS, which already has it. A pending-deletion account is imported as active or deactivated, following `deactivatedAt`, and its scheduled deletion stays on the PDS. Entryway does not accept a new scheduled deletion from a PDS: a forwarded `deactivateAccount` with `deleteAfter` answers `400 InvalidRequest`, so applications that schedule deletion through the PDS get an error and must call Entryway directly. Live verification reads every account's takedown from the PDS, and a difference in either direction is `PdsTakedownMismatch`, which refuses the whole batch. An export without marks, such as an old one, expects every account not taken down. Export after sign-ins and takedown changes are frozen, and check the export before you attest. `--dry-run` needs the host attested and associated and an open import session, so it can run only after the digest is pinned by association; it writes no account and lists the mismatches. Association pins the export digest (an attested host that is not yet associated can be attested again with a new export) and a partial import cannot be cancelled, so once the host is associated a new export is not an option. If an account mismatches, set that account's takedown on the PDS to match the export, rerun the import with the same file (batches already imported are recognised and checked again), then set the wanted state through Entryway. After the import apply and reverse takedowns through Entryway ([Account takedown](data-custody.md#account-takedown)), not on the PDS: a takedown made directly on the PDS stops writes but is not seen by Entryway, so the user can still sign in here.
- **Rate limits on the PDS.** The import now makes one extra admin request per account to read its takedown. If the PDS enables rate limits, add Entryway's address to `PDS_RATE_LIMIT_BYPASS_IPS` for the import.
- **Pre-existing PDS refresh sessions expire.** Existing PDS JWT refresh sessions are not exported and stop refreshing at cutover; users sign in again via Email OTP or imported passwords.
- **Independent departures create departure holds.** Because imported accounts have no Entryway genesis custody baseline, a later independent departure records an `account_departure_holds` hold for operator reconciliation rather than automatic settlement.
- **Existing ePDS conversion is separate.** Converting an existing ePDS deployment (its existing user database and custom settings) remains tracked separately (TECH-697).

## Run a PDS behind Entryway

These rules apply to every PDS associated with Entryway, whether it was empty or imported. Users and apps call the PDS, and the PDS forwards account methods to Entryway.

The stock PDS (`@atproto/pds` 0.7.1) does not tell Entryway about changes made to its own copy of an account. Make account changes at Entryway.

### Sign-in limits

Entryway counts these limits per client address, over 10 minutes:

- **`createSession`:** 60 requests.
- **`requestPasswordReset`:** 30 requests.

A PDS forwards the user's address in `X-Forwarded-For`. The shipped ingress replaces that header with the caller's address unless the caller is a trusted proxy.

A PDS that is not trusted therefore counts as one client for all its users, and they can get `429 RateLimitExceeded` together. To avoid this, add the PDS's outbound address to `TRUSTED_PROXIES` on the ingress (see [Deploy on Railway](deployment.md#deploy-on-railway)).

> **Caution:** `TRUSTED_PROXIES` also lets the PDS choose the address Entryway sees. List only your own PDSs.

- **Railway:** the setting does not work where `CLIENT_IP_HEADERS=X-Real-IP`, as on Railway, because the PDS sends only `X-Forwarded-For`.
- **OAuth apps:** these are unaffected, because users sign in at Entryway in their browser and not through the PDS.
- **Evidence:** this behavior follows from the two configurations and was not observed on a running system.

### Password reset on an imported PDS

Tell users of an imported PDS to request password resets at Entryway. A PDS that still stores a user's email answers `requestPasswordReset` itself, with its own code. Entryway does not know that code and refuses it (`400 InvalidToken`).

Accounts created behind Entryway store no email on the PDS and are not affected.

### Account takedowns

Take accounts down at Entryway, with Entryway's admin credentials, as described in [Account takedown](data-custody.md#account-takedown). That covers accounts only, not records or blobs.

A takedown made on the PDS is not reported to Entryway, which keeps signing the user in.

### Account email and password changes

Call both methods on Entryway, with Entryway's admin password:

- **`com.atproto.admin.updateAccountEmail`** sets an unconfirmed address. It removes the password, app passwords, sessions and browser sign-in link.
- **`com.atproto.admin.updateAccountPassword`** sets the password, ends all sessions and deletes app passwords.

Through the PDS, both always fail with `401 AuthRequired`. The PDS forwards your PDS admin password, which Entryway refuses.

While the address is unconfirmed, browser Email OTP sign-in and password reset cannot restore access (`409` "Account requires repair"). Restore access in one of two ways:

- **Backup email:** the user recovers through an existing backup email at `/recover`.
- **New password:** you set one with `com.atproto.admin.updateAccountPassword` at Entryway. The user then opens `/recover/email`, enters their handle or DID and that password, and sets or confirms their address with a mailed code. An app can also confirm the address on file, using `com.atproto.server.createSession`, `requestEmailConfirmation` and `confirmEmail`.

### Invite codes

Create invite codes at Entryway with `com.atproto.server.createInviteCode` and Entryway's admin password. Accounts can list their own codes with `com.atproto.server.getAccountInviteCodes`.

Operators cannot list or disable codes. A leaked code can be stopped only in Entryway's database.

Neither Entryway nor the PDS serves these methods; the PDS refuses them as managed by Entryway:

- `createInviteCodes`
- `admin.getInviteCodes`
- `admin.disableInviteCodes`
- `admin.disableAccountInvites`
- `admin.enableAccountInvites`

### Service authentication setting

Keep `PDS_ENTRYWAY_REQUIRE_SERVICE_AUTH` off on the PDS. It is off by default, and the check of a new PDS does not detect it.

When it is on, takedown, handle sync, deletion and sign-up fail because the PDS refuses these calls from Entryway:

- **Calls with admin Basic credentials:** `updateSubjectStatus`, `getSubjectStatus`, `updateAccountHandle` and `deleteAccount`.
- **Unauthenticated calls:** `reserveSigningKey` and `createAccount`.

### Account deletion and handle changes

Do not delete accounts or change handles on the PDS directly:

- **`com.atproto.admin.deleteAccount`** on the PDS removes the account there and leaves it active at Entryway.
- **`com.atproto.admin.updateAccountHandle`** on the PDS only records a change that the DID document already shows. It cannot start one; users change handles at Entryway.

## Activate a fresh registry authority

Before activating a fresh, empty registry authority, stage, check, attest, and associate at least one stock PDS host (and complete any pending `existing-stock` account imports so every associated host reports `importState: "complete"` or `"none"`).

1. Activate the authority from `/admin/authority` or write `{"expectedGeneration":1,"commandKey":"<unique-key>"}` to a `0600` file, then call `activateAuthority` and confirm the phase transition:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/activate.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.activateAuthority
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getAuthorityPhase
   ```

   `activate` switches the shared authority phase from `bootstrap` to `registry-serving` once.

2. Stop and drain every bootstrap node, then restart every node with the same registry keyring, target allowlist, CA bundle, and public signing configuration. Activation and these restarts are one maintenance step: from the moment of activation, every node that started in `bootstrap` fails `/_readyz`, so the ingress refuses requests with 503 and `Retry-After: 2` until the first restarted node is ready. Staggering the restarts gains nothing, because no node serves until it has restarted.

   A node that has not restarted stays alive but not ready and exposes only administration and health routes. Its `/_ready` reports `fingerprint.authority` as `bootstrap` while `authorityPhase.phase` is `registry-serving`, because the phase is shared; it refuses a second activation with 409. The step is done when every node reports `fingerprint.authority` `registry-serving` and the same `fingerprint.digest`; see [Compare what each node loaded](deployment.md#compare-what-each-node-loaded).

3. Once `show --host pds-new` reports healthy, fresh samples, enable placement on the host. Write a `0600` file using the current `revision` and `lifecycleVersion` from `show`, then run `lifecycle`:

   ```json
   {
     "command": "enable",
     "revision": 1,
     "expectedLifecycleVersion": 0,
     "commandKey": "<unique-key>"
   }
   ```

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/lifecycle.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsLifecycle
   ```
   (Include `"hostId": "pds-new"` in the JSON payload, or enable placement from `/admin/pds/pds-new`.)

Key serving and placement rules:

- A serving authority can run with zero enabled hosts; new placement requests fail until an operator enables a healthy associated host.
- `enable` verifies consumed association evidence, current verifier policy, and fresh passing health results on both endpoints.
- Placement selects eligible enabled, healthy, trusted hosts by configured `order` ascending and then `hostId`, and rejects any ineligible explicit target.
- A signup targeting an ineligible host (such as a draining host) fails with `PdsLifecycleIneligible` (HTTP 409) and leaves no saved signup, email claim, or host reservation, so the user can sign up again immediately on another host.
- Lifecycle changes (`enable`, `drain`, `retire`) use an internal lifecycle version and audited transition contract.

## Observe registered host health

Entryway probes each associated host's public and internal `/xrpc/_health` endpoints without credentials. The same approved IP allowlist and explicit CA bundle used for outbound verification apply, and HTTP redirects are rejected.

The following table lists the health-sampler settings to configure identically on every node:

| Variable | Default | Accepted range | Constraint |
| --- | --- | --- | --- |
| `PDS_HEALTH_INTERVAL_MS` | `10000` | `1000`–`600000` ms | `2 × interval + timeout < 45000` ms |
| `PDS_HEALTH_TIMEOUT_MS` | `3000` | `100`–`10000` ms | Must allow a scheduler tick before the 45-second due window |

Plan fleet capacity and interpret health observations using these rules:

- **Concurrency and cycle sizing.** Each Entryway process probes at most 4 hosts concurrently and rotates their starting order. For `N` associated hosts, allow at least `ceil(N / 4) * timeout` plus database and scheduling overhead for a full cycle. If that duration plus twice the interval approaches 45 seconds, observations can go stale; add node capacity or reduce host count and monitor freshness.
- **Fencing and state transitions.** The database fences duplicate samplers and records sample start time, outcome, and freshness (`show` reports safe health status). Two consecutive passing aggregate observations establish or restore `healthy`; three consecutive failures establish `unhealthy`; observations expire after 45 seconds.
- **Split failures and lifecycle isolation.** A split observation reports which route (public or internal) failed. Health observations never automatically enable placement or change lifecycle state.

## Health incident notifications

Mount a protected `0600` JSON contacts file on every Entryway node with identical contents and set `PDS_HEALTH_CONTACTS_FILE` to its path (or set `PDS_HEALTH_CONTACTS` in the container image). Restart every node after changing contacts, and configure SMTP delivery as described in [SMTP delivery configuration](deployment-profiles.md#smtp-delivery-configuration).

The nodes can be restarted one at a time. Until every node has restarted, a notice for a new incident goes to the contacts of whichever node records the incident, so it can reach either the old or the new address. A recovery notice always goes to the address that got the opening notice. The change is complete when every node reports the same `fingerprint.healthContacts.digest`. The fingerprint shows a digest, never an address.

```json
{
  "fleet": "entryway-ops@example.org",
  "hosts": {
    "pds-new": "pds-ops@example.org"
  }
}
```

Health incidents follow these notification and freshness rules:

- **Opening and recovery obligations.** The first failed aggregate observation opens an incident and creates a durable notice obligation for each role (`fleet` and the host contact). Additional failures while the incident is open create no extra opening notices. Two passing aggregate observations close the incident and create recovery obligations.
- **Deduplication and ordering.** If both roles resolve to the same normalized email address, Entryway sends one message per transition. A recovery notice waits until that recipient's opening notice is delivered or permanently failed, and sends to the recorded opening recipient. A missing contact remains an unresolved obligation visible in `show` until contacts are configured and nodes restart.
- **Outbox retry behavior.** Health notices share the durable mail outbox without OTP expiry or supersession. Transient rejections and unknown outcomes retry with backoff up to 5 minutes; permanent rejections remain visible as `failed` for operator attention (recovery notices may still be attempted to that address). A lost SMTP acknowledgement can cause a duplicate message even though intent is deduplicated; delivery is not exactly once. Status exposes roles and states, never email addresses.
- **Stale-monitoring sweep.** An independently scheduled database-fenced sweep opens a monitoring-stale incident when an associated host has not produced a completed sample for 45 seconds (a host with no sample uses its association time as the initial deadline). The sweep examines up to 50 hosts per pass and persists its cursor; ensure enough capacity to visit all hosts within the 45-second window. Two later passing samples close the incident.
- **External monitoring required.** This worker cannot send notices during a complete Entryway or database outage; maintain external outage monitoring.

## Change an associated host

To update an already associated host — rotating its outbound PDS admin password, rotating its inbound callback token, or changing its `stagedIncomingMigration` mode — stage and promote a successor revision. The host keeps its association, accounts, lifecycle, and historical revisions, and serves the new revision only after promotion. All commands require the global administrator password.

### Stage, verify, and promote a successor

1. **Stage a successor.** Write a `0600` request file like a `stage` request with `hostId`, `serviceDid`, `publicUrl`, `internalUrl`, and `order` unchanged (changing any of them fails with `PdsSuccessorIdentityChanged`, HTTP 409). Set `expectedRevision` to the host's current `revision` from `show`, supply a new `idempotencyKey`, include only changed secrets (omitted secrets carry forward from the serving revision, including a revoked inbound token carried forward as revoked), and state `stagedIncomingMigration` explicitly (omitting it sets `false`). A successor that changes nothing is refused as an invalid request. Run:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/successor.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.stagePdsHost
   ```
   (Or submit the **Stage Successor Revision** form on `/admin/pds/pds-new`.)

   Staging leaves the serving revision, lifecycle, verifier policy, and health untouched.

2. **Apply the change on the PDS and restart it.** Entryway never writes to the PDS. Update the PDS administrator password, callback token, or build on the host and restart it.

3. **Check the candidate revision.** Run `check` on the candidate revision using the serving verifier policy:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"hostId":"pds-new","revision":<candidate-revision>}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.checkPdsHost
   ```

   Entryway performs no test write. Verifier policy transitions and reauthorization are refused while a candidate revision is pending.

4. **Review in-flight work.** Run `show --host pds-new` and inspect:
   - `candidate`: lists the candidate revision and which dimensions change (`outbound`, `inbound`, `mode`).
   - `unfinished`: counts claimed incoming migrations and reservations whose destination is this host, and reports the host's existing-stock account import as `import`: `open` while an import session is open, `pending` while no session is open but the host's import has not completed, and `none` once it completes.
   - Managed moves whose **source** is this host: these are not included in `unfinished`, yet promoting the host strands them too.

5. **Promote the candidate.** Write a `0600` request file referencing the candidate's latest passing, unexpired `receiptId`:

   ```json
   {
     "revision": 2,
     "receiptId": "<check-receipt-id>",
     "idempotencyKey": "<unique-key>",
     "configurationApplied": true,
     "restartedBeforeCheck": true
   }
   ```

   Add `"modeDeclared": true` if and only if `stagedIncomingMigration` changes; a missing or surplus `modeDeclared` fails as an invalid request. Then run:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/promote.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.promotePdsHost
   ```
   (Include `"hostId": "pds-new"` in the JSON payload, or promote from `/admin/pds/pds-new`.)

   Promotion updates only the serving revision and the verifier policy's revision. Lifecycle stays unchanged, and health does not carry forward: the host is excluded from new placements until two passing health samples arrive under the new revision (about two health intervals; a single-host fleet refuses signups meanwhile). Between the PDS restart and promotion, administrator calls for existing accounts still use the old credential and may fail.

6. **Optional: Withdraw a pending candidate.** To abandon an unpromoted candidate, use `/admin/pds/pds-new` or write `{"hostId":"pds-new","revision":2,"commandKey":"<unique-key>"}` to a `0600` file and call `withdrawPdsHost`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/withdraw.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.withdrawPdsHost
   ```

   Withdrawal is safe to repeat and restores the serving revision as the staged revision. A withdrawn candidate cannot be checked or promoted.

### Change staged incoming migration mode

A mode change is any successor whose `stagedIncomingMigration` differs from the serving revision. Entryway provides no drain specifically for a restart, upgrade, or mode change.

- Both `stage-successor` and `promote` fail with `PdsModeChangeBlocked` (HTTP 409) while any unfinished work targets the host: a claimed incoming migration, a reserved or dispatched incoming-arrival reservation, an external import, a managed move whose destination is this host, a signup, a standalone signing-key reservation whose operation is incomplete, or an unfinished existing-stock account import on this host (`import` is `open` or `pending`).
- Managed moves whose source is this host are not counted in this block and are stranded as pinned work upon promotion.
- **Unfinished import blocks every successor.** An existing-stock host whose import has not completed (`unfinished.import` is `open` or `pending`) refuses `stage-successor` and `promote` with `PdsModeChangeBlocked` for any change, including a credential-only one. The import session and the accounts it committed are pinned to the serving revision, so a promotion would leave the session unable to take another batch, complete or cancel. Complete the import first; cancelling an import before any account commits closes the session but leaves the host's import pending, so successors stay refused until a later import completes.
- Once unfinished work finishes, the mode change succeeds. Any unclaimed incoming offer prepared under the old revision fails with `ArrivalDestinationChanged`; the user prepares the arrival again once the host is healthy under the new revision.

### Saved work and revision pinning

Promotion never updates revision pins on in-progress work; started work remains on its original revision and never switches credentials:

- **Unclaimed and undispatched work.** Unclaimed incoming offers fail with `ArrivalDestinationChanged`, and reserved but undispatched registration, import, or move reservations on the old revision are refused.
- **Claimed and dispatched work.** Claimed arrivals, dispatched signups, and managed moves (including managed moves where this host is the source) are refused before any further request to the host and stay pending until operator recovery; no CLI command releases them.
- **External imports.** Only an external import's first dispatch checks the serving revision. Subsequent calls are not refused by promotion alone, but they use the destination client's configured origin and administrator password; rotating the PDS password causes later calls to fail until operator recovery (`OperationRecoveryRequired`). Stranded items in `unfinished` also block later mode changes and host retirement.
- **Settled accounts.** Settled accounts and account-scoped operations without a saved revision follow the host's serving revision.

### Rotate the outbound PDS admin password

1. Have the PDS operator generate a new administrator password and deliver it through a protected channel.
2. Wait until `show` reports nothing in `unfinished` (`import` must be `none`) and no managed moves out of the host are active. On an existing-stock host this means finishing its account import first: a credential-only successor is refused while the import is `open` or `pending`.
3. Stage a successor with the new `outboundPassword`, have the PDS operator update the password and restart the PDS, run `check`, and then run `promote`.

Administrator calls for existing accounts fail during the window between the PDS restart and promotion. Any external import still running fails with `OperationRecoveryRequired` once the password changes unless its client configuration matches.

### Rotate or revoke the inbound callback token

To rotate the inbound callback token:

1. Generate 32 random bytes as unpadded base64url (never reused from another host) and deliver it to the PDS operator through a protected channel.
2. Stage a successor with the new `inboundToken`, configure and restart the PDS, run `check`, and run `promote`.

The old token verifies until promotion and the new token verifies afterward. Because the stock check does not exercise the inbound token (`inbound: "unproven"`) and the reference PDS does not send it today, rotating updates only Entryway's stored verifier.

Entryway does not automatically revoke the superseded token. Once nothing needs it, permanently revoke it:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data '{"hostId":"pds-new","revision":<revision>}' \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.revokePdsCallback
```

Revocation applies by token across the host:

- Every stored credential row for that host with the same token is revoked across active, pending, and superseded revisions, so the token is never valid again on that host.
- The command uses global administrator authentication and is safe to repeat to finish a partly revoked host.
- Staging a successor with a revoked or reused token, or promoting a candidate whose token was revoked on another revision, fails with `OperationConflict` (HTTP 409). Omitting `inboundToken` on a successor carries a revoked token forward as revoked and can be staged and promoted normally.
- Revocation does not change the outbound PDS password, prove inbound callbacks, or grant administrator routes. Keep the global administrator password separate from every host's inbound and outbound secrets.

### Limits of the stock check

Entryway verifies a host only through the stock check: service DID, OAuth authorization-server metadata on both URLs, and an authenticated administrator read using the stored password. It cannot detect a different backend placed behind the same URLs that returns the same DID and accepts the same password. Plain restarts and upgrades are not re-checked because health sampling is unauthenticated. Operators confirm PDS builds out of band.

## Drain and retire a host

To retire a PDS host cleanly, drain its accounts onto an eligible destination host, confirm that no placements or open operations remain, explicitly release retained obligations, and then run `lifecycle` with `retire`. Neither `release-retention` nor `retire` contacts any PDS or deletes data or backups.

### Stop new placements or start a managed host drain

You have two draining options:

- **Stop new placements only (`lifecycle` with `"command": "drain"`).** Immediately prevents new accounts from landing on the host without moving existing accounts. Existing accounts and operations keep their saved target.
- **Start an automated host drain (`startPdsDrain`, `POST /xrpc/org.hypercerts.entryway.admin.startPdsDrain` or `/admin/pds/<hostId>`).** Transitions the host to `draining` (stopping new placements) and creates a drain run with one item per live account on the host (excluding `deleted` and `departed` rows).

To start a managed drain, write a `0600` request file containing these exact four fields:

```json
{
  "revision": 1,
  "expectedLifecycleVersion": 1,
  "targetHostId": "pds-new",
  "commandKey": "<unique-key>"
}
```

Call `startPdsDrain` (including `"hostId": "pds-old"` in the JSON payload) or start the drain from `/admin/pds/pds-old`:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/drain-start.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.startPdsDrain
```

`targetHostId` must name an enabled, eligible destination host that can accept accounts immediately. Sending the exact same request again returns the original run.

- `PdsDrainConflict` (HTTP 409) is returned when `commandKey` is reused with different parameters, `targetHostId` equals the source host, or a second run is started while one is active (when naming the current revision and lifecycle version).
- `OperationConflict` (HTTP 409) is returned for a stale `revision` or `expectedLifecycleVersion`, an ineligible `targetHostId`, or an unknown host.

After `startPdsDrain`, Entryway moves active accounts one at a time without user action or further commands:

- Inactive accounts (such as deactivated or `provisioning` accounts) are not moved and report `DrainAccountIneligible`.
- Host drains exclude accounts carrying a persisted departure hold (`account_departure_holds`) on their current hosting generation and refuse drain admission. Entryway cancels any pre-existing unstarted drain item without modifying the account row or revoking credentials.
- A move starts only while the source host is healthy (`sourceReadable`) and the destination can accept accounts (`destinationEligible`). Until both hold, remaining accounts wait without contacting either PDS.
- **Unreadable source hosts.** Planned draining requires a readable source PDS. Recovering from an unreadable host requires the separately approved disaster-recovery procedure; changing placement metadata or host lifecycle state cannot restore unavailable repositories.
- **Staged incoming transfers.** Draining a staged destination stops new placements while preserving the pinned recovery path (session refresh, source-head reapproval, signed handoff, and activation) for any already-claimed incoming transfer. The unfinished transfer keeps its `provisioning` placement and reservation, blocking host retirement until all reservations and retention obligations are resolved.

### Monitor or cancel a drain run

Inspect the active run (or the most recent run if none is active) on `/admin/pds/pds-old` or with `getPdsDrain` (`GET /xrpc/org.hypercerts.entryway.admin.getPdsDrain?hostId=pds-old`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsDrain?hostId=pds-old"
```

A host with no drain run returns `{"drain":null}`. Otherwise, the response includes:

- Run identity and state: `hostId`, `id`, `state` (`active`, `cancelled`, or `complete`), `targetHostId`, and `version`.
- Item counts (`counts`): `pending` (waiting to start), `admitted` (started and unfinished), `complete` (moved), `cancelled`, and `abandoned`.
- `finishing`: `0` unless `state` is `cancelled`, in which case it equals the count of `admitted` moves still finishing (included on `drain-start` and `drain-cancel` responses as well).
- `errors`: up to 50 accounts carrying an error, each with `did` and `errorCode`.
- `gate` (for active runs): `sourceReadable` and `destinationEligible`.

`show --host <host-id>` includes the same `drain` status alongside `retirement`.

To cancel an active drain run (`cancelPdsDrain`, `POST /xrpc/org.hypercerts.entryway.admin.cancelPdsDrain` or `/admin/pds/pds-old`), write a `0600` file with `"hostId"`, the run's exact `drainId`, and current `expectedVersion`:

```json
{
  "hostId": "pds-old",
  "drainId": "<run-id>",
  "expectedVersion": 1
}
```

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
  --data @/secure/drain-cancel.json \
  https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.cancelPdsDrain
```

Cancellation is forward-only and bound to the named run:

- Replaying the exact cancel request returns that cancelled run even after a later `drain-start`, and cannot cancel another run.
- `PdsDrainConflict` (HTTP 409) is returned for another host's run, an unknown run, a mismatched `expectedVersion`, or a non-active run.
- Pending accounts remain on the source host. Admitted moves that have reserved, signed, and written nothing (including moves refused by the destination after admission) are marked `abandoned` with nothing sent to either PDS, so a later `drain-start` can move them once the destination is eligible. Moves past reservation finish normally; nothing moves back.
- The host stays in `draining`. `lifecycle` with `enable` fails with `PdsDrainConflict` while a drain run is active; after cancelling, `enable` restores placement even while `finishing` moves complete, or you can start a new drain run.

### Inspect retirement blockers and reference reconciliation

Before releasing retention or retiring a host, inspect blockers on `/admin/pds/pds-old` or with `getPdsRetirement` (`GET /xrpc/org.hypercerts.entryway.admin.getPdsRetirement?hostId=pds-old`):

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" \
  "https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getPdsRetirement?hostId=pds-old"
```

`retirement-status` reports:

- `placements`: counts of `active`, `deactivated`, and `provisioning` accounts on the host.
- `departureHolds`: count of distinct DIDs carrying a persisted departure hold on the host.
- `operations`: counts of `claimedArrivals`, `outboundMoves`, `uncertainAttempts`, and `drain` (`none` or `active`).
- `obligations`: retained counts for `retainedSources`, `reservedKeys`, and `deletedAccounts`.
- `released`: the latest retention release record (including `current: true` or `false`), or `null`.
- `references`: `mapped` when checks pass, `blocked` when placements, departure holds, or retained obligations block retirement, or `unmapped` when unrecognized records remain. Releasing retention clears `blocked` to `mapped` only when retained obligations alone block the host.

`show --host <host-id>` includes `retirement` with counts plus up to 20 sample DIDs for placed accounts, outbound moves, retained copies, and departure holds.

The `retire` lifecycle command fails with `PdsRetirementBlocked` (HTTP 409) while any of the following remain on the host:

- Any placed account (`placements`: active, deactivated, or provisioning) or active departure hold (`departureHolds`).
- Any unfinished operation (`operations`): reserved or claimed signup, import, or arrival; unfinished move into the host; outbound move neither complete nor refused; unfinished standalone signing-key reservation; request to the host with unknown outcome; or an active drain run. (A cancelled drain run does not block by itself, though any `finishing` move it left does.)
- Any unreleased retained obligation: inactive source copies of accounts that moved away or publicly departed (`retention.retainedSources`), unused reserved keys including unused keys left by recovered moves into the host and completed standalone signing-key reservations (`retention.reservedKeys`), or rows of deleted accounts (`deletedAccounts`).

Reference reconciliation governs how authority records affect both associating new hosts and retiring existing hosts once the registry is serving:

- **Records that do not block unrelated hosts.** Reference checks skip moved-account repository and blob copy payloads and session state so cost does not scale with moved account data. None of the following block associating or retiring unrelated hosts:
  - Ordinary sign-in flows, OAuth requests, tokens, and grants, password sessions, security challenges, versions, and limits, email-change and invite records, rate limits, queued mail of any purpose, and sandbox synthetic test-client rows (`client:`).
  - Completed password or email changes and operator custody refreshes (which write no host reference).
  - Completed registry signups with signed genesis and linked custody evidence, signups refused by an ineligible host (settled on refusal with no pending operation), completed handle changes, completed account status changes or deletions, signatures made for an account's holder (completed or refused after its custody was observed), completed managed moves (owner-initiated, drain-initiated, return moves, or recovered moves), and managed moves refused at admission or abandoned before starting.
- **Host history asymmetry.** Completed handle changes, status changes, deletions, post-reservation refused signups, and refused or abandoned moves count as history on the host they involved. They do not block retiring that host, but they keep blocking association of a new host with that historical identity or address.
- **Completed managed moves.** The destination counts as the account's current host (blocking both association and retirement while the account remains placed), and the source stays blocked until its inactive copy (`retainedSources`) is released. If a destination move recovered with a second key after publishing, the first unused key counts under `retention.reservedKeys` on the destination until released.
- **Settled public departures and persisted departure holds.** Departure receipts and active holds apply only to their source host and never block unrelated hosts:
  - **Settled departures.** After settlement, the account row stays on its source host with status `departed`, paired with a departure receipt. The reference proof decodes both as `retention` references, refusing source-host retirement until an operator releases retention.
  - **Returned accounts.** After return, `hosting_generation` increments and historical `account_departures` receipts remain valid audit records. Same-host return reclaims `source_host_id` as `placement` (clearing `retention.retainedSources`), while different-host return keeps `retention` until retention release.
  - **Persisted departure holds.** When a partial or non-qualifying departure writes an `account_departure_holds` row, the reference proof decodes it as a `placement` reference on its source host. An active hold blocks retiring the source host unconditionally, even after a retention release.
- **Records that still fail closed.** Associating or retiring any host remains blocked (HTTP 409 `OperationConflict`, internally `PdsEnrollmentReferencesUnmapped` when unrecognized) while any of these exist:
  - An unfinished managed move.
  - A recorded incoming arrival claim or external import. Entryway-signed moves also call `reserveKemKey` right after `reserveSigningKey` under the same operation (`incoming-kem-reservation`, `external-target-kem-key`, `reserve-target-kem-key:<head>`), and arrivals store the reserved key in `arrival_reservations.kem_key`.
  - An unfinished standalone `reserveSigningKey` reservation, or one bound to an account's DID. A standalone `reserveSigningKey` without a DID has no protocol correlation ID, so a lost response can leave an uncertain allocation and a retry can allocate another key; draining does not erase them. Once completed, an unbound standalone signing-key reservation counts as a retained obligation (`retention.reservedKeys`) on its host until released, while keeping that address blocked for new association.
  - Older signup records without signed genesis and linked custody evidence, independent user-authorized PLC signing evidence outside mapped history, or any record the reference proof does not recognize.

### Release retained obligations and retire the host

Before releasing retention, confirm the host is in `draining` or `disabled` state and `retirement-status` shows zero placements, zero unfinished operations, no active drain run, and `references` is not `"unmapped"`. While any retained obligation (`retainedSources`, `reservedKeys`, or `deletedAccounts`) remains unreleased, `retirement-status` reports `references: "blocked"`; releasing retention clears those blocks so `references` becomes `"mapped"` for retirement.

1. Write a `0600` request file containing these exact four top-level fields, copying `expectedLifecycleVersion` from `show` (`host.lifecycleVersion`) and all three `expectedObligations` counts from `retirement-status` or `show`, and setting every acknowledgement to boolean `true`:

   ```json
   {
     "expectedLifecycleVersion": 2,
     "expectedObligations": {
       "retainedSources": 3,
       "reservedKeys": 0,
       "deletedAccounts": 1
     },
     "acknowledgements": {
       "returnNoLongerPossible": true,
       "operatorOwnsPdsDataAndBackups": true,
       "spacesDataNotCarried": true
     },
     "commandKey": "<unique-key>"
   }
   ```

   The three acknowledgements confirm that:
   - `returnNoLongerPossible`: moved accounts cannot return to this host.
   - `operatorOwnsPdsDataAndBackups`: retained copies of moved and publicly departed accounts on this host and their backups remain with the operator; nothing is erased by releasing or retiring.
   - `spacesDataNotCarried`: Spaces data on this host was not carried by the moves.

   Missing fields, extra fields, or non-`true` acknowledgements fail with HTTP 400.

2. Call `releasePdsRetention` (`POST /xrpc/org.hypercerts.entryway.admin.releasePdsRetention`, including `"hostId": "pds-old"` in the JSON payload) or submit the retention release form on `/admin/pds/pds-old`:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/release-retention.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.releasePdsRetention
   ```

   Exact retries return the first release record. `PdsRetentionConflict` (HTTP 409) is returned (writing nothing) if any count differs from current host state, the host is not `draining` or `disabled`, placements or open operations remain, `expectedLifecycleVersion` is stale, or `commandKey` was reused with another request.

   After a release:
   - The host cannot be enabled again (`lifecycle` with `enable` fails with `PdsRetentionConflict`); the only next lifecycle step is `retire`.
   - If a new retained copy, reserved key, or deleted-account row appears after the release, `show.retirement.retention.released.current` becomes `false` and `retire` refuses again until a new release covers the updated counts.
   - Deleted-account rows continue naming the host after release, so associating a new host at that address stays refused.

3. Re-run `retirement-status` and confirm `released.current: true` and `references: "mapped"` (along with zero placements, zero unfinished operations, no active drain run, and `draining` or `disabled` state).

4. Retire the host with `lifecycle`, using the current `revision` and `lifecycleVersion` from `show`:

   ```json
   {
     "command": "retire",
     "revision": 1,
     "expectedLifecycleVersion": 2,
     "commandKey": "<unique-key>"
   }
   ```

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data @/secure/retire.json \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.transitionPdsLifecycle
   ```
   (Include `"hostId": "pds-old"` in the JSON payload, or retire from `/admin/pds/pds-old`.)

Retirement stops new health probes and stale-monitoring sweeps for the host while preserving prior incident records. Neither `release-retention` nor `retire` sends requests to any PDS or deletes data. Inactive copies of moved accounts and their backups stay on the PDS, and deleted-account rows stay in Entryway; managing or deleting PDS data and backups remains the operator's responsibility.

## Rotate the registry keyring

To retire an old registry encryption key without disrupting health, lifecycle, or placement:

1. Add the new 32-byte base64 key to the keyring file (or `PDS_REGISTRY_KEYRING` variable) on every Entryway node, keep the old key in `keys`, set `activeKeyId` to the new key ID, and restart the nodes one at a time. **While nodes differ, do not stage hosts or successor revisions and do not run `rewrapKeyring`.** A credential written by a restarted node is encrypted under the new key, and a node that does not hold that key yet then takes itself out of service (see [If a node is left behind](#if-a-node-is-left-behind)). Continue only when every node reports the new `fingerprint.keyring.activeKeyId`, both key IDs in `keyIds`, and the same `keyChecks` value for each key (see [Compare what each node loaded](deployment.md#compare-what-each-node-loaded)). Equal key IDs with different `keyChecks` mean two nodes hold different keys under one name, for example two keyrings generated separately: give every node the same keyring file before you go on.

2. Run `rewrapKeyring` once against any node from `/admin/authority` or via XRPC (it re-encrypts the shared authority rows across every host and revision, the Resend webhook signing secret if one is stored, and a PDS rotation key held while a PLC key rotation is open):

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"activeKeyId":"<new-key-id>"}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.rewrapKeyring
   ```

   `rewrapKeyring` returns `rewrapped`, `alreadyCurrent`, `conflicts`, and `retiredReplays`. It is safe to repeat or run concurrently. If `conflicts` is nonzero (a row changed during re-encryption), run `rewrapKeyring` again.

   If the node that answered has not loaded the new active key, `rewrapKeyring` fails with `PdsRegistryKeyringMismatch` (HTTP 409) and changes nothing. The ingress chose that node, so run the command with `-si` in place of `-fsS`, to see the status line and the `x-entryway-instance` header of the answer:

   ```sh
   curl -si -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"activeKeyId":"<new-key-id>"}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.rewrapKeyring | grep -i '^HTTP/\|^x-entryway-instance'
   ```

   After a 409, go back to the comparison in step 1, find the node whose `fingerprint.keyring.activeKeyId` differs, and restart it with the new keyring. Do not call `rewrapKeyring` again to look for it.

3. Inspect keyring status on `/admin/authority` or via `getKeyringStatus` until `referencedKeyIds` lists only the new key:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getKeyringStatus
   ```

   If the old key is listed again, a node whose active key is still the old one wrote a new row: compare `fingerprint.keyring.activeKeyId` on every node, restart the node that differs, and run `rewrapKeyring` again.

4. Remove the old key from the keyring on every node and restart the nodes one at a time. A node whose keyring lacks a key that is still referenced refuses to start with `PdsRegistryKeyUnavailable`; the other nodes keep serving. Put the key back, finish step 3, and try again. The step is done when every node reports only the new key in `keyIds`.

After removing the old key, an exact replay of a `stage` request submitted before the rotation fails with `PdsHostIdempotencyConflict`, reported over HTTP as `OperationConflict`.

### If a node is left behind

- **What happens.** With several nodes, each node checks every `PDS_HEALTH_INTERVAL_MS` that its keyring holds every key in `referencedKeyIds`. A node that lacks one stops being ready: `/_readyz` answers 503 `unavailable`, it refuses every request with 503, including `/_ready`, and the ingress withdraws it. The other nodes keep serving. It stays that way until you restart it.
- **How to find it.** Its log has a `registry.keyring.unavailable` line with `missingCount` and `referencedKeyIds`; its `entryway.started` line shows the `keyIds` it loaded. An administrator command that reached the missing key before the node withdrew failed with `PdsRegistryKeyUnavailable` (HTTP 503). Other requests that need a stored password can still fail until the next check; they get no new code.
- **Recovery.** Restart that node with a keyring that holds every referenced key, then continue the rotation at the step you were on.
- **If every node is withdrawn,** no running node holds some referenced key, and the ingress answers 503 for everything.
  - How it happens: the only nodes that held a newly active key were removed, or rolled back to the old keyring, after they wrote under it (a staged host, a successor revision, `rewrapKeyring`); or a stray process with another keyring wrote to the shared database. Never remove the last node that holds a key listed in `referencedKeyIds`; roll forward instead.
  - How to find the key: `/_ready` and the administrator commands are refused in this state. Read `referencedKeyIds` from a node's `registry.keyring.unavailable` log line and compare it with the `keyIds` in its `entryway.started` line; the missing key is the difference.
  - Recovery: put the key with that ID and those exact bytes back into the keyring of the nodes and restart them. A keyring without it does not start either. If the key bytes are lost, restore the database from a backup taken before the row was written.
- **The same key ID with different key bytes is a different failure.** The node starts, stays ready and is not withdrawn, but it cannot read stored credentials. `fingerprint.keyring.keyChecks` shows it, and so does the digest. Give that node the keyring file the other nodes use and restart it.
