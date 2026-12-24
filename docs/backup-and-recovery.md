# Backup, restore, signing keys, and rollback

This guide defines what Entryway operators must back up, what a restore recovers, how to rotate or recover each signing key, how to restore across all supported topologies, and how to roll back a release.

Entryway coordinates identity, sessions, and host placement across unmodified stock Bluesky reference PDS instances (`ghcr.io/bluesky-social/pds:0.4.7001`, `@atproto/pds` `0.7.1`). Restoring Entryway alone never restores repository commits or blobs stored on a PDS, and restoring a backup never rewinds operations already published to the external PLC directory.

## Supported topologies and recovery bounds

Entryway supports three deployment topologies. Each topology has different database backup mechanics and recovery boundaries.

The following table summarizes backup sources, multi-node limits, and declared operational bounds across topologies:

| Topology | Entryway database | Multi-node ingress | Primary backup mechanism | Fail-closed restore boundary |
| --- | --- | --- | --- | --- |
| SQLite single-node | `$STATE_DIRECTORY/account-authority.sqlite` (WAL mode) | Single node (`Recreate` strategy) | Online SQLite backup (`scripts/authority-backup.mjs backup`) or quiesced copy | Rejects corrupt pages (`DatabaseIntegrityConflict`), foreign-key errors (`SchemaConflict`), and wrong authority identity (`AuthorityIdentityConflict`) |
| PostgreSQL single-node | Dedicated PostgreSQL 18 database (`DATABASE_URL`) | Single node | Logical dump (`pg_dump -Fc`) or continuous WAL archiving / PITR | Rejects schema drift (`SchemaConflict`), missing keyring IDs (`PdsRegistryKeyUnavailable`), and wrong authority identity (`AuthorityIdentityConflict`) |
| PostgreSQL multi-node | Shared PostgreSQL 18 database (`DATABASE_URL`) | Shipped Caddy ingress (`ingress/Dockerfile`) balancing over explicit replica upstreams via `/_readyz` | Same PostgreSQL backup; stop all replicas before restoring into isolated storage | Every replica must converge on one `fingerprint.digest`; stale replicas withdraw `/_readyz` with HTTP 503 on schema or keyring drift |

> [!IMPORTANT]
> Local rehearsals in containers or k3s verify application, database, ingress, and key procedures using isolated local volumes. They do **not** qualify off-site disaster recovery: production environments still require encrypted off-site backups, separate access control for offline recovery keys, tested cross-region restores, and retention policies.

Default process shutdown and readiness bounds apply during planned stop, rotation, and rollback operations:

- **Readiness withdrawal:** `SHUTDOWN_WITHDRAWAL_MS` (default `5000` ms) keeps serving while `/_readyz` returns HTTP 503 so ingress stops routing new requests before connections close.
- **Graceful shutdown:** `SHUTDOWN_TIMEOUT_MS` (default `15000` ms, pod `terminationGracePeriodSeconds >= 25`) drains in-flight requests and stops background workers cleanly.
- **Database probe:** `DATABASE_PROBE_TIMEOUT_MS` (default `2000` ms) bounds `/_readyz` database checks.
- **Multi-node keyring detection:** `PDS_HEALTH_INTERVAL_MS` (default `10000` ms) bounds how quickly a lagging replica withdraws `/_readyz` when another node rewraps credentials under an unknown key ID.

## Backup contents and recoverable data point

A complete recovery point requires four separate backup components taken as close together as possible.

### Entryway authority database

The authority database (63 Drizzle-managed tables plus `schema_identity`, `schema_identity_cutover`, and `__drizzle_migrations`) stores:

