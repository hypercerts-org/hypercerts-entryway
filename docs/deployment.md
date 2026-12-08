# Deploying Entryway

This guide takes an operator from an empty machine to a serving registry with the
container image, on a local Docker host or on Railway. It covers PostgreSQL setup,
variables, the first run, observation and recovery from a schema mismatch.

Terms follow [the glossary](glossary.md). Registry commands and their request
files are described in [database configuration](database.md); lifecycle and
draining limits in [deployment lifecycle](deployment-profiles.md); shared
operations in [shared operations](shared-operations.md).

## Before you start

- An issuer domain (`entryway.example.org`) and a wildcard handle domain
  (`*.users.example.org`).
- A first-party client application on a different host (`https://app.example.org`),
  served outside Entryway. Entryway answers 404 on that host.
- [Resend](https://resend.com) with a verified sending domain and an API key.
- Railway **Pro**, because SMTP egress is only available there. Below Pro, no
  mail transport is available in this release.
- A Node 24 or newer checkout of this repository to run the registry CLI.

## Generate secrets

There is no published image. Build it from a checkout, then generate one
consistent set of secrets. With rootless Docker, add `--context rootless` to
each `docker` command in this guide.

```sh
umask 077
docker build -t entryway:local .
docker run --rm entryway:local node scripts/generate-secrets.mjs > entryway.env 2> recovery.txt
```

- `entryway.env` holds the secret variables. Store it in your secret manager.
- `recovery.txt` holds the PLC recovery private key. Store it offline and never
  set it on the service.
- Never regenerate these values after the first account, and never change
  `OAUTH_ISSUER_URL` or `SERVICE_DID`.

## Variables

Entryway reads service settings from variables or from the JSON file named by
`SERVICE_CONFIG_PATH`. `SERVICE_CONFIG_PATH` is optional and has no default. The
file uses configuration keys such as `issuer`, `adminPassword`, `publicHandles`,
`trustedClientIds` and `browserClientMetadataUrl`, not variable names. For
those settings, a set variable overrides the same setting in that file and an
unset variable keeps the file value. `database`, `mail`, `lifecycle`,
`operationLease` and `pdsHealth` are variable-only: any matching keys in the
file are ignored.

### Service settings

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `OAUTH_ISSUER_URL` | yes | no | `https://entryway.example.org` | `https` only. Never change it. |
| `SERVICE_DID` | yes | no | `did:web:entryway.example.org` | Never change it. |
| `OAUTH_CLIENT_URL` | yes | no | `https://app.example.org` | A different host from the issuer. |
| `SERVICE_HANDLE_DOMAINS` | yes | no | `.users.example.org` | Comma-separated. |
| `PLC_DIRECTORY_URL` | yes | no | `https://plc.directory` | Production PLC creates permanent DIDs; use a test directory for disposable environments. |
| `JWT_SIGNING_KEY_JWK` | yes | yes | from the generator | One-line secp256k1 JWK. |
| `JWT_PUBLIC_KEY_HEX` | yes | no | from the generator | |
| `PLC_ROTATION_KEY_HEX` | yes | yes | from the generator | |
| `PLC_ROTATION_KEY_DID` | yes | no | from the generator | |
| `PLC_RECOVERY_KEY_DID` | yes | no | from the generator | The private key stays offline. |
| `OAUTH_DPOP_SECRET` | yes | yes | from the generator | |
| `BETTER_AUTH_SECRET` | yes | yes | from the generator | |
| `ADMIN_PASSWORD` | yes | yes | from the generator | Also the content of the CLI `--auth-file`. |
| `INVITE_CODE_REQUIRED` | no | no | `false` | Exactly `true` or `false`. |

If a required service setting is missing or empty after merging variables and
the file, or if `JWT_SIGNING_KEY_JWK` is not a JSON object or
`INVITE_CODE_REQUIRED` is not `true` or `false`, startup stops with
`InvalidServiceConfiguration`. Incomplete or invalid SMTP settings stop it with
`InvalidSmtpConfiguration`, and an empty or invalid merged `adminPassword` stops
it with `InvalidAdministratorConfiguration`. Leaving all `MAIL_SMTP_*` variables
unset does **not** fail startup: Entryway falls back to the sandbox default
`mail-capture:2525`, boots into `ready`, and fails only when mail is sent. The
`InvalidServiceConfiguration` messages name the variable and never its value;
the other two carry fixed text.

### Database, mail and tuning

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `DATABASE_BACKEND` | with PostgreSQL | no | `postgresql` | Default `sqlite`. |
| `DEPLOYMENT_MODE` | no | no | `single-node` | Default `single-node`. This release runs one node. |
| `DATABASE_URL` | with PostgreSQL | yes | `postgresql://entryway:…@db:5432/entryway` | Refused with SQLite. |
| `STATE_DIRECTORY` | no | no | `/data` | Default `/data`. Only SQLite writes there. |
| `PORT` | no | no | `3000` | Default `3000`. |
| `MAIL_SMTP_MODE` | yes | no | `tls` | `tls` for Resend. Omitting all `MAIL_SMTP_*` vars falls back to `mail-capture:2525`. |
| `MAIL_SMTP_HOST` | yes | no | `smtp.resend.com` | |
| `MAIL_SMTP_PORT` | yes | no | `465` | Implicit TLS only (`secure: true` for `tls`); port 587 STARTTLS fails handshake. |
| `MAIL_SMTP_USER` | yes | no | `resend` | |
| `MAIL_SMTP_PASSWORD` | yes | yes | the Resend API key | |
| `MAIL_FROM` | yes | no | `Entryway <login@example.org>` | Bare address or `Display Name <addr>` on the Resend-verified domain. |
| `OAUTH_TRUSTED_CLIENTS` | no | no | `https://app.example.org/client-metadata.json` | Comma-separated client metadata URLs. |
| `BROWSER_CLIENT_METADATA_URL` | no | no | `https://app.example.org/client-metadata.json` | |
| `PDS_HEALTH_INTERVAL_MS` | no | no | `10000` | 1000–600000; `2 × interval + timeout < 45000`. |
| `PDS_HEALTH_TIMEOUT_MS` | no | no | `3000` | 100–10000. |
| `DATABASE_PROBE_TIMEOUT_MS` | no | no | `2000` | At most `10000`. |
| `SHUTDOWN_TIMEOUT_MS` | no | no | `15000` | At most `60000`. |
| `OPERATION_LEASE_MS` | no | no | `120000` | 5000–600000. See [shared operations](shared-operations.md). |

### Documents: content or file

Four settings are JSON or PEM documents. Set each either as content or as a
file, never both; the image entrypoint exits 1 when both are set.

| Content variable | File variable | Example content |
| --- | --- | --- |
| `PDS_REGISTRY_KEYRING` | `PDS_REGISTRY_KEYRING_FILE` | from the generator |
| `PDS_REGISTRY_TARGETS` | `PDS_REGISTRY_TARGETS_FILE` | `{"https://pds.example.org":["192.0.2.10"]}` |
| `PDS_REGISTRY_CA` | `PDS_REGISTRY_CA_FILE` | a PEM bundle |
| `PDS_HEALTH_CONTACTS` | `PDS_HEALTH_CONTACTS_FILE` | `{"fleet":"ops@example.org","hosts":{}}` |

In the image, a content variable is written to a `0600` file under
`/run/entryway` before the service starts. A keyring, targets or health-contacts
file variable must name a file that is unreadable and unwritable by group and
others; the CA file variable has no permission check. `PDS_REGISTRY_TARGETS` and
`PDS_REGISTRY_CA` go together: set both or neither. In the image the system
bundle is already present, so `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt`
is enough for the CA.

### Never set in a deployment

`ENTRYWAY_TEST_CLIENT`, `SOURCE_FIXTURE_URL`, `SOURCE_FIXTURE_TOKEN_FILE`.

## PostgreSQL

Entryway creates its tables on first start.

**On Railway:** add a `Postgres` service and set
`DATABASE_URL=${{Postgres.DATABASE_URL}}` on `entryway`.

**Self-managed:** create a dedicated role and database, owned by that role:

```sql
CREATE ROLE entryway LOGIN PASSWORD '<password>';
CREATE DATABASE entryway OWNER entryway;
```

For a self-managed remote server, add `?sslmode=verify-full` to `DATABASE_URL`.
With a private CA, also add `&sslrootcert=<path-to-CA-bundle>` inside the
service. Tested with PostgreSQL 16. Railway's `${{Postgres.DATABASE_URL}}` needs
neither.

**Fresh-only schema.** A release that changes the schema needs a new, empty
database. Startup refuses an old one with `SchemaConflict` before changing it;
see [when a deploy fails with `SchemaConflict`](#when-a-deploy-fails-with-schemaconflict).
Backup and restore are not covered yet.

## Run locally

Start PostgreSQL, wait until it accepts connections, then start Entryway on one
network:

```sh
umask 077
docker network create entryway
docker run -d --name entryway-postgres --network entryway \
  -e POSTGRES_USER=entryway -e POSTGRES_PASSWORD=entryway -e POSTGRES_DB=entryway \
  postgres:16.15-alpine3.24
until docker exec entryway-postgres pg_isready -h 127.0.0.1 --user entryway --dbname entryway; do sleep 1; done
{ cat entryway.env; cat <<'EOF'
OAUTH_ISSUER_URL=https://entryway.localhost
SERVICE_DID=did:web:entryway.localhost
OAUTH_CLIENT_URL=https://app.localhost
SERVICE_HANDLE_DOMAINS=.users.localhost
PLC_DIRECTORY_URL=https://plc.directory
DATABASE_BACKEND=postgresql
DEPLOYMENT_MODE=single-node
DATABASE_URL=postgresql://entryway:entryway@entryway-postgres:5432/entryway
PDS_HEALTH_CONTACTS={"fleet":"ops@example.test","hosts":{}}
MAIL_SMTP_MODE=private
MAIL_SMTP_HOST=entryway-mailpit
MAIL_SMTP_PORT=1025
EOF
} > local.env
docker run -d --name entryway-mailpit --network entryway \
  ghcr.io/axllent/mailpit:v1.31.3
docker run -d --name entryway --network entryway \
  --stop-timeout 20 -p 127.0.0.1:3000:3000 --env-file local.env entryway:local
curl -fsS --retry 30 --retry-connrefused http://127.0.0.1:3000/_readyz
```

`local.env` holds secrets. Delete it afterwards.
Mailpit is optional; without it, leave the three `MAIL_SMTP_*` variables out and
mail delivery fails visibly in `status`.

The optional ingress adds CORS headers for browser clients:

```sh
docker build -f ingress/Dockerfile -t entryway-ingress:local .
docker run -d --name entryway-ingress --network entryway \
  -e PORT=8080 -e ENTRYWAY_UPSTREAM=entryway:3000 -p 127.0.0.1:8080:8080 entryway-ingress:local
```

The registry CLI requires an `https` origin, so a local run stops at the
bootstrap checks (`phase`, `status`, `stage`, `trust`). The full first run needs
the deployed issuer.

## Deploy on Railway

Every `railway` command in this guide runs from the root of this checkout after
linking it (`railway init` or `railway link`). `railway add` has no `--project`
or `--environment` flags; if you run unlinked, export `RAILWAY_PROJECT_ID` and
the environment's UUID as `RAILWAY_ENVIRONMENT_ID` (the environment name returns
`Unauthorized`).

Create a **new** project, so that private DNS resolves to IPv4 as well as IPv6,
and select it before any service command. Deploys come automatically from the
`main` branch of the repository.

```sh
railway init --name entryway
```

To add an existing project instead, link it with its environment:

```sh
railway link --project <project> --environment <environment>
```

1. Add a `Postgres` service.

   ```sh
   railway add --database postgres --json
   ```

2. Add an `entryway` service from the repository, built with the root `Dockerfile`.

   ```sh
   railway add --service entryway --json
   ```

   In the service settings, set:

   | Setting | Value |
   | --- | --- |
   | Source | this repository, branch `main` |
   | Dockerfile | `Dockerfile` (the default) |
   | Healthcheck path | `/_readyz` |
   | Public domain | none |

   ```sh
   railway environment edit --service-config entryway deploy.healthcheckPath /_readyz
   railway environment edit --service-config entryway source.repo hypercerts-org/hypercerts-entryway
   railway environment edit --service-config entryway source.branch main
   ```

   **CLI caveat (`railway 5.78.0`):** `railway environment edit --service-config`
   prints `Environment <env> updated` and exits `0` without applying any change
   or starting a deploy. Confirm the settings in the Railway dashboard (or apply
   them via Railway's GraphQL API with `environmentStageChanges` using
   `{services: {<serviceId>: …}}` and `merge: true`, followed by
   `environmentPatchCommitStaged`). Connecting the repository starts a first
   deploy at once; it fails until the variables exist, which is expected.
   Railway probes `/_readyz` over the private network without a public domain.

3. Set the `entryway` variables: every required variable in the tables above,
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `PORT=3000`, and
   `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20`. The generated values come straight
   from `entryway.env` through stdin, so none appears in a shell history. Each
   `--skip-deploys` holds the redeploy until the end:

   ```sh
   read -rsp 'Resend API key: ' RESEND_API_KEY; echo
   for name in JWT_SIGNING_KEY_JWK JWT_PUBLIC_KEY_HEX PLC_ROTATION_KEY_HEX PLC_ROTATION_KEY_DID PLC_RECOVERY_KEY_DID OAUTH_DPOP_SECRET BETTER_AUTH_SECRET ADMIN_PASSWORD PDS_REGISTRY_KEYRING; do
     sed -n "s/^$name=//p" entryway.env | railway variable set "$name" --stdin --service entryway --skip-deploys
   done
   railway variable set DATABASE_URL='${{Postgres.DATABASE_URL}}' --service entryway --skip-deploys
   railway variable set OAUTH_ISSUER_URL=https://entryway.example.org --service entryway --skip-deploys
   railway variable set SERVICE_DID=did:web:entryway.example.org --service entryway --skip-deploys
   railway variable set OAUTH_CLIENT_URL=https://app.example.org --service entryway --skip-deploys
   railway variable set SERVICE_HANDLE_DOMAINS=.users.example.org --service entryway --skip-deploys
   railway variable set PLC_DIRECTORY_URL=https://plc.directory --service entryway --skip-deploys
   railway variable set DATABASE_BACKEND=postgresql --service entryway --skip-deploys
   railway variable set DEPLOYMENT_MODE=single-node --service entryway --skip-deploys
   railway variable set PORT=3000 --service entryway --skip-deploys
   railway variable set RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20 --service entryway --skip-deploys
   railway variable set MAIL_SMTP_MODE=tls --service entryway --skip-deploys
   railway variable set MAIL_SMTP_HOST=smtp.resend.com --service entryway --skip-deploys
   railway variable set MAIL_SMTP_PORT=465 --service entryway --skip-deploys
   railway variable set MAIL_SMTP_USER=resend --service entryway --skip-deploys
   printf '%s' "$RESEND_API_KEY" | railway variable set MAIL_SMTP_PASSWORD --stdin --service entryway --skip-deploys
   railway variable set MAIL_FROM='Entryway <login@example.org>' --service entryway --skip-deploys
   printf '%s' '{"fleet":"ops@example.org","hosts":{}}' | railway variable set PDS_HEALTH_CONTACTS --stdin --service entryway --skip-deploys
   railway redeploy --service entryway --yes
   ```

4. Add an `ingress` service from the same repository, built from
   `ingress/Dockerfile`. It is the only public service.

   ```sh
   railway add --service ingress --json
   railway environment edit --service-config ingress build.dockerfilePath ingress/Dockerfile
   railway environment edit --service-config ingress deploy.healthcheckPath /_readyz
   railway variable set PORT=8080 --service ingress --skip-deploys
   railway variable set ENTRYWAY_UPSTREAM='${{entryway.RAILWAY_PRIVATE_DOMAIN}}:3000' --service ingress --skip-deploys
   railway variable set TRUSTED_PROXIES=100.64.0.0/10 --service ingress --skip-deploys
   railway variable set CLIENT_IP_HEADERS=X-Real-IP --service ingress --skip-deploys
   railway environment edit --service-config ingress source.repo hypercerts-org/hypercerts-entryway
   railway environment edit --service-config ingress source.branch main
   ```

   The same `railway environment edit --service-config` caveat from step 2
   applies: verify or set `build.dockerfilePath`, `deploy.healthcheckPath`, and
   source repo/branch in the dashboard or via GraphQL. Connecting the repository
   starts the first `ingress` deploy, after its build settings and variables are
   in place.

   | Variable | Required | Example | Note |
   | --- | --- | --- | --- |
   | `PORT` | yes | `8080` | |
   | `ENTRYWAY_UPSTREAM` | yes | `${{entryway.RAILWAY_PRIVATE_DOMAIN}}:3000` | `host:port` of `entryway`. |
   | `TRUSTED_PROXIES` | no | `100.64.0.0/10` | Replaces Caddy's `private_ranges` default (which excludes `100.64.0.0/10`). List every trusted hop, space-separated. |
   | `CLIENT_IP_HEADERS` | no | `X-Real-IP` | Default `X-Forwarded-For`. Header Caddy reads from a trusted proxy for `{client_ip}`. Space-separated. |

   On Railway, traffic reaches `ingress` through two rotating hops: an inner
   CGNAT proxy (`100.64.0.0/10`, not in Caddy's `private_ranges`) behind
   undocumented edge PoP addresses. Railway documents `X-Real-IP` for the
   client's remote IP, so setting `TRUSTED_PROXIES=100.64.0.0/10` and
   `CLIENT_IP_HEADERS=X-Real-IP` recovers the client address across PoPs without
   guessing public edge CIDRs. Verify with the forged-header probes in step 8 of
   [Verify a new deployment](#verify-a-new-deployment). Keep the other services
   in the project ones you control, and give only `ingress` a public domain.

   Add the issuer domain and the wildcard handle domain, and add the DNS records
   the command returns exactly: a CNAME, an `_acme-challenge` CNAME and a TXT
   record.

   ```sh
   railway domain entryway.example.org --service ingress --port 8080 --json
   railway domain '*.users.example.org' --service ingress --port 8080 --json
   railway domain status entryway.example.org --service ingress --json
   ```

5. Add a failed-deployment notification: an e-mail alert in the project's
   notification settings, or a project webhook for `Deployment.failed`.

6. Verify:

   ```sh
   curl -fsS https://entryway.example.org/_readyz
   railway logs --service entryway --lines 50 --json
   ```

   The logs contain `entryway.started`. Allow a stop grace period of 20 seconds
   or more (`RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20`) so a redeploy finishes
   cleanly.

## First run to a serving registry

Run the CLI from a Node 24 or newer checkout. It reads the administrator password from a
protected file and never from arguments:

```sh
umask 077
sed -n 's/^ADMIN_PASSWORD=//p' entryway.env > admin
registry() { node scripts/pds-registry.mjs "$@" --url https://entryway.example.org --auth-file admin; }
```

1. `registry phase` shows `"phase":"bootstrap"`.
2. `registry trust` prints the public Entryway trust settings as JSON. The PDS
   operator applies them to the PDS and restarts it:

   | `registry trust` field | Bluesky reference PDS variable |
   | --- | --- |
   | `issuer` | `PDS_ENTRYWAY_URL` |
   | `serviceDid` | `PDS_ENTRYWAY_DID` |
   | `jwtPublicKeyHex` | `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` |
   | `plcRotationKeyDid` | `PDS_ENTRYWAY_PLC_ROTATION_KEY` |

3. Set `PDS_REGISTRY_TARGETS` on `entryway` to the approved addresses of the
   host's public and internal origins, from `dig +short A <pds-host>` (or
   `getent ahostsv4 <pds-host>` if `dig` is not installed), and set
   `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt`. Redeploy.

   - **Railway-hosted PDS:** Entryway requires HTTPS on both `publicUrl` and
     `internalUrl`, whereas Railway's `*.railway.internal` serves plain HTTP
     only. Set `internalUrl` equal to `publicUrl` so Entryway reaches the PDS
     over its public HTTPS origin.
   - **Dynamic edge IPs:** Pinning a Railway edge IP in `PDS_REGISTRY_TARGETS`
     is fragile because Railway does not guarantee static ingress IPs. If the IP
     changes, PDS calls and health checks fail until you update
     `PDS_REGISTRY_TARGETS`, redeploy, and run the policy-transition sequence
     below (`policy-status`, `policy`, `check`, `reauthorize`).
4. Stage the host, then have the PDS operator apply it. Each request file is
   described in [Staging a PDS configuration](database.md#staging-a-pds-configuration)
   and [Associating an empty stock PDS](database.md#associating-an-empty-stock-pds):

   ```sh
   registry stage --request-file stage.json
   registry show --host pds-new
   ```

   - Set `"stagedIncomingMigration": false` for initial empty-stock association,
     even when running the staged `#5831` PDS image. Enable staged incoming
     migration afterwards via `stage-successor` and `promote` with
     `"modeDeclared": true` (see
     [Changing an associated host](database.md#changing-an-associated-host)).
   - Generate `inboundToken` as 32 random bytes in unpadded base64url, distinct
     from `ADMIN_PASSWORD`, `outboundPassword`, and every other host's inbound
     token. On the PDS it maps to `PDS_ENTRYWAY_ADMIN_TOKEN` (unused on stock
     PDS, still required in `stage.json`).

   Send the PDS operator the staged manifest from `show` and the inbound token
   from `stage.json` through a protected channel. Wait for their confirmation
   that the host is empty, that the exact manifest and inbound credential version
   are applied, and that the PDS was restarted. Then check, attest and associate
   the host:
   ```sh
   registry check --host pds-new --revision 1
   registry show --host pds-new
   registry attest --host pds-new --request-file attest.json
   registry associate --host pds-new --request-file associate.json
   ```

   `attest.json` holds `revision`, the `receiptId` (`.outbound.last.receiptId`
   from `check` or `show`), a unique `idempotencyKey`, and the four
   confirmations `emptyStock`, `manifestApplied`, `callbackCredentialApplied`
   and `restartedBeforeCheck`, each `true`. `associate.json` holds `revision`,
   the `attestationId`, and a unique `idempotencyKey`.
5. Activate, then redeploy so the node leaves the bootstrap phase.
   `activate.json` holds `{"expectedGeneration":1,"commandKey":"<unique-key>"}`.

   ```sh
   registry activate --request-file activate.json
   railway redeploy --service entryway --yes
   curl -fsS https://entryway.example.org/_health
   ```

   `/_health` now shows `"role":"entryway"`.
6. Enable the host. `lifecycle.json` holds
   `{"command":"enable","revision":1,"expectedLifecycleVersion":0,"commandKey":"<unique-key>"}`;
   take the revision and lifecycle version from `show`.

   ```sh
   registry lifecycle --host pds-new --request-file lifecycle.json
   ```

7. Sign up in a browser at `https://entryway.example.org`. When
   `PLC_DIRECTORY_URL` is `https://plc.directory`, this creates a permanent
   production DID whose rotation keys are both Entryway's keys (the recovery key
   kept offline and Entryway's active rotation key).

After a PDS address or CA change: update the variable, redeploy, then run
`policy-status`, `policy`, `check` and `reauthorize` as described in
[Staging a PDS configuration](database.md#staging-a-pds-configuration) and
[Changing an associated host](database.md#changing-an-associated-host).

## Add another PDS host

Once the registry is serving (`registry phase` returns `registry-serving`), add
each additional empty PDS without re-running `activate`:

1. **Configure the PDS and ingress.**
   - Apply the four public trust variables from `registry trust` (see step 2
     above), set `PDS_HOSTNAME` and `PDS_SERVICE_DID` (`did:web:<pds-host>`),
     use a distinct `PDS_ADMIN_PASSWORD` (not equal to Entryway's
     `ADMIN_PASSWORD` or the host's `inboundToken`), and set a freshly generated
     32-byte unpadded base64url `PDS_ENTRYWAY_ADMIN_TOKEN` not shared with any
     other host (reusing another host's inbound token fails with
     `PdsInboundCredentialConflict`). If you cloned an existing PDS service,
     also generate fresh `PDS_JWT_SECRET` and
     `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` values so hosts do not share
     signing material.
   - If multiple Railway PDS services share one Caddy ingress (for example
     `pds-ingress`), route by `Host` header to each PDS's private domain
     (`<service>.railway.internal:3000`) while keeping existing host routes
     unchanged. Verify `https://<pds-host>/.well-known/oauth-protected-resource`
     and `https://<pds-host>/xrpc/com.atproto.server.describeServer` both return
     200 with the new host's DID and Entryway issuer before continuing.
2. **Merge the new host into `PDS_REGISTRY_TARGETS` and redeploy `entryway`.**
   Resolve the new host's own IP (`dig +short A <pds-host>` or
   `getent ahostsv4 <pds-host>` — Railway can assign a different edge IP per
   custom domain even on a shared ingress), add `"https://<pds-host>":["<ip>"]`
   alongside every existing host entry in `PDS_REGISTRY_TARGETS` (do not
   overwrite existing hosts), and wait for the redeploy (`railway variable set`
   without `--skip-deploys` already triggers one). Verifier policy fingerprints
   are computed per host from that host's `publicUrl` and `internalUrl` entries
   plus the CA bundle, so adding a new origin leaves existing associated hosts
   serving and healthy without reauthorization.
3. **Stage, check, attest and associate.** Run `stage` (`expectedRevision: 0`,
   `"stagedIncomingMigration": false`, unique `hostId`, `serviceDid`,
   `publicUrl`/`internalUrl`, and `order`), `show`, `check` (which returns
   `.outbound.last.receiptId`), `attest`, and `associate` exactly as in step 4
   above. Association succeeds after genesis-only signups, but is currently
   blocked once the authority has served a handle change, migration or
   standalone `reserveSigningKey` (see
   [database configuration](database.md#health-incident-notifications)).
4. **Wait for health and enable.** Wait until `registry show --host <host-id>`
   reports `"state":"healthy"` and `"fresh":true` (two consecutive passing
   samples, typically two `PDS_HEALTH_INTERVAL_MS` intervals; the first pass
   leaves `state` as `unknown`), then run `lifecycle` with
   `{"command":"enable","revision":1,"expectedLifecycleVersion":0,"commandKey":"<unique-key>"}`.
5. **Verify.** Confirm `registry list` and `registry show` show both the new and
   existing hosts as `enabled` and `healthy`, and `/_ready` returns `ready`.

## When a deploy fails with `SchemaConflict`

A release that changes the schema cannot start on the existing database.

- **Symptom.** The deployment shows FAILED, the previous deployment keeps
  serving, and the deploy logs contain `SchemaConflict` and "Database schema
  does not match this application". Later deploys fail the same way.
- **Choice.** Keep the old deployment, or reset the database and lose all
  accounts.
- **Reset.**

  ```sh
  railway connect Postgres
  ```

  ```sql
  DROP SCHEMA public CASCADE; CREATE SCHEMA public;
  ```

  ```sh
  railway redeploy --service entryway --yes
  ```

- **Then** redo [the first run](#first-run-to-a-serving-registry) on emptied or
  new PDS hosts. Association requires empty hosts, so wipe the PDS hosts too, or
  enrol new ones.
- **Keep the same secrets.** DIDs created before the reset stay orphaned on PLC.

## Observe

- Liveness: `GET /_health` returns `{"status":"ok","role":…}`; the role is
  `registry-bootstrap` until activation and `entryway` afterwards.
- Readiness: `GET /_readyz` returns 200 `ready`, or 503 `unavailable` or
  `draining`. Railway gates each deploy on it.
- Operator status: `GET /_ready` with the administrator password:

  ```sh
  curl -fsS -u admin:"$(cat admin)" https://entryway.example.org/_ready
  ```

- CLI: `registry status`, `registry show --host <host-id>` and
  `registry drain-status --host <host-id>`.
- Logs are JSON lines. `entryway.started` and `entryway.stopped` go to stdout;
  `worker.failed`, `request.failed`, `pds-health.sample.failed` and
  `login-hint.lookup-failed` go to stderr. `railway logs --json` flattens the
  app's JSON line to top-level fields (`.event`, `.code`, `.outcome`,
  `.operationId`), not nested under `.message`. Filter by event and follow a
  request by its `x-request-id`, which equals `operationId`:

  ```sh
  railway logs --service entryway --lines 200 --json
  railway logs --service entryway --lines 200 --filter "request.failed" --json
  ```

  A failed request logs `{status, code, operationId}`. `railway logs` defaults
  to the current deployment, so to confirm `entryway.stopped` with
  `"outcome":"complete"` after a redeploy, pass the replaced deployment ID:

  ```sh
  railway logs <old-deployment-id> --service entryway --lines 50 --json
  ```
- Health incidents mail the contacts in `PDS_HEALTH_CONTACTS`; unresolved
  notices are visible in `show`.

## Verify a new deployment

Run through these checks once after the first deploy.

1. Both builds succeed and each deployment reaches SUCCESS only after
   `/_readyz` returns 200. `entryway` has no public domain: Railway probes
   `/_readyz` over the private network. Never add a public domain to `entryway`
   as a workaround; it bypasses `ingress` CORS and `X-Forwarded-For` stripping.
2. `railway logs --service entryway --lines 50 --json` shows `entryway.started`.
3. `curl -i -u admin:wrong https://entryway.example.org/admin/pds-registry/phase`
   returns 401. The logs show a `request.failed` line with `"code":"AuthRequired"`
   whose `operationId` equals the response's `x-request-id`.
4. After a redeploy, `railway logs <old-deployment-id> --service entryway --lines 50 --json`
   on the replaced deployment shows `entryway.stopped` with `"outcome":"complete"`.
5. `registry phase` shows `bootstrap`, and `registry-serving` after activation.
6. `https://alice.users.example.org/.well-known/atproto-did` returns the DID with
   `Access-Control-Allow-Origin: *`. (Remember step 7 creates a permanent DID on
   `plc.directory` unless `PLC_DIRECTORY_URL` points to a test directory.)
7. A Resend OTP mail arrives.
8. **Client address through the ingress.** Probe a temporary second ingress, so
   `ingress` keeps serving Entryway. It points at a temporary `traefik/whoami`
   service and has a generated Railway domain:

   ```sh
   railway add --image traefik/whoami:v1.10.2 --service whoami --json
   railway add --service ingress-probe --json
   railway environment edit --service-config ingress-probe build.dockerfilePath ingress/Dockerfile
   railway variable set PORT=8080 --service ingress-probe --skip-deploys
   railway variable set ENTRYWAY_UPSTREAM='${{whoami.RAILWAY_PRIVATE_DOMAIN}}:80' --service ingress-probe --skip-deploys
   ingress_vars=$(railway variable list --service ingress --json)
   for var in TRUSTED_PROXIES CLIENT_IP_HEADERS; do
     val=$(printf '%s' "$ingress_vars" | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8"))[process.argv[1]]; if (typeof v === "string" && v) process.stdout.write(v);' "$var")
     if [ -n "$val" ]; then railway variable set "$var=$val" --service ingress-probe --skip-deploys; fi
   done
   railway environment edit --service-config ingress-probe source.repo hypercerts-org/hypercerts-entryway
   railway environment edit --service-config ingress-probe source.branch main
   railway domain --service ingress-probe --json
   ```

   (With `railway 5.78.0`, apply `build.dockerfilePath` and `source.repo`/`source.branch`
   in the dashboard or via GraphQL because `railway environment edit --service-config`
   is a no-op.)

   Below, `<probe-domain>` is the domain the last command returns.
   - Request `https://<probe-domain>/` several times. The reported
     `X-Forwarded-For` must be your public address, as one entry, on every
     request.
   - Request it again with forged headers:

     ```sh
     curl -fsS -H 'X-Forwarded-For: 198.51.100.7' https://<probe-domain>/
     curl -fsS -H 'X-Real-IP: 198.51.100.8' https://<probe-domain>/
     ```

     The reported `X-Forwarded-For` must still be your public address and must
     never be `198.51.100.7` or `198.51.100.8`.
   - If the probe reports an edge or CGNAT address (such as `100.64.0.x` on
     Railway) as the client, the platform's proxy is outside Caddy's
     `private_ranges`. Until it is trusted, every client shares that proxy's
     per-address request budgets:
     - **On Railway:** both proxy hops rotate across addresses (so a `/32`
       fails) and Railway publishes no proxy CIDR list. Set
       `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP` on
       `ingress-probe` and repeat all three probes above across several requests.
     - **On other platforms:** set `TRUSTED_PROXIES` on `ingress-probe` to the
       platform's documented proxy range (plus private ranges if a private hop
       also sits in front) and repeat the probes.

     ```sh
     railway variable set TRUSTED_PROXIES=100.64.0.0/10 CLIENT_IP_HEADERS=X-Real-IP --service ingress-probe
     ```

     - Only if repeated plain requests consistently report your public address
       as one entry and neither forged header appears, apply the same variables
       to `ingress`.
     - If `198.51.100.7` or `198.51.100.8` appears as the client, the edge did
       not overwrite or append that header: remove the candidate variable(s)
       from `ingress-probe` and do not set them on `ingress`.
     - If requests still report a proxy address instead of your public address,
       the candidate range missed that proxy hop: do not copy it to `ingress`;
       widen `TRUSTED_PROXIES` on `ingress-probe` and repeat the probes.
   - Delete the temporary services (omit `--environment` when linked, or pass
     `--environment <environment>` when unlinked):

     ```sh
     railway service delete --service ingress-probe --yes --json
     railway service delete --service whoami --yes --json
     ```

## Limits

- One node. Multi-node operation is not part of this deployment.
- The schema is fresh-only: no upgrade path, and no backup or restore yet.
