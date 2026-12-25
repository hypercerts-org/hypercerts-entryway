# Backup, restore, signing keys, and rollback

This guide explains what Entryway operators must back up, what a restore recovers, how to rotate or recover each signing key, how to restore across supported topologies, and how to roll back a release.

Entryway coordinates identity, sessions, and host placement across unmodified stock Bluesky reference Personal Data Server (PDS) instances (`ghcr.io/bluesky-social/pds:0.4.7001`, `@atproto/pds` `0.7.1`). Restoring Entryway alone never restores repository commits or blobs stored on a PDS. Restoring a backup never rewinds operations already published to the external PLC directory.

## Supported topologies and recovery bounds

Entryway supports three deployment topologies. Each topology uses different database backup mechanics and recovery checks.

The following table summarizes backup sources, multi-node limits, and fail-closed restore checks across topologies:

| Topology | Entryway database | Multi-node ingress | Primary backup mechanism | Fail-closed restore boundary |
| --- | --- | --- | --- | --- |
| SQLite single-node | `$STATE_DIRECTORY/account-authority.sqlite` (Write-Ahead Log (WAL) mode) | Single node (`Recreate` strategy) | Online SQLite backup (`scripts/authority-backup.mjs backup`) or quiesced copy | Rejects corrupt pages (`DatabaseIntegrityConflict`), foreign-key errors (`SchemaConflict`), and wrong authority identity (`AuthorityIdentityConflict`) |
| PostgreSQL single-node | Dedicated PostgreSQL 18 database (`DATABASE_URL`) | Single node | Logical dump (`pg_dump -Fc`) or continuous WAL archiving for point-in-time recovery | Rejects schema drift (`SchemaConflict`), missing keyring IDs (`PdsRegistryKeyUnavailable`), and wrong authority identity (`AuthorityIdentityConflict`) |
| PostgreSQL multi-node | Shared PostgreSQL 18 database (`DATABASE_URL`) | Shipped Caddy ingress (`ingress/Dockerfile`) balancing over explicit replica upstreams using `/_readyz` | Same PostgreSQL backup; stop all replicas before restoring into isolated storage | Every replica must converge on one `fingerprint.digest`; stale replicas withdraw `/_readyz` with HTTP 503 on schema or keyring drift |

> [!IMPORTANT]
> Local rehearsals in containers or Kubernetes verify application, database, ingress, and key procedures using isolated local volumes. They do not qualify off-site disaster recovery. Production deployments still require encrypted off-site backups, separate access control for offline recovery keys, tested cross-region restores, and retention policies.

Default process shutdown and readiness bounds apply during planned stop, rotation, and rollback operations:

- **Readiness withdrawal.** `SHUTDOWN_WITHDRAWAL_MS` (default `5000` ms) keeps serving while `/_readyz` returns HTTP 503 so ingress stops routing new requests before connections close.
- **Graceful shutdown.** `SHUTDOWN_TIMEOUT_MS` (default `15000` ms, pod `terminationGracePeriodSeconds >= 25`) drains in-flight requests and stops background workers cleanly.
- **Database probe.** `DATABASE_PROBE_TIMEOUT_MS` (default `2000` ms) bounds `/_readyz` database checks.
- **Multi-node keyring detection.** `PDS_HEALTH_INTERVAL_MS` (default `10000` ms) bounds how quickly a lagging replica withdraws `/_readyz` when another node rewraps credentials under an unknown key ID.

## Backup contents and recoverable data point

A complete recovery point requires four separate backup components taken at a coordinated point in time.

### Entryway authority database

The authority database contains 63 Drizzle-managed tables plus `schema_identity`, `schema_identity_cutover`, and `__drizzle_migrations`. It stores four groups of state:

- **Account authority and login bindings.** Stores `accounts`, `handle_claims`, `email_claims`, `account_bindings`, `backup_emails`, `account_departures`, and `account_departure_holds`.
- **Browser and protocol sessions.** Stores Better Auth tables (`user`, `session`, `account`, `verification`), OAuth 2.1 state (`key_value_state` `oauth:*`), and legacy XRPC credentials and sessions (`key_value_state` `legacy:*`).
- **PDS fleet registry.** Stores `pds_hosts`, `pds_host_revisions`, `pds_host_manifests`, `pds_host_credentials` (AES-256-GCM encrypted), `pds_host_verifier_policies`, `pds_host_checks`, `pds_host_enrollment_events`, `pds_host_drains`, `pds_host_retention_releases`, `pds_host_imports`, and `pds_host_key_rotations`.
- **Resumable operations and transfer state.** Stores `authority_operations`, `operation_admissions`, `external_operation_attempts`, `active_did_transfers`, `pds_placement_reservations`, `mail_outbox`, incoming `arrivals` (plus `arrival_code`, `arrival_reservations`, `arrival_signed_operations`, `arrival_replay`, `arrival_attempts`, `arrival_families`), PLC `custody_*` tables, and managed-move journals and snapshots (`key_value_state` `migration:operations`, `migration:history`, `migration:snapshots`).