- **Account authority and login bindings:** `accounts`, `handle_claims`, `email_claims`, `account_bindings`, `backup_emails`, `account_departures`, and `account_departure_holds`.
- **Browser and protocol sessions:** Better Auth tables (`user`, `session`, `account`, `verification`), OAuth 2.1 tokens/grants/devices/replay state (`key_value_state` `oauth:*`), and legacy XRPC credentials/sessions (`key_value_state` `legacy:*`).
- **PDS fleet registry:** `pds_hosts`, `pds_host_revisions`, `pds_host_manifests`, `pds_host_credentials` (AES-256-GCM encrypted), `pds_host_verifier_policies`, `pds_host_checks`, `pds_host_enrollment_events`, `pds_host_drains`, `pds_host_retention_releases`, `pds_host_imports`, and `pds_host_key_rotations`.
- **Resumable operations and transfer state:** `authority_operations`, `operation_admissions`, `external_operation_attempts`, `active_did_transfers`, `pds_placement_reservations`, `mail_outbox`, incoming `arrivals` (plus `arrival_code`, `arrival_reservations`, `arrival_signed_operations`, `arrival_replay`, `arrival_attempts`, `arrival_families`), PLC `custody_*` tables, and managed-move journals and snapshots (`key_value_state` `migration:operations`, `migration:history`, `migration:snapshots`).

> [!WARNING]
> Authority database backups contain live OAuth refresh tokens, Better Auth sessions, password hashes, managed-move repository snapshots, and keyring-encrypted PDS credentials (including an imported PDS's PLC rotation key if backed up while an onboarding key rotation is open). Encrypt backups at rest, restrict access, and never copy dumps into logs or reports.

### Entryway configuration and secrets

Back up the deployment's immutable service configuration (`entryway.env` or secret-manager equivalent) separately from the database:

- **Authority identity:** `OAUTH_ISSUER_URL`, `SERVICE_DID`, `OAUTH_CLIENT_URL`, `SERVICE_HANDLE_DOMAINS`, `PLC_DIRECTORY_URL`.
- **Signing and encryption secrets:** `JWT_SIGNING_KEY_JWK`, `JWT_PUBLIC_KEY_HEX`, `PLC_ROTATION_KEY_HEX`, `PLC_ROTATION_KEY_DID`, `PLC_RECOVERY_KEY_DID`, `HISTORICAL_PLC_ROTATION_KEY_DIDS`, `HISTORICAL_PLC_RECOVERY_KEY_DIDS`, `OAUTH_DPOP_SECRET`, `BETTER_AUTH_SECRET`, `ADMIN_PASSWORD`, and `PDS_REGISTRY_KEYRING` (or `PDS_REGISTRY_KEYRING_FILE`).
- **Verifier and delivery config:** `PDS_REGISTRY_TARGETS`, `PDS_REGISTRY_CA`, `PDS_HEALTH_CONTACTS`, and SMTP settings.
- **Offline PLC recovery private key (`recovery.txt`):** Store completely offline in separate custody. Never mount or copy it onto an Entryway host.

### Hosting PDS storage and secrets

Each stock PDS (`ghcr.io/bluesky-social/pds:0.4.7001`) holds data that Entryway does not replicate:

- **PDS databases:** `account.sqlite` (actor status, deactivation, repo roots, Spaces migration state), `sequencer.sqlite` (firehose log), and `did_cache.sqlite` (regenerable cache).
- **Per-actor stores and private repository keys:** `actors/<sha256(did)[0..2]>/<did>/store.sqlite` (MST blocks, records, preferences, Spaces), raw private secp256k1 repository key (`key`), raw private P-256 KEM key (`kem_key`), and pending `reserved_keys/` / `reserved_kem_keys/`.
- **Blobs:** `blobs/<did>/<cid>` on disk (`PDS_BLOBSTORE_DISK_LOCATION`) or the configured S3 bucket (`PDS_BLOBSTORE_S3_*`).
- **PDS environment secrets:** `PDS_JWT_SECRET`, `PDS_ADMIN_PASSWORD`, `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX`, `PDS_ENTRYWAY_ADMIN_TOKEN`, and Entryway public trust settings.

### Saved transfer data

Transfer state spans two locations depending on transfer type:

- **Managed PDS-to-PDS moves:** Move journals (`migration:operations`, `migration:history`) and base64 CAR/blob snapshots (`migration:snapshots`) reside inside the Entryway authority database.
- **Staged incoming arrivals:** Arrival state, `approved_rotation_keys`, optional `recovery_key`, `arrival_reservations`, and recorded `arrival_signed_operations` live in Entryway's database, while imported repository blocks and blobs sit on the destination PDS (deactivated) until PLC cutover and activation complete.

### Recoverable data point and consistency limits

Restoring Entryway and PDS backups recovers account bindings, placements, protocol state, repository records, blobs, and resumable operations to the backup timestamp, subject to three boundaries:

- **Post-backup writes and signups are lost** unless recovered from WAL/PITR or later PDS copies.
- **OAuth refresh-token continuity is not universal across database restores.** Because OAuth refresh tokens rotate on single use, any client that refreshed after the backup holds a token unknown to the restored database (`invalid_grant`) and must re-authorize. Replaying a pre-rotation token revokes the token family.
- **External PLC directory history never rolls back.** If a DID updated on PLC after the backup (for example a handle change, departure, or staged arrival cutover), the restored Entryway observes the newer PLC head and requires reconciliation before continuing.

## Back up and verify authority state

Entryway ships `scripts/authority-backup.mjs` inside the container image (`/app/scripts/authority-backup.mjs`) for WAL-safe SQLite backups and read-only verification on both SQLite and PostgreSQL.

### Back up SQLite single-node

Run an online SQLite backup while Entryway is running or quiesced. The command writes a `0600` file, checks `PRAGMA integrity_check` and `PRAGMA foreign_key_check`, verifies authority identity and keyring decryption, and prints a secret-free JSON summary.

```sh
node scripts/authority-backup.mjs backup \
  --sqlite "$STATE_DIRECTORY/account-authority.sqlite" \
  --output /secure-backups/authority-backup.sqlite \
  --keyring-file "$PDS_REGISTRY_KEYRING_FILE" \
  --issuer "$OAUTH_ISSUER_URL" \
  --service-did "$SERVICE_DID" \
  --jwt-public-key-hex "$JWT_PUBLIC_KEY_HEX" \
  --plc-rotation-key-did "$PLC_ROTATION_KEY_DID"
```

### Back up PostgreSQL (single-node and multi-node)

Use PostgreSQL's custom-format dump (`pg_dump -Fc`) for logical backups, or WAL archiving for point-in-time recovery. After restoring into a staging or isolated verification database, run `verify` in read-only mode to confirm schema identity, authority identity, active host trust, and real AES-256-GCM decryption of every encrypted credential row:

```sh
pg_dump -Fc -f /secure-backups/authority.dump "$DATABASE_URL"

pg_restore --exit-on-error --dbname "$RESTORED_DATABASE_URL" /secure-backups/authority.dump

node scripts/authority-backup.mjs verify \
  --backend postgresql \
  --database-url "$RESTORED_DATABASE_URL" \
  --keyring-file "$PDS_REGISTRY_KEYRING_FILE" \
  --issuer "$OAUTH_ISSUER_URL" \
  --service-did "$SERVICE_DID" \
  --jwt-public-key-hex "$JWT_PUBLIC_KEY_HEX" \
  --plc-rotation-key-did "$PLC_ROTATION_KEY_DID"
```

### Back up stock PDS storage

Quiesce the stock PDS container before archiving `/pds` (or snapshot the underlying filesystem/volume atomically) so `account.sqlite`, `sequencer.sqlite`, every per-actor `store.sqlite`, `key`, `kem_key`, and disk blobs capture a consistent point. If the PDS uses S3 for blobs, enable bucket versioning or replicate blobs alongside the PDS database backup.

### Fail-closed guards on missing or mismatched state

Startup and verification fail closed rather than inventing authority or serving corrupt state:

| Condition | Where detected | Error code / behavior |
| --- | --- | --- |
| Restored DB belongs to a different `OAUTH_ISSUER_URL` or `SERVICE_DID` | Startup (`src/main.mjs`) and `authority-backup.mjs verify` | Refuses startup with `AuthorityIdentityConflict` |
| Restored DB has a newer or unrecognized schema | Startup and `/_readyz` probe | Refuses startup with `SchemaConflict`; running older replicas answer HTTP 503 on `/_readyz` |
| Corrupt or truncated SQLite file, or broken SQLite foreign keys | Startup (`openDatabase`) and `authority-backup.mjs verify` | Refuses startup with `DatabaseIntegrityConflict` or `SchemaConflict` |
| Missing `PDS_REGISTRY_KEYRING` key ID | Startup and multi-node runtime loop | Refuses startup with `PdsRegistryKeyUnavailable`; lagging multi-node replicas withdraw `/_readyz` with HTTP 503 |
| Same keyring ID with wrong key bytes | `authority-backup.mjs verify`, `/_ready` `fingerprint.keyring.keyChecks`, and credential reads | Pre-cutover `verify` fails with `InvalidPdsRegistryCredential`; live reads fail closed and `keyChecks` exposes replica skew |
| Mismatched `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` vs active host manifests | `/_ready` `custody.trustMismatchedHostIds`, placement, and arrivals | Lists mismatched hosts on `/_ready`; refuses new placements (`PdsLifecycleIneligible`), authenticated host mutations, and pending arrival continuation (`409 OperationConflict`) until keys are restored or `"trust"` successor revisions are promoted |

## Signing-key inventory and rotation procedures

Entryway and its managed PDS fleet separate five signing-key roles (in addition to `PDS_REGISTRY_KEYRING`, whose two-phase rotation is documented in [Rotate the registry keyring](pds-registry.md#rotate-the-registry-keyring)).

The following table summarizes all five signing-key classes, their custody boundaries, and the impact of rotation:

| Key class | Location and variable | Scope | Rotation type | Impact on outstanding tokens and sessions |
| --- | --- | --- | --- | --- |
| OAuth and JWT issuer key | Entryway `JWT_SIGNING_KEY_JWK` + `JWT_PUBLIC_KEY_HEX`; projected to every PDS as `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` | Signs OAuth `at+jwt`, legacy `accessJwt`/`refreshJwt`, internal PDS tokens, staged-arrival service JWTs, and HMAC legacy app passwords | Coordinated cutover (stock PDS holds one verify key; no zero-downtime overlap) | Old OAuth access tokens fail at PDS (`401 invalid_token`) and legacy access tokens fail (`400 InvalidToken`); **OAuth refresh tokens survive** and mint working tokens; **legacy `refreshJwt`s (`400 InvalidToken`) and Entryway-created app passwords (`401 AuthenticationRequired`) fail**; Better Auth browser sessions and imported scrypt app passwords survive |
| Entryway hot PLC key | Entryway `PLC_ROTATION_KEY_HEX` + `PLC_ROTATION_KEY_DID`; projected to every PDS as `PDS_ENTRYWAY_PLC_ROTATION_KEY` | Routine PLC operations (lowest priority slot in `[user?, offline, hot]`) | Planned PLC update via `scripts/rotate-plc-keys.mjs --role hot` or offline compromise recovery + `"trust"` successor promotion | No impact on OAuth, legacy, or browser tokens; pending arrivals recorded under the old hot key fail closed until drained or reconciled |
| Operator offline recovery key | Public `PLC_RECOVERY_KEY_DID` in Entryway; private key offline in `recovery.txt` | High-priority operator recovery slot in `[user?, offline, hot]` | Offline PLC update via `scripts/rotate-plc-keys.mjs --role offline` + `HISTORICAL_PLC_RECOVERY_KEY_DIDS` | No impact on OAuth, legacy, or browser tokens |
| Optional user rotation key | Supplied per account at signup, incoming migration, or authorized PLC update; public `did:key` only | Highest priority (`index 0`) in `[user, offline, hot]` | User-initiated via `requestPlcOperationSignature` → `signPlcOperation` → `submitPlcOperation`, or independent external PLC operation | No impact on Entryway sessions unless the user moves the DID away from Entryway |
| PDS repository signing key (`#atproto`) | Private secp256k1 key strictly inside hosting PDS actor store | Signs MST repository commits for one DID | Managed PDS-to-PDS move (`move-between-pds` / host drain) or fresh-PDS CAR/blob recovery | Preserves existing OAuth grants and browser sessions; client/AppView resolves new `#atproto` key from PLC |

> [!NOTE]
> `OAUTH_DPOP_SECRET` and `BETTER_AUTH_SECRET` are symmetric deployment secrets rather than asymmetric signing keys. Keep both identical across every replica (verify via `/_ready` `fingerprint.secrets.dpop` and `fingerprint.secrets.session`). Rotating `OAUTH_DPOP_SECRET` causes one `use_dpop_nonce` retry; rotating `BETTER_AUTH_SECRET` invalidates Better Auth cookies, in-flight email confirmation codes, and exact replay of password-bearing incoming arrivals.

### Rotate or roll back the OAuth and JWT issuer key

Because stock PDS `0.4.7001` accepts a single `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`, issuer-key rotation is a coordinated cutover rather than a zero-downtime overlap.

1. **Generate the replacement secp256k1 key pair** and confirm no active host imports are running.
2. **Update Entryway nodes** with the new `JWT_SIGNING_KEY_JWK` and `JWT_PUBLIC_KEY_HEX` and restart every node.
   - During this issuer-only skew window, verify every replica reports the identical new `fingerprint.signing.jwtPublicKeyHex` and `custody.trustMismatchedHostIds` lists every associated PDS.
   - **Entryway** immediately rejects pre-rotation OAuth (`401 invalid_token`) and legacy (`401 InvalidToken` / `400 InvalidToken`) access and refresh tokens plus Entryway-created app passwords (`401 AuthenticationRequired`), while refusing new account placements (`409 PdsLifecycleIneligible`) and authenticated host mutations.
   - **Stock PDSes** still accept pre-rotation access tokens until expiry and reject newly minted access tokens (`401 invalid_token` for OAuth DPoP tokens; `400 InvalidToken` for legacy Bearer tokens).
3. **Project `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`** to every managed PDS and restart each PDS.
4. **Promote a `"trust"` successor revision** on every associated PDS host so active manifests record the new key:
   - Stage the host's unchanged configuration (`POST /admin/pds-registry/hosts` with empty `credentials: {}` and current `expectedRevision`; Entryway records `changes: ["trust"]`).
   - Run the outbound check (`POST /admin/pds-registry/hosts/:hostId/check`).
   - Promote the checked revision (`POST /admin/pds-registry/hosts/:hostId/promote` with `configurationApplied: true` and `restartedBeforeCheck: true`).
5. **Verify fleet convergence:** Confirm `/_ready` reports `custody.trustMismatchedHostIds: []` on every replica, OAuth refresh tokens mint working access tokens for direct PDS writes, and new account signups succeed.
6. **To roll back to the previous JWT key:** Restore the original `JWT_SIGNING_KEY_JWK` and `JWT_PUBLIC_KEY_HEX` on all Entryway nodes, restore `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` on all PDSes, and promote another `"trust"` successor revision on each host. Pre-rotation OAuth refresh tokens, unrotated legacy refresh tokens, and Entryway-created app passwords resume working (`200`); once Entryway and the PDS fleet return to the original verification key, access or legacy tokens signed under the aborted key no longer verify (local rehearsals verified restoration of pre-rotation tokens directly).

### Rotate or recover the Entryway hot PLC key

Never discard an old Entryway hot PLC key before updating existing DIDs or verifying offline recovery access, and always add retired hot keys to `HISTORICAL_PLC_ROTATION_KEY_DIDS` so departure attribution never mistakes a retired managed key for a user key.

#### Planned hot-key rotation

1. **Drain or complete** any active incoming arrivals and pending registrations pinned to the old hot key.
2. **Dry-run and rotate managed DIDs on PLC** using the old hot key via `scripts/rotate-plc-keys.mjs` (passing the private key only through a `0600` file in `PLC_SIGNING_KEY_FILE` or environment variable `PLC_SIGNING_KEY_HEX`, never as a command-line argument):

   ```sh
   PLC_SIGNING_KEY_FILE=/secure/old-hot.key \
   node scripts/rotate-plc-keys.mjs \
     --plc-url "$PLC_DIRECTORY_URL" \
     --role hot \
     --old-key "$OLD_PLC_ROTATION_KEY_DID" \
     --new-key "$NEW_PLC_ROTATION_KEY_DID" \
     --dids-file /secure/managed-dids.txt
   ```

   The script replaces the old hot key in place, preserves `[optional user, operator offline, new hot]` priority order, sends `If-Match: "<prev>"`, and re-reads the PLC directory head to confirm each update.
3. **Update Entryway and PDS configuration:** Set the new `PLC_ROTATION_KEY_HEX` and `PLC_ROTATION_KEY_DID` on every Entryway node, append `$OLD_PLC_ROTATION_KEY_DID` to `HISTORICAL_PLC_ROTATION_KEY_DIDS`, update `PDS_ENTRYWAY_PLC_ROTATION_KEY` on every managed PDS, and restart.
4. **Promote a `"trust"` successor revision** on every associated PDS host (stage → check → promote) and confirm `/_ready` reports `custody.trustMismatchedHostIds: []`.
5. **Verify:** Run a handle change on a migrated account (confirming the new hot key signs cleanly) and verify the old hot key is rejected by PLC.

#### Compromise recovery using the operator offline key

If the Entryway hot PLC key is lost or compromised:

1. **Stop all Entryway replicas** immediately to halt rogue signing.
2. **Revoke the compromised hot key with the offline recovery key:**
   - When no rogue PLC operations have been published, run `PLC_SIGNING_KEY_FILE=/offline/recovery.key node scripts/rotate-plc-keys.mjs --role hot --old-key ... --new-key ...`. This appends a replacement operation on top of the current canonical head (`If-Match: "<head>"`), preserving `[user?, offline, new hot]` slot priority.
   - If an attacker already published unauthorized hot-key operations within PLC's 72-hour recovery window, submit a PLC recovery fork signed by the offline key referencing the last pre-compromise predecessor CID (`prev`) directly to the PLC directory first so the higher-priority offline key nullifies the unauthorized branch (unless an index-0 user key supersedes it), then continue the fleet cutover.
3. **Update Entryway (`PLC_ROTATION_KEY_HEX`, `PLC_ROTATION_KEY_DID`, `HISTORICAL_PLC_ROTATION_KEY_DIDS`) and PDS (`PDS_ENTRYWAY_PLC_ROTATION_KEY`),** restart, and promote `"trust"` successor revisions on every PDS.

### Rotate or use the operator offline recovery key

Keep the offline recovery private key out of Entryway environments, Kubernetes Secrets, and logs at all times.

- **Emergency operator recovery (Entryway stopped):** For accounts without a user key (`[offline, hot]`), sign a PLC update with the offline private key pointing the DID to a healthy replacement PDS and verification method. Once published, Entryway's hot key is locked out if removed from `rotationKeys`.
- **Planned offline-key rotation:** Run `scripts/rotate-plc-keys.mjs --role offline --old-key "$OLD_OFFLINE_DID" --new-key "$NEW_OFFLINE_DID"` signed by the old offline key (preserving `[optional user, new offline, hot]`), then update `PLC_RECOVERY_KEY_DID` on every Entryway node and append `$OLD_OFFLINE_DID` to `HISTORICAL_PLC_RECOVERY_KEY_DIDS`.

### Manage optional user rotation keys

Users can supply a personal recovery key (`did:key`) at three points:

- **Account registration:** Pass `recoveryKey` to `com.atproto.server.createAccount`; Entryway creates genesis `rotationKeys: [user, offline, hot]`.
- **Incoming migration:** Pass `recoveryKey` to `com.atproto.server.createAccount` with `Entryway-Arrival-Code`; Entryway prepends the user key at index 0 (`destinationRotationKeys`) ahead of approved keys and preserves it across restores.
- **Later authorized PLC update:** Call `com.atproto.identity.requestPlcOperationSignature`, confirm with the emailed PLC token via `com.atproto.identity.signPlcOperation` (passing updated `rotationKeys`), and submit via `com.atproto.identity.submitPlcOperation`.

Because an optional user key occupies index 0, the user can recover their DID independently even if Entryway is offline or refusing requests, and can nullify conflicting hot-key operations within 72 hours. An operator offline key at index 1 cannot override an index-0 user key. See [Recovery without Entryway and data availability limits](data-custody.md#recovery-without-entryway-and-data-availability-limits).

### Rotate or recover a PDS repository signing key (`#atproto`)

Stock PDSes keep each account's `#atproto` repository signing private key strictly inside the actor store.

- **Planned repository-key rotation:** Move the account to another managed PDS via Entryway's managed move or host drain (`docs/pds-registry.md#drain-and-retire-a-host`). The destination PDS generates a fresh private `#atproto` key, re-signs the imported repository commits, Entryway verifies the commit signature against the new key, and Entryway publishes a PLC update replacing `verificationMethods.atproto` while preserving `rotationKeys`.
- **Recovery from PDS backup:** Restoring the PDS storage backup recovers the original private `#atproto` key, repository commits, and blobs without changing PLC.
- **Recovery from CAR and blob backups onto a fresh PDS:** Import the CAR and blobs onto a healthy PDS (which generates a fresh `#atproto` key) and publish an authorized PLC update replacing `verificationMethods.atproto` and the `#atproto_pds` service endpoint.

## Restore a deployment into isolated storage

Always restore into fresh, isolated database and PDS storage before cutting traffic over so the damaged originals remain intact for forensics.

1. **Quiesce the old Entryway deployment** (every replica on multi-node) and record exit codes and shutdown duration against `SHUTDOWN_TIMEOUT_MS`.
2. **Provision fresh isolated storage:**
   - **SQLite single-node:** Create a new persistent volume, copy the verified backup file to `$STATE_DIRECTORY/account-authority.sqlite` with mode `0600` (owned by UID `1000`), and remove any stale `-wal`/`-shm` files.
   - **PostgreSQL single-node and multi-node:** Provision a fresh PostgreSQL instance or empty database and run `pg_restore --exit-on-error`.
   - **Hosting PDS:** Restore the matching PDS backup (`account.sqlite`, `sequencer.sqlite`, `actors/`, `blobs/`) into a fresh isolated PDS volume.
3. **Verify the restored database before booting Entryway:** Run `scripts/authority-backup.mjs verify` with the deployment's `PDS_REGISTRY_KEYRING_FILE`, `OAUTH_ISSUER_URL`, `SERVICE_DID`, `JWT_PUBLIC_KEY_HEX`, and `PLC_ROTATION_KEY_DID`. Confirm `ok: true`, `keyringVerified: true`, `schemaMatchesRelease: true`, and `trustMismatchedHostIds: []`.
4. **Start the restored PDS and Entryway node(s)** with matching immutable secrets (`entryway.env` and `PDS_REGISTRY_KEYRING`).
   - On PostgreSQL multi-node, point shipped `ingress` at all restored replicas and verify `/_ready` on **each replica directly** and through **ingress**: distinct `instanceId`s, identical `fingerprint.digest`, and `custody.trustMismatchedHostIds: []`. (On Kubernetes `StatefulSet` deployments, if pods return HTTP 503 on `/_readyz`—for example right after authority activation or schema cutover—delete the stale pods or scale `0 -> N` rather than waiting on `RollingUpdate`.)
5. **Verify recovered account and protocol state:**
   - Confirm original DIDs, `account_bindings`, and existing Better Auth browser sessions (`GET /account`).
   - Confirm OAuth access/refresh (noting post-backup refresh rotations require re-authorization) and direct PDS reads (pre-backup records and blobs) and writes.
   - Inspect pending operations via `POST /_operations/status`.

### Reconcile pending incoming arrivals after restore

Handle staged and stock incoming arrivals explicitly after verifying the restored deployment:

- **Pending staged incoming arrival (`stagedIncomingMigration: true`):**
  1. Confirm the restored database retained `migrationMode: "staged"`, the pinned destination host and revision, `approved_rotation_keys`, any optional user `recoveryKey` at index 0, and any recorded `arrival_signed_operations` (`destination-move`).
  2. Reconcile the recorded PLC operation before resuming: call `POST /incoming/resume` (and, if an `incoming-cutover` or `incoming-activation` external attempt was interrupted mid-dispatch, run operator recovery via `POST /_operations/status` and `POST /_operations/recovery` as documented in [Supported operator recovery](shared-operations.md#supported-operator-recovery)). While the arrival remains open between `POST /incoming/resume` (`state: "published"`) and activation, `/_operations/status` continues to report the acknowledged `incoming-cutover` attempt as `recovery-required` until activation completes.
  3. Complete activation (`com.atproto.server.activateAccount` or `POST /incoming/activate`), confirm `/_operations/status` clears to `no-uncertain-attempt`, and verify the destination PDS serves the imported records and blobs with the approved `rotationKeys` on PLC.
- **Stock two-update incoming arrival control (`stagedIncomingMigration: false`):**
  1. Keep Entryway's approved hot PLC key unchanged until the arrival finishes (a mismatched hot key fails closed with HTTP 409 `OperationConflict`).
  2. Reconcile any interrupted handoff or destination-move step via `POST /incoming/resume` or `POST /_operations/recovery`, then complete activation separately from staged arrivals.

## Roll back a release

Choose the rollback path based on whether the release applied a database schema migration (`schema_identity` changed).

### Non-schema release rollback

When `schema_identity` did not change between the old and new releases:

1. **Roll back one replica at a time** (on PostgreSQL multi-node behind shipped `ingress`) by setting the previous container image tag.
2. **Wait for `/_readyz` on each rolled-back replica** to return HTTP 200 and verify graceful drain of the replaced replica completes within `SHUTDOWN_TIMEOUT_MS`.
3. **Verify convergence:** Confirm every replica reports the restored `fingerprint.application.revision` and identical `fingerprint.digest`, and confirm browser sessions, OAuth refresh, and direct PDS writes continue without interruption.

### Schema-changing release rollback

Drizzle migrations are forward-only. Running an older release against a migrated database fails closed (`SchemaConflict` at startup, and HTTP 503 on `/_readyz` for any running older replica).

1. **Stop every Entryway replica** before touching storage so no running node writes to the migrated database.
2. **Restore the pre-deploy database backup into fresh isolated storage** (SQLite PVC or isolated PostgreSQL instance) and verify `schema_identity` matches the target older release with `scripts/authority-backup.mjs verify`.
3. **Start the older release on every replica** pointing to the restored database and verify `/_ready` across every replica and shipped ingress.
4. **Reconcile post-backup drift:** Review any PLC updates or PDS writes that occurred after the pre-deploy backup timestamp, and expect clients whose OAuth refresh tokens rotated after the backup to re-authorize.

## Recovery boundaries and limitations

- **Independent user recovery vs operator-assisted recovery:** Independent recovery without Entryway (or against a refusing operator) works **only** when the user holds an authorized rotation key at higher priority (index 0) and holds repository/blob copies or accepts starting with a fresh repository. An operator offline key alone provides operator-assisted recovery against Entryway failure, not user independence from the operator.
- **Missing repository or blob copies:** Restoring Entryway's database or recovering a DID on PLC never recreates lost PDS actor stores or blobs. When PDS storage and external CAR/blob backups are both absent, identity control can be recovered onto a new PDS with an empty repository, permanently losing prior records, media blobs, and Spaces data.
- **Local rehearsals vs off-site disaster recovery:** Rehearsing restore, key operations, and rollback locally on k3s or Atmosphere in a Box proves Entryway's code paths, schema checks, and operator steps. Production resilience additionally requires encrypted off-site backup storage, periodic off-site restore drills, offline hardware/KMS custody for `recovery.txt`, and documented incident response contacts.