> [!WARNING]
> Authority database backups contain live OAuth refresh tokens, Better Auth sessions, password hashes, managed-move repository snapshots, and keyring-encrypted PDS credentials (including an imported PDS's PLC rotation key if backed up during an open onboarding key rotation). Encrypt backups at rest, restrict access, and never copy dumps into logs or reports.

### Entryway configuration and secrets

Back up the deployment's immutable service configuration (`entryway.env` or secret-manager equivalent) separately from the database:

- **Authority identity.** `OAUTH_ISSUER_URL`, `SERVICE_DID`, `OAUTH_CLIENT_URL`, `SERVICE_HANDLE_DOMAINS`, and `PLC_DIRECTORY_URL`.
- **Signing and encryption secrets.** `JWT_SIGNING_KEY_JWK`, `JWT_PUBLIC_KEY_HEX`, `PLC_ROTATION_KEY_HEX`, `PLC_ROTATION_KEY_DID`, `PLC_RECOVERY_KEY_DID`, `HISTORICAL_PLC_ROTATION_KEY_DIDS`, `HISTORICAL_PLC_RECOVERY_KEY_DIDS`, `OAUTH_DPOP_SECRET`, `BETTER_AUTH_SECRET`, `ADMIN_PASSWORD`, and `PDS_REGISTRY_KEYRING` (or `PDS_REGISTRY_KEYRING_FILE`).
- **Verifier and delivery config.** `PDS_REGISTRY_TARGETS`, `PDS_REGISTRY_CA`, `PDS_HEALTH_CONTACTS`, and SMTP settings.
- **Offline PLC recovery private key (`recovery.txt`).** Store completely offline in separate custody. Never mount or copy it onto an Entryway host.

### Hosting PDS storage and secrets

Each stock PDS (`ghcr.io/bluesky-social/pds:0.4.7001`) holds data that Entryway does not replicate:

- **PDS databases.** `account.sqlite` (actor status, deactivation, repository roots, Spaces migration state), `sequencer.sqlite` (firehose log), and `did_cache.sqlite` (regenerable cache).
- **Per-actor stores and private repository keys.** `actors/<sha256(did)[0..2]>/<did>/store.sqlite` (Merkle Search Tree (MST) blocks, records, preferences, Spaces), raw private secp256k1 repository key (`key`), raw private P-256 key-encapsulation (`kem_key`), and pending `reserved_keys/` and `reserved_kem_keys/`.
- **Blobs.** `blobs/<did>/<cid>` on disk (`PDS_BLOBSTORE_DISK_LOCATION`) or the configured S3 bucket (`PDS_BLOBSTORE_S3_*`).
- **PDS environment secrets.** `PDS_JWT_SECRET`, `PDS_ADMIN_PASSWORD`, `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX`, `PDS_ENTRYWAY_ADMIN_TOKEN`, and Entryway public trust settings.

### Saved transfer data

Transfer state spans two locations depending on transfer type:

- **Managed PDS-to-PDS moves.** Move journals (`migration:operations`, `migration:history`) and base64 Content Addressable Archive (CAR) and blob snapshots (`migration:snapshots`) reside inside the Entryway authority database.
- **Staged incoming arrivals.** Arrival state, `approved_rotation_keys`, optional `recovery_key`, `arrival_reservations`, and recorded `arrival_signed_operations` live in Entryway's database. Imported repository blocks and blobs sit on the destination PDS (deactivated) until PLC cutover and activation complete.

### Recoverable data point and consistency limits

Restoring Entryway and PDS backups recovers account bindings, placements, protocol state, repository records, blobs, and resumable operations to the backup timestamp, subject to three boundaries:

- **Post-backup writes and signups.** Changes after the backup timestamp are lost unless recovered from WAL point-in-time recovery or later PDS copies.
- **OAuth refresh-token rotation.** Because OAuth refresh tokens rotate on single use, a client that refreshed after the backup holds an unknown token (`invalid_grant`) and must re-authorize. Replaying a pre-rotation token revokes the token family.
- **External PLC directory history.** PLC history never rolls back. If a DID updated on PLC after the backup (such as a handle change, departure, or staged arrival cutover), the restored Entryway observes the newer PLC head and requires reconciliation before continuing.

## Back up and verify authority state

Entryway ships `scripts/authority-backup.mjs` inside the container image (`/app/scripts/authority-backup.mjs`) for WAL-safe SQLite backups and read-only verification on both SQLite and PostgreSQL.

> [!NOTE]
> If your deployment configures an inline `PDS_REGISTRY_KEYRING` environment variable instead of `PDS_REGISTRY_KEYRING_FILE`, write its JSON payload to a temporary `0600` file (for example with `umask 077` and `printf '%s' "$PDS_REGISTRY_KEYRING" > /secure/keyring.json`), pass that path to `--keyring-file`, and remove the temporary file after verification. Always confirm the command outputs `"keyringVerified": true`; omitting `--keyring-file` skips credential decryption and returns `"keyringVerified": false`.

### Coordinate authority and PDS backup points

Take the Entryway authority backup and each hosting PDS backup at the same write boundary so accounts cannot exist in one backup without the other:

- **Preferred: quiesce writes across both systems.** Pause account signups, migrations, and PDS writes (or stop Entryway and each hosting PDS briefly) while capturing both the authority backup and PDS archive.
- **Online authority backup reconciliation.** If you take an online SQLite or PostgreSQL authority backup before or after a PDS archive without quiescing writes, a signup that finishes after the PDS archive can appear in the restored authority database with no matching actor store on the restored PDS. Reconcile any such DID before reopening traffic by exporting and restoring its later PDS actor store and blobs, or by recovering the DID onto a fresh PDS.

### Back up SQLite single-node

Run a WAL-safe SQLite backup against a separate destination file (never the live database path or its `-wal` or `-shm` companions). The command creates a `0600` file, checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and the `__drizzle_migrations` journal, verifies authority identity and keyring decryption, and prints a secret-free JSON summary.

```sh
node scripts/authority-backup.mjs backup \
  --sqlite "$STATE_DIRECTORY/account-authority.sqlite" \
  --output /secure-backups/authority-backup.sqlite \
  --keyring-file "$KEYRING_FILE" \
  --issuer "$OAUTH_ISSUER_URL" \
  --service-did "$SERVICE_DID" \
  --jwt-public-key-hex "$JWT_PUBLIC_KEY_HEX" \
  --plc-rotation-key-did "$PLC_ROTATION_KEY_DID"
```

Confirm the JSON output reports `"ok": true`, `"keyringVerified": true`, `"schemaMatchesRelease": true`, and `"trustMismatchedHostIds": []`.

### Back up PostgreSQL (single-node and multi-node)

Use PostgreSQL's custom-format dump (`pg_dump -Fc`) for logical backups, or WAL archiving for point-in-time recovery. After restoring into a staging or isolated verification database, run `verify` in read-only mode to confirm schema identity, migration journal history, authority identity, active host trust, and AES-256-GCM decryption of every encrypted credential row.

```sh
pg_dump -Fc -f /secure-backups/authority.dump "$DATABASE_URL"

pg_restore --exit-on-error --dbname "$RESTORED_DATABASE_URL" /secure-backups/authority.dump

node scripts/authority-backup.mjs verify \
  --backend postgresql \
  --database-url "$RESTORED_DATABASE_URL" \
  --keyring-file "$KEYRING_FILE" \
  --issuer "$OAUTH_ISSUER_URL" \
  --service-did "$SERVICE_DID" \
  --jwt-public-key-hex "$JWT_PUBLIC_KEY_HEX" \
  --plc-rotation-key-did "$PLC_ROTATION_KEY_DID"
```

Confirm the JSON output reports `"ok": true`, `"keyringVerified": true`, `"schemaMatchesRelease": true`, and `"trustMismatchedHostIds": []`.

### Back up stock PDS storage

Quiesce each stock PDS container before archiving `/pds` (or snapshot the underlying volume atomically) so `account.sqlite`, `sequencer.sqlite`, every per-actor `store.sqlite`, `key`, `kem_key`, and disk blobs capture one consistent point. If the PDS uses S3 for blobs, enable bucket versioning or replicate blobs alongside the PDS database backup.

### Fail-closed guards on missing or mismatched state

Startup and backup verification fail closed rather than inventing authority or serving corrupt state. The following table lists each failure condition, where Entryway detects it, and the resulting error code or behavior:

| Condition | Where detected | Error code or behavior |
| --- | --- | --- |
| Restored DB belongs to a different `OAUTH_ISSUER_URL` or `SERVICE_DID` | Startup (`src/main.mjs`) and `authority-backup.mjs verify` | Refuses startup or verification with `AuthorityIdentityConflict` |
| Restored DB has a newer, unrecognized, or journal-mismatched schema | Startup, `/_readyz` probe, and `authority-backup.mjs verify` | Refuses startup or verification with `SchemaConflict` (`--allow-schema-drift` overrides in `verify`); running older replicas answer HTTP 503 on `/_readyz` |
| Corrupt or truncated SQLite file, or broken SQLite foreign keys | Startup (`openDatabase`) and `authority-backup.mjs verify` | Startup refuses corrupt pages with `DatabaseIntegrityConflict` and broken foreign keys with `SchemaConflict`; `authority-backup.mjs verify` refuses both with `DatabaseIntegrityConflict` |
| Missing `PDS_REGISTRY_KEYRING` key ID | Startup, multi-node runtime loop, and `authority-backup.mjs verify` | Refuses startup or verification with `PdsRegistryKeyUnavailable`; lagging multi-node replicas withdraw `/_readyz` with HTTP 503 |
| Same keyring ID with wrong key bytes, or malformed encrypted envelope | `authority-backup.mjs verify`, `/_ready` `fingerprint.keyring.keyChecks`, and credential reads | Pre-cutover `verify` fails with `InvalidPdsRegistryCredential`; live reads fail closed and `keyChecks` exposes replica skew |
| Mismatched `JWT_PUBLIC_KEY_HEX` or `PLC_ROTATION_KEY_DID` against active host manifests | `/_ready` `custody.trustMismatchedHostIds`, placement, arrivals, and `authority-backup.mjs verify` | Lists mismatched hosts on `/_ready`; `verify` fails with `AuthorityTrustMismatch` (`--allow-trust-mismatch` overrides); refuses new placements (`PdsLifecycleIneligible`), authenticated host mutations, and pending arrival continuation (`409 OperationConflict`) until keys are restored or `"trust"` successor revisions are promoted |

## Signing-key inventory and rotation procedures

Entryway and its managed PDS fleet separate five signing-key roles, in addition to `PDS_REGISTRY_KEYRING` (see [Rotate the registry keyring](pds-registry.md#rotate-the-registry-keyring)).

The following table summarizes all five signing-key classes, their custody boundaries, and the impact of rotation:

| Key class | Location and variable | Scope | Rotation type | Impact on outstanding tokens and sessions |
| --- | --- | --- | --- | --- |
| OAuth and JWT issuer key | Entryway `JWT_SIGNING_KEY_JWK` and `JWT_PUBLIC_KEY_HEX`; projected to every PDS as `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` | Signs OAuth `at+jwt`, legacy `accessJwt` and `refreshJwt`, internal PDS tokens, staged-arrival service JWTs, and HMAC legacy app passwords | Coordinated cutover (stock PDS holds one verify key; no zero-downtime overlap) | Old OAuth (`401 invalid_token`) and legacy (`400 InvalidToken`) access tokens fail at PDS. **OAuth refresh tokens survive** and mint new tokens. Legacy `refreshJwt` (`400 InvalidToken`) and Entryway-created app passwords (`401 AuthenticationRequired`) fail. Browser sessions and imported scrypt app passwords survive. |
| Entryway hot PLC key | Entryway `PLC_ROTATION_KEY_HEX` and `PLC_ROTATION_KEY_DID`; projected to every PDS as `PDS_ENTRYWAY_PLC_ROTATION_KEY` | Routine PLC operations (lowest priority slot in `[user?, offline, hot]`) | Planned PLC update using `scripts/rotate-plc-keys.mjs --role hot` or offline compromise recovery, then `"trust"` successor promotion | No impact on OAuth, legacy, or browser tokens. Pending arrivals recorded under the old hot key fail closed until drained or reconciled. |
| Operator offline recovery key | Public `PLC_RECOVERY_KEY_DID` in Entryway; private key offline in `recovery.txt` | High-priority operator recovery slot in `[user?, offline, hot]` | Offline PLC update using `scripts/rotate-plc-keys.mjs --role offline` and `HISTORICAL_PLC_RECOVERY_KEY_DIDS` | No impact on OAuth, legacy, or browser tokens. |
| Optional user rotation key | Supplied per account at signup, incoming migration, or authorized PLC update; public `did:key` only | Highest priority (`index 0`) in `[user, offline, hot]` | User-initiated using `requestPlcOperationSignature`, `signPlcOperation`, and `submitPlcOperation`, or independent external PLC operation | No impact on Entryway sessions unless the user moves the DID away from Entryway. |
| PDS repository signing key (`#atproto`) | Private secp256k1 key strictly inside hosting PDS actor store | Signs MST repository commits for one DID | Managed PDS-to-PDS move or host drain, or fresh-PDS CAR and blob recovery | Preserves existing OAuth grants and browser sessions. Clients and AppViews resolve the new `#atproto` key from PLC. |

> [!NOTE]
> `OAUTH_DPOP_SECRET` and `BETTER_AUTH_SECRET` are symmetric deployment secrets rather than asymmetric signing keys. Keep both identical across every replica (check `/_ready` `fingerprint.secrets.dpop` and `fingerprint.secrets.session`). Rotating `OAUTH_DPOP_SECRET` causes one `use_dpop_nonce` retry; rotating `BETTER_AUTH_SECRET` invalidates Better Auth cookies, in-flight email confirmation codes, and exact replay of password-bearing incoming arrivals.

### Rotate or roll back the OAuth and JWT issuer key

Because stock PDS `0.4.7001` accepts a single `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX`, issuer-key rotation is a coordinated cutover rather than a zero-downtime overlap.

1. **Generate the replacement secp256k1 key pair, block new revision-pinned work, and drain existing work.** Pause new incoming arrivals, host imports, and managed moves before draining, and keep them blocked through step 4 promotion so no new work starts under the old host revision during cutover. **Complete** any active host import (if an import was already canceled while empty, run and complete a replacement import, because a pending import blocks `"trust"` successor staging and promotion with `PdsModeChangeBlocked`), and complete or cancel pending incoming arrivals and in-flight managed moves before restarting nodes. Promoting a `"trust"` successor advances `pds_host_verifier_policies.revision`, so an incoming arrival pinned to the older revision fails authenticated target resolution and must be aborted and restarted if left open across promotion.
2. **Update Entryway nodes** with the new `JWT_SIGNING_KEY_JWK` and `JWT_PUBLIC_KEY_HEX`, then restart every node.
   - Verify every replica reports the identical new `fingerprint.signing.jwtPublicKeyHex` and `custody.trustMismatchedHostIds` lists every associated PDS.
   - **Entryway** immediately rejects pre-rotation OAuth access tokens (`401 invalid_token`), legacy access and refresh tokens (`401 InvalidToken` or `400 InvalidToken`), and Entryway-created app passwords (`401 AuthenticationRequired`), while refusing new account placements (`409 PdsLifecycleIneligible`) and authenticated host mutations. Pre-rotation OAuth refresh tokens continue to work and mint new access tokens.
   - **Stock PDSes** keep accepting pre-rotation access tokens until expiry and reject newly minted access tokens (`401 invalid_token` for OAuth DPoP tokens; `400 InvalidToken` for legacy Bearer tokens).
3. **Update every managed PDS** with the new `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` and restart each PDS.
4. **Promote a `"trust"` successor revision on every associated PDS host.** Stage each host's unchanged configuration with empty credentials (`credentials: {}`, recording `changes: ["trust"]`), run the outbound check, and promote the checked revision. For the complete operator flow and payload requirements, see [Stage, verify, and promote a successor](pds-registry.md#stage-verify-and-promote-a-successor).
5. **Verify fleet convergence.** Confirm `/_ready` reports `custody.trustMismatchedHostIds: []` on every replica, OAuth refresh tokens mint working access tokens for direct PDS writes, and new account signups succeed.

#### Roll back the OAuth and JWT issuer key

If you need to revert to the previous JWT issuer key after starting a cutover, follow these steps:

1. Drain any revision-pinned imports, arrivals, or managed moves that started under the new key.
2. Restore the original `JWT_SIGNING_KEY_JWK` and `JWT_PUBLIC_KEY_HEX` on all Entryway nodes and restart every node.
3. Restore `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` on all managed PDS instances and restart each PDS.
4. Promote a new `"trust"` successor revision on each associated PDS host (see [Stage, verify, and promote a successor](pds-registry.md#stage-verify-and-promote-a-successor)) and confirm `/_ready` reports `custody.trustMismatchedHostIds: []`.

After rollback completes, pre-rotation OAuth refresh tokens, unrotated legacy refresh tokens, and Entryway-created app passwords verify again (`200`). Access or legacy tokens signed under the aborted key no longer verify.

### Rotate or recover the Entryway hot PLC key

Never discard an old Entryway hot PLC key before updating existing DIDs or verifying offline recovery access. Always append retired hot keys to `HISTORICAL_PLC_ROTATION_KEY_DIDS` so departure attribution never mistakes a retired managed key for a user key.

#### Planned hot-key rotation

Pass the private signing key only through a `0600` file in `PLC_SIGNING_KEY_FILE` or the `PLC_SIGNING_KEY_HEX` environment variable, never as a command-line argument.

1. **Block new registrations and drain revision-pinned work.** Pause new account signups (for example by disabling registration or temporarily removing placement eligibility), and complete or cancel active host imports, pending incoming arrivals, and in-flight managed moves pinned to the old hot key or current host revision. Keep new registrations blocked until the Entryway signer cutover finishes so no newly created DID receives the old hot key after you export the DID list.
2. **Export the managed DID list** to `/secure/managed-dids.txt` (one DID per line) and run a `--dry-run` plan first. Passing `--dry-run` submits nothing to the PLC directory and lets you verify every target DID and planned key order before mutating PLC:

   ```sh
   node scripts/rotate-plc-keys.mjs \
     --dry-run \
     --plc-url "$PLC_DIRECTORY_URL" \
     --role hot \
     --old-key "$OLD_PLC_ROTATION_KEY_DID" \
     --new-key "$NEW_PLC_ROTATION_KEY_DID" \
     --dids-file /secure/managed-dids.txt
   ```

3. **Execute the live hot-key rotation** after reviewing the dry-run output:

   ```sh
   PLC_SIGNING_KEY_FILE=/secure/old-hot.key \
   node scripts/rotate-plc-keys.mjs \
     --plc-url "$PLC_DIRECTORY_URL" \
     --role hot \
     --old-key "$OLD_PLC_ROTATION_KEY_DID" \
     --new-key "$NEW_PLC_ROTATION_KEY_DID" \
     --dids-file /secure/managed-dids.txt
   ```

   The script replaces the old hot key in place, preserves `[optional user, operator offline, new hot]` priority order, sends `If-Match: "<prev>"`, and verifies that the PLC directory head matches the exact submitted operation CID.
4. **Update Entryway and PDS configuration.** Set the new `PLC_ROTATION_KEY_HEX` and `PLC_ROTATION_KEY_DID` on every Entryway node, append `$OLD_PLC_ROTATION_KEY_DID` to `HISTORICAL_PLC_ROTATION_KEY_DIDS`, update `PDS_ENTRYWAY_PLC_ROTATION_KEY` on every managed PDS, and restart.
5. **Promote a `"trust"` successor revision** on every associated PDS host (see [Stage, verify, and promote a successor](pds-registry.md#stage-verify-and-promote-a-successor)) and confirm `/_ready` reports `custody.trustMismatchedHostIds: []`.
6. **Verify inventory and cutover before retiring the old key.** Re-export the managed DID list and confirm every active managed DID is covered (re-running step 3 for any missed DIDs), re-enable registrations, verify a handle change succeeds under the new hot key, and confirm PLC rejects the old hot key.

#### Compromise recovery using the operator offline key

If the Entryway hot PLC key is lost or compromised, revoke it with the offline recovery key:

1. **Stop all Entryway replicas** immediately to halt unauthorized signing.
2. **Revoke the compromised hot key on PLC:**
   - **No unauthorized PLC operations published.** Run the rotation script signed with the offline key to append a replacement operation on top of the current canonical head (`If-Match: "<head>"`), preserving `[user?, offline, new hot]` slot priority:

     ```sh
     PLC_SIGNING_KEY_FILE=/offline/recovery.key \
     node scripts/rotate-plc-keys.mjs \
       --plc-url "$PLC_DIRECTORY_URL" \
       --role hot \
       --old-key "$COMPROMISED_HOT_DID" \
       --new-key "$NEW_PLC_ROTATION_KEY_DID" \
       --dids-file /secure/managed-dids.txt
     ```

   - **Unauthorized hot-key operations already published within 72 hours.** Submit a PLC recovery fork signed by the offline key referencing the last pre-compromise predecessor CID (`prev`) directly to the PLC directory first. The higher-priority offline key nullifies the unauthorized branch (unless an index-0 user key supersedes it), after which you can continue the fleet cutover.
3. **Update configuration and promote `"trust"` successors.** Set the new `PLC_ROTATION_KEY_HEX`, `PLC_ROTATION_KEY_DID`, and `HISTORICAL_PLC_ROTATION_KEY_DIDS` on every Entryway node and `PDS_ENTRYWAY_PLC_ROTATION_KEY` on every managed PDS. Restart all services, then promote a `"trust"` successor revision on every associated PDS host.

### Rotate or use the operator offline recovery key

Keep the offline recovery private key out of Entryway environments, Kubernetes Secrets, and logs at all times.

- **Emergency operator recovery (Entryway stopped).** For accounts without a user key (`[offline, hot]`), sign a PLC update with the offline private key pointing the DID to a healthy replacement PDS and verification method. Removing Entryway's hot key from `rotationKeys` locks out the old Entryway instance.
- **Planned offline-key rotation.** First block new registrations and drain in-flight registrations before exporting `/secure/managed-dids.txt` so no newly created DID retains the old offline key outside the exported list. Scope `/secure/managed-dids.txt` to DIDs whose current PLC rotation keys actually include `$OLD_OFFLINE_DID` (incoming accounts that preserved their source rotation keys without adding Entryway's offline key will report `RotationKeyNotFound` and must be handled separately). Verify with `--dry-run`, then run the live offline-key rotation signed by the old offline key (preserving `[optional user, new offline, hot]`):

  ```sh
  PLC_SIGNING_KEY_FILE=/offline/old-recovery.key \
  node scripts/rotate-plc-keys.mjs \
    --plc-url "$PLC_DIRECTORY_URL" \
    --role offline \
    --old-key "$OLD_OFFLINE_DID" \
    --new-key "$NEW_OFFLINE_DID" \
    --dids-file /secure/managed-dids.txt
  ```

  After PLC updates succeed, update `PLC_RECOVERY_KEY_DID` on every Entryway node and append `$OLD_OFFLINE_DID` to `HISTORICAL_PLC_RECOVERY_KEY_DIDS`. Re-export and verify the managed DID inventory before re-enabling registrations or retiring the old offline private key.

### Manage optional user rotation keys

Users can supply a personal recovery key (`did:key`) at three points:

- **Account registration.** Pass `recoveryKey` to `com.atproto.server.createAccount`; Entryway creates genesis `rotationKeys: [user, offline, hot]`.
- **Incoming migration.** Pass `recoveryKey` to `com.atproto.server.createAccount` with `Entryway-Arrival-Code`; Entryway prepends the user key at index 0 ahead of approved keys and preserves it across restores.
- **Later authorized PLC update.** Call `com.atproto.identity.requestPlcOperationSignature`, confirm with the emailed PLC token using `com.atproto.identity.signPlcOperation` (passing updated `rotationKeys`), and submit using `com.atproto.identity.submitPlcOperation`.

Because an optional user key occupies index 0, the user can recover their DID independently even if Entryway is offline or refusing requests, and can nullify conflicting hot-key operations within 72 hours. An operator offline key at index 1 cannot override an index-0 user key. For custody limits, see [Recovery without Entryway and data availability limits](data-custody.md#recovery-without-entryway-and-data-availability-limits).

### Rotate or recover a PDS repository signing key (`#atproto`)

Stock PDSes keep each account's `#atproto` repository signing private key strictly inside the actor store.

- **Planned repository-key rotation.** Move the account to a **fresh** managed PDS that has not previously retained a copy of that DID using Entryway's managed move or host drain (see [Drain and retire a host](pds-registry.md#drain-and-retire-a-host)). A fresh destination PDS generates a new private `#atproto` key and re-signs the imported commits; Entryway verifies the commit signature and publishes a PLC update replacing `verificationMethods.atproto` while preserving `rotationKeys`. Do not rotate a compromised key by moving back to a retained host that previously hosted the DID, because a retained host reuses its former repository signing key.
- **Recovery from PDS backup.** Restoring the PDS storage backup recovers the original private `#atproto` key, repository commits, and blobs without changing PLC.
- **Recovery from CAR and blob backups onto a fresh PDS.** Import the CAR and blobs onto a healthy PDS (which generates a fresh `#atproto` key), then publish an authorized PLC update replacing `verificationMethods.atproto` and the `#atproto_pds` service endpoint.

## Restore a deployment into isolated storage

Always restore into fresh, isolated database and PDS storage before cutting traffic over so the damaged originals remain intact for forensics.

1. **Quiesce the old Entryway deployment** (every replica on multi-node) and record exit codes and shutdown duration against `SHUTDOWN_TIMEOUT_MS`.
2. **Provision fresh isolated storage:**
   - **SQLite single-node.** Create a new persistent volume, copy the verified backup file to `$STATE_DIRECTORY/account-authority.sqlite` with mode `0600` (owned by UID `1000`), and remove any stale `-wal` or `-shm` files.
   - **PostgreSQL single-node and multi-node.** Provision a fresh PostgreSQL instance or empty database and run `pg_restore --exit-on-error`.
   - **Hosting PDS.** Restore the matching PDS backup (`account.sqlite`, `sequencer.sqlite`, `actors/`, `blobs/`) into a fresh isolated PDS volume.
3. **Verify the restored database before booting Entryway.** Run `scripts/authority-backup.mjs verify` with a `0600` keyring file (`--keyring-file`) plus `OAUTH_ISSUER_URL`, `SERVICE_DID`, `JWT_PUBLIC_KEY_HEX`, and `PLC_ROTATION_KEY_DID`. Confirm `"ok": true`, `"keyringVerified": true`, `"schemaMatchesRelease": true`, and `"trustMismatchedHostIds": []`.
4. **Start the restored PDS and Entryway nodes** with matching immutable secrets (`entryway.env` and `PDS_REGISTRY_KEYRING`). On PostgreSQL multi-node, point shipped `ingress` at all restored replicas and verify `/_ready` on each replica directly and through ingress: distinct `instanceId` values, identical `fingerprint.digest`, and `custody.trustMismatchedHostIds: []`.
5. **Verify recovered account and protocol state:**
   - Confirm original DIDs, `account_bindings`, and existing Better Auth browser sessions (`GET /account`).
   - Confirm OAuth access and refresh flows (post-backup refresh rotations require re-authorization) and direct PDS reads and writes for pre-backup records and blobs.
   - Inspect pending operations using `POST /_operations/status`.

> [!NOTE]
> On Kubernetes `StatefulSet` deployments, if pods return HTTP 503 on `/_readyz` (for example right after authority activation or schema cutover), delete the stale pods or scale `0` to `N` rather than waiting on `RollingUpdate`.

### Reconcile pending incoming arrivals after restore

Handle staged and stock incoming arrivals separately after verifying the restored deployment.

#### Pending staged incoming arrival (`stagedIncomingMigration: true`)

1. Confirm the restored database retained `migrationMode: "staged"`, the pinned destination host and revision, `approved_rotation_keys`, any optional user `recoveryKey` at index 0, and any recorded `arrival_signed_operations` (`destination-move`).
2. Reconcile the recorded PLC operation by calling `POST /incoming/resume`.
3. If an `incoming-cutover` or `incoming-activation` external attempt was interrupted mid-dispatch, run operator recovery using `POST /_operations/status` and `POST /_operations/recovery` (see [Supported operator recovery](shared-operations.md#supported-operator-recovery)). Between `POST /incoming/resume` (`state: "published"`) and activation, `/_operations/status` continues to report the acknowledged `incoming-cutover` attempt as `recovery-required`.
4. Complete activation (`com.atproto.server.activateAccount` or `POST /incoming/activate`), confirm `/_operations/status` clears to `no-uncertain-attempt`, and verify the destination PDS serves the imported records and blobs with the approved `rotationKeys` on PLC.

#### Stock two-update incoming arrival control (`stagedIncomingMigration: false`)

1. Keep Entryway's approved hot PLC key unchanged until the arrival finishes; a mismatched hot key fails closed with HTTP 409 `OperationConflict`.
2. Reconcile any interrupted handoff or destination-move step using `POST /incoming/resume` or `POST /_operations/recovery`, then complete activation separately from staged arrivals.

## Roll back a release

Choose the rollback path based on whether the release applied a database schema migration (`schema_identity` changed).

### Non-schema release rollback

When `schema_identity` did not change between the old and new releases, roll back in place:

1. **Roll back one replica at a time** (on PostgreSQL multi-node behind shipped `ingress`) by setting the previous container image tag.
2. **Wait for `/_readyz` on each rolled-back replica** to return HTTP 200 and verify graceful drain of the replaced replica completes within `SHUTDOWN_TIMEOUT_MS`.
3. **Verify convergence.** Confirm every replica reports the restored `fingerprint.application.revision` and identical `fingerprint.digest`, and verify browser sessions, OAuth refresh, and direct PDS writes continue without interruption.

### Schema-changing release rollback

Drizzle migrations are forward-only. Running an older release against a migrated database fails closed (`SchemaConflict` at startup, and HTTP 503 on `/_readyz` for any running older replica).

1. **Stop every Entryway replica** before touching storage so no running node writes to the migrated database.
2. **Restore the pre-deploy database backup into fresh isolated storage** (SQLite PersistentVolumeClaim or isolated PostgreSQL instance) and verify `schema_identity` matches the target older release using `scripts/authority-backup.mjs verify` **from the target older release image or checkout** (running the newer release's verifier compares against the newer schema and returns `SchemaConflict`). For older target releases that predate `scripts/authority-backup.mjs`, verify the restored backup by confirming `schema_identity` and `__drizzle_migrations` match the target release and booting the target release against the isolated copy before restoring traffic.
3. **Start the older release on every replica** pointing to the restored database and verify `/_ready` across every replica and shipped ingress.
4. **Reconcile post-backup drift.** Review any PLC updates or PDS writes that occurred after the pre-deploy backup timestamp, and expect clients whose OAuth refresh tokens rotated after the backup to re-authorize.

## Recovery boundaries and limitations

- **Independent user recovery vs operator-assisted recovery.** Independent recovery without Entryway (or against a refusing operator) works only when the user holds an authorized rotation key at index 0 and keeps repository and blob copies (or accepts a fresh repository). An operator offline key alone provides operator-assisted recovery against Entryway failure, not independence from the operator.
- **Missing repository or blob copies.** Restoring Entryway's database or recovering a DID on PLC never recreates lost PDS actor stores or blobs. When both PDS storage and external CAR and blob backups are absent, identity control can recover onto a new PDS with an empty repository, permanently losing prior records, media blobs, and Spaces data.
- **Local rehearsals vs off-site disaster recovery.** Local rehearsals on Kubernetes or Atmosphere in a Box verify Entryway's code paths, schema checks, and operator steps. Production resilience also requires encrypted off-site backup storage, periodic off-site restore drills, offline hardware or key management service custody for `recovery.txt`, and documented incident response contacts.
