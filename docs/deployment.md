# Deploying Entryway

This guide takes an operator from an empty machine to a serving Entryway registry using the container image, either on a local Docker host or on Railway. It covers PostgreSQL setup, environment variables, initial registry enrollment, observability, and recovery from a schema mismatch.

Terminology follows the [glossary](glossary.md). For PDS registry procedures and admin XRPC endpoints, see [PDS registry operations](pds-registry.md); for database configuration and migrations, see [Database configuration](database.md); for lifecycle and draining bounds, see [Deployment lifecycle](deployment-profiles.md); for durable recovery semantics, see [Shared operations](shared-operations.md).

## Before you start

Prerequisites depend on whether you are running a local Docker verification container or deploying a public service on Railway.

### Common requirements

- An AT Protocol DID to set as `ADMIN_SEED_DID` so you can sign into `/admin` with your AT Protocol handle. Its account must not be on a PDS that you are about to connect: such an account can sign in only after the authority is activated.
- Docker to build the image and run containers locally (add `--context rootless` to every `docker` command when using rootless Docker).
- Entryway and every PDS need outbound DNS, including TXT records, and HTTPS to the public internet to accept handles on users' own domains.

### Local Docker

- Local runs require no Railway account, public domain, or Resend account. They use a local PostgreSQL container and an optional local Mailpit container.

### Railway Pro and Resend

- An issuer domain (for example, `entryway.example.org`) and a wildcard handle domain (for example, `*.users.example.org`).
- A first-party client application hosted on a different origin (for example, `https://app.example.org`), served outside Entryway. Entryway returns HTTP 404 on that host.
- [Resend](https://resend.com) with a verified sending domain and an API key.
- Railway **Pro**, because SMTP egress is available only on Pro. Lower tiers have no mail transport in this release.

## Generate secrets

Each release tag publishes `ghcr.io/hypercerts-org/hypercerts-entryway/entryway:v<version>` (see [Releasing](../RELEASING.md#candidate-images)); the packages must be public (an organization administrator sets this) before anonymous pulls work; you can also build the image from a checkout. Generate one consistent set of secrets:

```sh
umask 077
docker build -t entryway:local .
docker run --rm entryway:local node scripts/generate-secrets.mjs > entryway.env 2> recovery.txt
```

- Store `entryway.env` in your secret manager; it holds the service's secret variables.
- Store `recovery.txt` offline and never set it on the service; it holds the PLC recovery private key.
- Never change `OAUTH_ISSUER_URL` or `SERVICE_DID` after creating the first account; startup fails closed with `AuthorityIdentityConflict` if a database's host manifests belong to another authority. To rotate `JWT_SIGNING_KEY_JWK`, `PLC_ROTATION_KEY_HEX`, or `PLC_RECOVERY_KEY_DID`, follow [Backup, restore, signing keys, and rollback](backup-and-recovery.md#signing-key-inventory-and-rotation-procedures). `ADMIN_UCAN_SIGNING_KEY` can be replaced: see [Replace the UCAN signing key](#replace-the-ucan-signing-key).

## Variables

Entryway reads service settings from environment variables or from the JSON file named by `SERVICE_CONFIG_PATH`. `SERVICE_CONFIG_PATH` is optional and has no default. The JSON file uses configuration keys such as `issuer`, `adminPassword`, `publicHandles`, `trustedClientIds`, and `privateNetworkClientMetadataUrl` rather than environment variable names. Two keys have no variable: `migrationMaxBlobs` and `migrationMaxBytes`, the [limits of a managed move](pds-registry.md#what-can-be-moved). Each must be a positive whole number, without quotes.

For service settings, a set environment variable overrides the same setting in the file, and an unset variable keeps the file value. The `database`, `mail`, `lifecycle`, `operationLease`, and `pdsHealth` settings are environment-variable-only; matching keys in the JSON file are ignored.

### Service settings

The following table lists the core identity, signing, and administrator environment variables:

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `OAUTH_ISSUER_URL` | yes | no | `https://entryway.example.org` | `https` only. Never change it. |
| `SERVICE_DID` | yes | no | `did:web:entryway.example.org` | Never change it. |
| `OAUTH_CLIENT_URL` | yes | no | `https://app.example.org` | Must be a different host from the issuer. |
| `SERVICE_HANDLE_DOMAINS` | yes | no | `.users.example.org` | Comma-separated. The default list: an administrator can replace it at runtime on `/admin/clients`, and clearing that field returns to this value. The stored list cannot drop a domain that accounts use; changing this variable is not checked. |
| `PLC_DIRECTORY_URL` | yes | no | `https://plc.directory` | Production PLC creates permanent DIDs; use a test directory for disposable environments. |
| `JWT_SIGNING_KEY_JWK` | yes | yes | from the generator | One-line secp256k1 JWK. |
| `JWT_PUBLIC_KEY_HEX` | yes | no | from the generator | |
| `PLC_ROTATION_KEY_HEX` | yes | yes | from the generator | |
| `PLC_ROTATION_KEY_DID` | yes | no | from the generator | |
| `PLC_RECOVERY_KEY_DID` | yes | no | from the generator | Keep the private key offline. |
| `HISTORICAL_PLC_ROTATION_KEY_DIDS` | no | no | `did:key:…` | Comma-separated retired Entryway hot PLC rotation keys (`historicalPlcRotationKeyDids`). Excluded from user-key departure attribution. |
| `PDS_ROTATION_KEY_DIR` | no | no | `/run/rotation-keys` | Absolute directory of operator-provisioned PDS rotation key files, `<hostId>.<keyRef>.key`, each `0600`. Read when an administrator names a reference on the host page. Remove a file after its key is stored; see [PDS registry operations](pds-registry.md#onboard-an-existing-stock-pds). |
| `PDS_ROTATION_KEYS` | no | yes | `pds-a.primary=<64 hex>` | Container image only, for platforms without file mounts. One `<hostId>.<keyRef>=<64 hexadecimal characters>` per line, written as `0600` files in a key directory that `PDS_ROTATION_KEY_DIR` then names; unset before the service starts. Refused together with `PDS_ROTATION_KEY_DIR`. Delete it from every node after the key is stored. |
| `HISTORICAL_PLC_RECOVERY_KEY_DIDS` | no | no | `did:key:…` | Comma-separated retired operator offline PLC recovery keys (`historicalPlcRecoveryKeyDids`). Excluded from user-key departure attribution. |
| `OAUTH_DPOP_SECRET` | yes | yes | from the generator | |
| `BETTER_AUTH_SECRET` | yes | yes | from the generator | |
| `ADMIN_PASSWORD` | yes | yes | from the generator | Headless XRPC admin fallback, `com.atproto.admin.*`, `/_ready`, and `/_operations/*`. |
| `ADMIN_SEED_DID` | no | no | `did:plc:…` | Initial admin DID seeded once for `/admin` sign-in. Removable after adding another admin. |
| `ADMIN_UCAN_SIGNING_KEY` | no | yes | from the generator | Signs the admin grants that are issued to a `did:key` (UCAN 1.0). A secp256k1 private key of 64 hexadecimal characters, the same on every node. Without it Entryway issues and accepts no such grants; [delegated admin keys](pds-registry.md#delegated-admin-keys) with a secret work without it. See [Keys for a `did:key`](pds-registry.md#keys-for-a-didkey-ucan). |
| `INVITE_CODE_REQUIRED` | no | no | `false` | Exactly `true` or `false`. |

Startup fails fast on invalid configuration:

- Missing or empty required service settings, a non-object `JWT_SIGNING_KEY_JWK`, or an `INVITE_CODE_REQUIRED` value other than `true` or `false` stop startup with `InvalidServiceConfiguration`. So does a `migrationMaxBlobs` or `migrationMaxBytes` in the configuration file that is not a positive whole number. These messages name the variable or key and never print its value.
- An `ADMIN_UCAN_SIGNING_KEY` that is not a secp256k1 private key of 64 hexadecimal characters, or that is also the JWT signing key or a current PLC key, stops startup with `InvalidServiceConfiguration`. An empty value counts as unset.
- Incomplete or invalid SMTP settings stop startup with `InvalidSmtpConfiguration` (fixed text).
- An empty or invalid merged `adminPassword`, or a malformed `ADMIN_SEED_DID` (`adminSeedDid`), stops startup with `InvalidAdministratorConfiguration` (fixed text).
- Leaving every `MAIL_SMTP_*` variable unset does **not** fail startup: Entryway falls back to the sandbox default `mail-capture:2525`, boots into `ready`, and fails only when mail delivery is attempted.

### Database, mail and tuning

The following table lists the database, SMTP, OAuth trust, health-sampler, and lifecycle tuning variables:

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `DATABASE_BACKEND` | with PostgreSQL | no | `postgresql` | Default `sqlite`. |
| `DEPLOYMENT_MODE` | no | no | `single-node` | Default `single-node`; `multi-node` requires PostgreSQL. A declaration: it rejects the combination with SQLite and is reported in `/_ready` and the start log, but Entryway does not detect other nodes. Set the same value on every node. See [Run multiple nodes](#run-multiple-nodes). |
| `DATABASE_URL` | with PostgreSQL | yes | `postgresql://entryway:…@db:5432/entryway` | Refused with SQLite. |
| `DATABASE_POOL_MAX` | no | no | `10` | Default `10`; integer `2`–`100`. PostgreSQL connections pooled per process; refused with SQLite. See [Connection budget](database.md#connection-budget). |
| `DATABASE_LOCK_WAIT_MS` | no | no | `15000` | Default `15000`; integer `100`–`120000`. Longest wait for the authority lock before an authority transaction fails with `AuthorityBusy`; refused with SQLite. See [Authority-lock limits](database.md#authority-lock-limits). |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no | no | `30000` | Default `30000`; integer `1000`–`600000`. Longest statement inside an authority transaction or read snapshot; refused with SQLite. |
| `DATABASE_TRANSACTION_IDLE_MS` | no | no | `30000` | Default `30000`; integer `1000`–`600000`. PostgreSQL ends a transaction idle this long, releasing the authority lock; refused with SQLite. |
| `STATE_DIRECTORY` | no | no | `/data` | Default `/data`. Only SQLite writes here. |
| `PORT` | no | no | `3000` | Default `3000`. |
| `MAIL_SMTP_MODE` | yes | no | `tls` | `tls` for Resend. Omitting all `MAIL_SMTP_*` variables falls back to `mail-capture:2525`. |
| `MAIL_SMTP_HOST` | yes | no | `smtp.resend.com` | |
| `MAIL_SMTP_PORT` | yes | no | `465` | Implicit TLS only (`secure: true` for `tls`); port 587 STARTTLS fails handshake. |
| `MAIL_SMTP_USER` | yes | no | `resend` | |
| `MAIL_SMTP_PASSWORD` | yes | yes | the Resend API key | |
| `MAIL_FROM` | yes | no | `Certified <login@example.org>` | Bare address or `Display Name <addr>` on the Resend-verified domain. A bare address is sent as `Certified`; a display name you set is kept. |
| `OAUTH_TRUSTED_CLIENTS` | no | no | `https://app.example.org/client-metadata.json` | Comma-separated client metadata URLs. Only trusted clients show their own name on the consent page; others show only their address. |
| `PRIVATE_NETWORK_CLIENT_METADATA_URL` | no | no | leave unset | One client metadata document that may resolve to a private address. Unset for public clients. Must be `https` with path `/oauth-client-metadata.json`. Does not make the client trusted. |
| `PDS_HEALTH_INTERVAL_MS` | no | no | `10000` | `1000`–`600000`; `2 × interval + timeout < 45000`. |
| `PDS_HEALTH_TIMEOUT_MS` | no | no | `3000` | `100`–`10000`. |
| `DATABASE_PROBE_TIMEOUT_MS` | no | no | `2000` | At most `10000`. |
| `SHUTDOWN_TIMEOUT_MS` | no | no | `15000` | At most `60000`. Counts from the stop signal and includes `SHUTDOWN_WITHDRAWAL_MS`. |
| `SHUTDOWN_WITHDRAWAL_MS` | no | no | `5000` | `0`–`30000`, below `SHUTDOWN_TIMEOUT_MS`. How long a stopping node keeps serving after its `/_readyz` starts answering 503. Keep it at or above the ingress's health interval plus health timeout. `0` closes at once. |
| `OPERATION_LEASE_MS` | no | no | `120000` | `5000`–`600000`. See [Shared operations](shared-operations.md). |

### Documents: content or file

Four settings accept JSON or PEM documents. Set each either as inline content or as a file path, never both; the container entrypoint exits `1` when both variables in a pair are set. The following table lists the four pairs:

| Content variable | File variable | Example content |
| --- | --- | --- |
| `PDS_REGISTRY_KEYRING` | `PDS_REGISTRY_KEYRING_FILE` | from the generator |
| `PDS_REGISTRY_TARGETS` | `PDS_REGISTRY_TARGETS_FILE` | `{"https://pds.example.org":["192.0.2.10"]}` |
| `PDS_REGISTRY_CA` | `PDS_REGISTRY_CA_FILE` | a PEM bundle |
| `PDS_HEALTH_CONTACTS` | `PDS_HEALTH_CONTACTS_FILE` | `{"fleet":"ops@example.org","hosts":{}}` |

In the container image, each content variable is written to a `0600` file under `/run/entryway` before the service starts. Keyring, targets, and health-contacts file variables must reference a file unreadable and unwritable by group and others (`0600`); `PDS_REGISTRY_CA_FILE` has no file-permission check.

The image also reads `PDS_ROTATION_KEYS`, one `<hostId>.<keyRef>=<64 hex>` line per PDS rotation key, for platforms such as Railway that mount no files. The entrypoint writes each line to a `0600` key file, points `PDS_ROTATION_KEY_DIR` at the directory and unsets the variable; it exits `1` when `PDS_ROTATION_KEY_DIR` is also set. Remove the variable (or the files) from every node once an administrator has stored the key.


Set `PDS_REGISTRY_TARGETS` and `PDS_REGISTRY_CA` together (either both or neither). Because the container image includes the system root bundle, `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt` is sufficient for public CAs.

### Never set in a deployment

Never set `ENTRYWAY_TEST_CLIENT`, `SOURCE_FIXTURE_URL`, or `SOURCE_FIXTURE_TOKEN_FILE` in a deployment. Never set `ENTRYWAY_REVISION` as a service variable either: the image build bakes it in (`--build-arg ENTRYWAY_REVISION=<40-hex commit>`), and a runtime variable would make a node report a commit it was not built from.

## PostgreSQL

Entryway creates its tables automatically on first start.

- **On Railway.** Add a `Postgres` service and set `DATABASE_URL=${{Postgres.DATABASE_URL}}` on `entryway`.
- **Self-managed PostgreSQL.** Create a dedicated role and database owned by that role:

```sql
CREATE ROLE entryway LOGIN PASSWORD '<password>';
CREATE DATABASE entryway OWNER entryway;
```

For a self-managed remote server, append `?sslmode=verify-full` to `DATABASE_URL`. When using a private CA, also append `&sslrootcert=<path-to-CA-bundle>` inside the container. CI runs the database contracts on PostgreSQL 18; Railway's `${{Postgres.DATABASE_URL}}` needs neither parameter.

**Schema upgrades.** Startup runs native Drizzle migrations automatically and keeps existing data intact. Releases with schema migrations are a forward cutover: once a new node advances `schema_identity`, older nodes return HTTP 503 on `/_readyz` and stop admitting requests, so take a pre-deploy database backup if you need to roll back. If a database schema is unrecognized, diverged, or newer than the running release, startup stops with `SchemaConflict` without changing application data (it still creates the small `schema_identity_cutover` bookkeeping table); see [When a deploy fails with `SchemaConflict`](#when-a-deploy-fails-with-schemaconflict). For the multi-node procedure, see [Upgrade several nodes](#upgrade-several-nodes).

## Run locally

Start PostgreSQL, wait until it accepts connections, then start Mailpit and Entryway on one Docker network:

```sh
umask 077
docker network create entryway
docker run -d --name entryway-postgres --network entryway \
  -e POSTGRES_USER=entryway -e POSTGRES_PASSWORD=entryway -e POSTGRES_DB=entryway \
  postgres:18.7-trixie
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

- **Secret cleanup.** Both `entryway.env` and `local.env` contain generated secrets (and `recovery.txt` contains the offline PLC recovery key). Store them securely or delete both `entryway.env` and `local.env` after a throwaway local run.
- **Optional Mailpit.** If you skip Mailpit and omit all `MAIL_SMTP_*` variables, Entryway falls back to the sandbox default `mail-capture:2525`. Product mail is not initialized until the registry leaves `bootstrap` phase; once serving (or if a health incident triggers a notice), delivery attempts to `mail-capture:2525` fail visibly in the service logs and mail outbox.
- **Optional CORS ingress.** Build and run `ingress/Dockerfile` to add CORS headers for browser clients. For several nodes, list each one in `ENTRYWAY_UPSTREAM`, separated by spaces (for example `ENTRYWAY_UPSTREAM='entryway-a:3000 entryway-b:3000'`):

```sh
docker build -f ingress/Dockerfile -t entryway-ingress:local .
docker run -d --name entryway-ingress --network entryway \
  -e PORT=8080 -e ENTRYWAY_UPSTREAM=entryway:3000 -p 127.0.0.1:8080:8080 entryway-ingress:local
```

- **Verification scope on plain HTTP.** Against this local plain-HTTP container, use `curl` to verify startup, `/_health`, `/_readyz`, and `/_ready`. Signing into `/admin` with an external AT Protocol handle and completing first-run enrollment require a TLS origin such as Railway or a local TLS proxy.

## Run multiple nodes

Run several nodes when you want the service to survive the loss of one process. All nodes use one PostgreSQL database and must share the same issuer, signing material, registry keyring, targets, CA, contacts and other settings in `local.env`; only the container name differs. Several nodes add availability, not write throughput (see [Several nodes on one database](database.md#several-nodes-on-one-database)), and the database must allow every node's connections (see [Connection budget](database.md#connection-budget)).

Set `DEPLOYMENT_MODE=multi-node` in `local.env`. This declares the topology and refuses SQLite; it does not detect, register or coordinate nodes, so it cannot warn you about a node with different settings; [Compare what each node loaded](#compare-what-each-node-loaded) shows how to compare them yourself. If `entryway` from [Run locally](#run-locally) is already running, stop and remove it, then start both nodes from the same file. Neither node publishes a port: clients reach them through the ingress.

```sh
docker stop entryway && docker rm entryway
docker rm -f entryway-ingress 2>/dev/null || true   # the ingress from Run locally, if you started one
for node in entryway entryway-b; do
  docker run -d --name "$node" --network entryway \
    --stop-timeout 20 --env-file local.env entryway:local
done
docker build -f ingress/Dockerfile -t entryway-ingress:local .
docker run -d --name entryway-ingress --network entryway \
  -e PORT=8080 -e ENTRYWAY_UPSTREAM="entryway:3000 entryway-b:3000" \
  -p 127.0.0.1:8080:8080 entryway-ingress:local
```

`--stop-timeout 20` gives each node time to finish its drain before Docker kills it. The ingress variables are in the table under [Deploy on Railway](#deploy-on-railway); `ENTRYWAY_LB_POLICY=round_robin` makes the distribution deterministic.

- **Which node answered.** Every response from a node except `/_health` carries `x-entryway-instance`, the node's per-boot instance ID; the ingress's own refusals carry none. `curl -si http://127.0.0.1:8080/admin/login | grep -i x-entryway-instance` shows it; `docker logs entryway | grep entryway.started` shows the ID that container booted with. A restarted node has a new ID.
- **Add a node.** Start it with the same `--env-file`, wait until its log shows `entryway.started`, then start the ingress again with the new node added to `ENTRYWAY_UPSTREAM` (`docker rm -f entryway-ingress`, then the `docker run` above).
- **Remove a node.** Remove it from `ENTRYWAY_UPSTREAM` and restart the ingress, then `docker stop` the node. Stopping first also works: the node keeps serving until the ingress has withdrawn it.

Replacing the ingress container interrupts every client request while it is replaced, so add or remove nodes in a maintenance window. The smoke check does not exercise adding or removing a node.

### What clients see

The image smoke check (`bash tests/support/container-smoke.sh`) runs two nodes behind the shipped ingress and checks these bounds under a continuous request loop. Timings count from the signal or fault:

- **Graceful stop of one node.** No request is answered 502, 504 or 503; the stopping node keeps serving until it closes. It answers `/_readyz` with 503 `draining` as soon as its database probe returns (at most `DATABASE_PROBE_TIMEOUT_MS`) and keeps serving for `SHUTDOWN_WITHDRAWAL_MS`, so the ingress withdraws it before it closes. From 8 seconds after the stop signal, no response comes from the stopped node.
- **`SIGKILL` of one node.** At most the request that was in flight on it fails. From 8 seconds after the kill, every response is a success, redirect or client error from the survivor.
- **A node that is alive but not ready**, for example because it lost its database connection: it is withdrawn within 8 seconds, answers nothing afterwards, and rejoins within 10 seconds of recovering. Its `/_health` still answers 200 while it is withdrawn.
- **No node ready**, for example while PostgreSQL is down: the ingress answers 503 with `Retry-After: 2`, which the smoke check verifies from 8 seconds after the fault. The rest of this bullet follows from the ingress's `lb_try_duration 5s` setting and is not a smoke assertion. Every request waits up to 5 seconds first, because the ingress keeps looking for a ready node. If one becomes ready in that time the request is served, so a short outage can pass without any refusal. A client or monitor with a timeout of 5 seconds or less sees a timeout, not the 503. The wait is not configurable.

A killed node writes no `entryway.stopped` line.

### Activation with several nodes

After `Activate authority`, every node that started in bootstrap stops being ready and the ingress refuses requests until a node restarts: do activation and restart as one step. During that window each request takes about 5 seconds to be refused. See [Activate a fresh registry authority](pds-registry.md#activate-a-fresh-registry-authority) for the procedure with several nodes.

## Deploy on Railway

Run every `railway` command from the root of this checkout after linking it (`railway init` or `railway link`). `railway add` accepts neither `--project` nor `--environment`; if you run unlinked, export `RAILWAY_PROJECT_ID` and the environment UUID as `RAILWAY_ENVIRONMENT_ID` (passing the environment name returns `Unauthorized`).

Create a **new** project so private DNS resolves to IPv4 as well as IPv6, and select it before running service commands. Deployments trigger automatically from the `main` branch:

```sh
railway init --name entryway
```

To use an existing project instead, link it with its environment:

```sh
railway link --project <project> --environment <environment>
```

1. Add a `Postgres` service:

   ```sh
   railway add --database postgres --json
   ```

2. Add an `entryway` service from this repository, built with the root `Dockerfile`:

   ```sh
   railway add --service entryway --json
   ```

   The following table lists the required service settings for `entryway`:

   | Setting | Value |
   | --- | --- |
   | Source | This repository, branch `main` |
   | Dockerfile | `Dockerfile` (default) |
   | Healthcheck path | `/_readyz` |
   | Public domain | None |

   ```sh
   railway environment edit --service-config entryway deploy.healthcheckPath /_readyz
   railway environment edit --service-config entryway source.repo hypercerts-org/hypercerts-entryway
   railway environment edit --service-config entryway source.branch main
   ```

   **CLI caveat (`railway 5.78.0`).** `railway environment edit --service-config` prints `Environment <env> updated` and exits `0` without applying changes or starting a deploy. Confirm these settings in the Railway dashboard, or apply them through Railway's GraphQL API with `environmentStageChanges` (passing `{services: {<serviceId>: …}}` and `merge: true`) followed by `environmentPatchCommitStaged`. Connecting the repository starts an initial deploy that fails until variables are set; that failure is expected. Railway probes `/_readyz` over the private network without a public domain.

3. Set the `entryway` variables — every required variable from the preceding variable tables, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `PORT=3000`, and `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20`. Pipe generated values from `entryway.env` over stdin so no secret enters shell history. Pass `--skip-deploys` until the final redeploy:

   ```sh
   read -rsp 'Resend API key: ' RESEND_API_KEY; echo
   for name in JWT_SIGNING_KEY_JWK JWT_PUBLIC_KEY_HEX PLC_ROTATION_KEY_HEX PLC_ROTATION_KEY_DID PLC_RECOVERY_KEY_DID OAUTH_DPOP_SECRET BETTER_AUTH_SECRET ADMIN_PASSWORD ADMIN_UCAN_SIGNING_KEY PDS_REGISTRY_KEYRING; do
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
   railway variable set MAIL_FROM='Certified <login@example.org>' --service entryway --skip-deploys
   printf '%s' '{"fleet":"ops@example.org","hosts":{}}' | railway variable set PDS_HEALTH_CONTACTS --stdin --service entryway --skip-deploys
   railway redeploy --service entryway --yes
   ```

4. Add an `ingress` service from the same repository, built from `ingress/Dockerfile`. Keep `ingress` as the only public service:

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

   Apply the same `railway 5.78.0` dashboard or GraphQL verification from step 2 for `build.dockerfilePath`, `deploy.healthcheckPath`, and source repo/branch. Connecting the repository triggers the initial `ingress` deploy once settings and variables are in place.

   The following table lists the environment variables accepted by `ingress`:

   | Variable | Required | Example | Note |
   | --- | --- | --- | --- |
   | `PORT` | yes | `8080` | |
   | `ENTRYWAY_UPSTREAM` | yes | `${{entryway.RAILWAY_PRIVATE_DOMAIN}}:3000` | One or more `host:port` values of Entryway nodes, space-separated. |
   | `ENTRYWAY_LB_POLICY` | no | `least_conn` | Default `least_conn`, the production policy. `round_robin` exists for deterministic tests. Any other value, including the sticky policies, stops the ingress at startup. |
   | `ENTRYWAY_HEALTH_INTERVAL` | no | `2s` | Default `2s`. A Caddy duration: how often each upstream's `/_readyz` is probed. Interval plus timeout must not exceed Entryway's `SHUTDOWN_WITHDRAWAL_MS`. |
   | `ENTRYWAY_HEALTH_TIMEOUT` | no | `3s` | Default `3s`. A Caddy duration; keep it above Entryway's `DATABASE_PROBE_TIMEOUT_MS`. |
   | `TRUSTED_PROXIES` | no | `100.64.0.0/10` | Replaces Caddy's `private_ranges` default (which excludes `100.64.0.0/10`). List every trusted hop, space-separated. |
   | `CLIENT_IP_HEADERS` | no | `X-Real-IP` | Default `X-Forwarded-For`. Header Caddy reads from a trusted proxy for `{client_ip}`, space-separated. |

   The ingress probes `/_readyz` on every upstream and sends traffic only to upstreams whose last probe returned HTTP 200; one failed probe withdraws an upstream and one success restores it. A request is sent to another upstream when its connection failed or, for `GET`, after a failed round trip. When no upstream is ready, the ingress itself answers HTTP 503 with `Retry-After: 2`, `Cache-Control: no-store` and a body pointing to https://certified.instatus.com. It sends that 503 only after waiting up to 5 seconds for a node to become ready, and that wait applies to every request for as long as no node is ready; it is not configurable. A failed upstream round trip keeps Caddy's 502 or 504 with the same body and no `Retry-After`. A browser (a request whose `Accept` header contains `text/html`) gets a branded page that says the service is unavailable and links to the status page; an API client gets a JSON body. The page is `ingress/unavailable.html`, generated from the application's page renderer: after a change to the shared page styling, run `npm run build` and `npm run ingress:page` and commit the result, otherwise CI fails. After `Activate authority`, every node that started in bootstrap is withdrawn, so the ingress refuses requests until at least one node restarts: activation and restart are one maintenance step (see [Activate a fresh registry authority](pds-registry.md#activate-a-fresh-registry-authority)). A node that is asked to stop fails its probe as soon as its database probe returns (at most `DATABASE_PROBE_TIMEOUT_MS`) and keeps serving for `SHUTDOWN_WITHDRAWAL_MS`, so the ingress withdraws it before it closes. A graceful stop of one node behind this ingress therefore fails no request while another node is ready.

   A PDS behind Entryway shares one sign-in budget unless the ingress trusts its address; see [Run a PDS behind Entryway](pds-registry.md#run-a-pds-behind-entryway).

   On Railway, requests reach `ingress` through two rotating hops: an inner CGNAT proxy (`100.64.0.0/10`, outside Caddy's `private_ranges`) behind undocumented edge PoP addresses. Because Railway sets `X-Real-IP` to the client's remote address, setting `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP` recovers client addresses across PoPs without guessing public edge CIDRs. Verify this with the forged-header probes in step 8 of [Verify a new deployment](#verify-a-new-deployment). Keep all other services in the project under your control and assign a public domain only to `ingress`.

   Attach the issuer domain and wildcard handle domain, then create the exact DNS records returned (a CNAME, an `_acme-challenge` CNAME, and a TXT record):

   ```sh
   railway domain entryway.example.org --service ingress --port 8080 --json
   railway domain '*.users.example.org' --service ingress --port 8080 --json
   railway domain status entryway.example.org --service ingress --json
   ```

5. Configure a failed-deployment notification: either an email alert in the project's notification settings or a project webhook for `Deployment.failed`.

6. Verify readiness and startup logs:

   ```sh
   curl -fsS https://entryway.example.org/_readyz
   railway logs --service entryway --lines 50 --json
   ```

   Confirm the logs contain `entryway.started`. Keep `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20` or higher so redeploys drain cleanly.

## First run to a serving registry

Set `ADMIN_SEED_DID` to your AT Protocol DID before starting Entryway. On first boot, Entryway adds that DID to the `admins` table once. After you add another administrator at `/admin/admins`, you can remove the seed DID and it stays removed across restarts.

Sign in at `https://entryway.example.org/admin` with your AT Protocol handle. Login works with handles on any external PDS, even during `bootstrap` phase. An account on a PDS of this Entryway signs in through Entryway only, so it has to wait until account routes start in step 6; see [Who can sign in to the console](pds-registry.md#who-can-sign-in-to-the-console). For scripts and automation, call `/xrpc/org.hypercerts.entryway.admin.*` with `Authorization: Basic admin:<ADMIN_PASSWORD>`.

1. **Check the phase.** Open **Authority and Keyring** (`/admin/authority`) and confirm the phase is `bootstrap` (generation `1`).

2. **Share public trust settings with the PDS operator.** Copy the trust values from `/admin/authority`, have the PDS operator apply them, and restart the PDS. The following table maps each field to its Bluesky reference PDS variable:

   | Public trust field | Bluesky reference PDS variable |
   | --- | --- |
   | `issuer` | `PDS_ENTRYWAY_URL` |
   | `serviceDid` | `PDS_ENTRYWAY_DID` |
   | `jwtPublicKeyHex` | `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` |
   | `plcRotationKeyDid` | `PDS_ENTRYWAY_PLC_ROTATION_KEY` |

3. **Allowlist the PDS IP addresses and CA bundle.** Set `PDS_REGISTRY_TARGETS` to the PDS public and internal IP addresses (from `dig +short A <pds-host>` or `getent ahostsv4 <pds-host>`), set `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt`, and redeploy:

   - **Railway-hosted PDS.** Entryway requires HTTPS on both `publicUrl` and `internalUrl`, whereas Railway's `*.railway.internal` serves plain HTTP only. Set `internalUrl` equal to `publicUrl`.
   - **Dynamic edge IPs.** Railway does not guarantee static ingress IPs. If a pinned IP changes, update `PDS_REGISTRY_TARGETS`, redeploy, and reauthorize the host from `/admin/pds/<hostId>`.

4. **Stage the PDS host.** Open **Add PDS** (`/admin/pds/new`) and fill in the host ID, service DID, public and internal URLs, placement order, outbound PDS admin password, and generated inbound callback token:

   - Leave **Staged incoming migration** unchecked for initial empty-stock association, even when the PDS supports it. Enable it afterward by staging and promoting a successor revision on `/admin/pds/<hostId>`.
   - Copy the generated 32-byte base64url `inboundToken` to the PDS operator for `PDS_ENTRYWAY_ADMIN_TOKEN` before submitting. Entryway encrypts it on save and never displays it again.

5. **Verify, attest, and associate.** Wait for confirmation that the host is empty, the trust settings and inbound token were applied, and the PDS restarted. On `/admin/pds/<hostId>`:

   - Run **Run outbound check** and confirm it passes.
   - Complete the four **Attest** confirmations.
   - Select **Associate**.

6. **Activate the registry and redeploy.** On `/admin/authority`, select **Activate authority** to switch from `bootstrap` to `registry-serving`. Then redeploy `entryway` so account routes start:

   ```sh
   railway redeploy --service entryway --yes
   curl -fsS https://entryway.example.org/_health
   ```

   Confirm `/_health` returns `"role":"entryway"`.

7. **Review reserved handles.** Open **Clients & Settings** (`/admin/clients`) or call `updateRuntimeSettings` with `reservedHandles` (both are already live during `bootstrap`, so you can also do this earlier) before opening signups; see [Reserved handles](architecture.md#reserved-handles). Entryway's built-in default reserves common infrastructure, mail, and service labels (`admin`, `api`, `app`, `auth`, `bounce`, `entryway`, `mail`, `pds`, `smtp`, `www`, and others). Add the first label of any additional service host or explicit DNS record under a handle domain before creating that record: an explicit DNS record takes precedence over the handle wildcard and breaks handle resolution. Saving a custom list replaces the default, so keep the built-in labels you still need. Because an existing account keeps a handle it already holds, when adding a new explicit DNS record later, reserve the label first and then verify no account holds `<label>.<domain>` on `/admin/accounts` (or via `org.hypercerts.entryway.admin.listAccounts`; `GET /xrpc/com.atproto.identity.resolveHandle` answers `400 HandleNotFound` for taken-down and provisioning accounts) before creating the record.

8. **Enable placement.** On `/admin/pds/<hostId>`, wait until health shows `healthy` (two passing probes), then select **Enable**.

9. **Test signup.** Create a test account at `https://entryway.example.org`. When `PLC_DIRECTORY_URL` is `https://plc.directory`, signup creates a permanent production DID backed by Entryway's offline recovery key and active rotation key.

If a PDS IP address changes later, update the variable, redeploy, and reauthorize the host as described in [Reauthorize after a verifier policy change](pds-registry.md#reauthorize-after-a-verifier-policy-change). With several nodes this is a cutover for that host; see [With several nodes](pds-registry.md#with-several-nodes).

## Add another PDS host

Once `/admin/authority` shows `registry-serving`, add each additional empty PDS without activating the authority again:

1. **Configure the PDS and ingress.**
   - Apply the four public trust variables from `/admin/authority`.
   - Set `PDS_HOSTNAME`, `PDS_SERVICE_DID` (`did:web:<pds-host>`), a distinct `PDS_ADMIN_PASSWORD`, and a unique 32-byte unpadded base64url `PDS_ENTRYWAY_ADMIN_TOKEN` (reusing a token fails with `PdsInboundCredentialConflict`).
   - If you cloned an existing PDS service, generate fresh `PDS_JWT_SECRET` and `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` values so hosts never share signing keys.
   - If multiple Railway PDS services share one Caddy ingress, route by `Host` header to each service's `<service>.railway.internal:3000`. Confirm `/.well-known/oauth-protected-resource` and `/xrpc/com.atproto.server.describeServer` return HTTP 200 with the new host's DID and Entryway issuer.

2. **Add the host to `PDS_REGISTRY_TARGETS` and redeploy.**
   Resolve the new host's IP (`dig +short A <pds-host>` or `getent ahostsv4 <pds-host>`) and append `"https://<pds-host>":["<ip>"]` alongside existing entries. Do not overwrite existing hosts. Existing hosts stay healthy without reauthorization because verifier policy fingerprints are computed per host. With several nodes, restart the nodes one at a time; see [With several nodes](pds-registry.md#with-several-nodes).

3. **Stage, check, attest, and associate.**
   Open `/admin/pds/new` to stage the host (`stagedIncomingMigration` unchecked), then open `/admin/pds/<hostId>` to run the outbound check, attest, and associate. For rules on authority records that can block association, see [Drain and retire a host](pds-registry.md#drain-and-retire-a-host).

4. **Wait for health and enable.**
   On `/admin/pds/<hostId>`, wait until health reports `healthy` and `fresh` (two consecutive passing samples), then select **Enable**.

5. **Verify.**
   Confirm `/admin` lists both the new and existing hosts as `enabled` and `healthy`, and confirm `/_ready` returns `ready`.

## Change settings across several nodes

Each node reads its settings once, when it starts. Entryway keeps no list of nodes and cannot tell you that one was missed, so you must know how many nodes you run and compare what each one loaded.

### Compare what each node loaded

Read the latest `entryway.started` line of each node. This also works for a node the ingress has withdrawn. Read `instanceId` and `fingerprint` from it:

```sh
docker logs entryway-b 2>/dev/null | grep '"event":"entryway.started"' | tail -n 1
railway logs --service <node-service> --lines 200 --json
```

For nodes that are ready, ask through the ingress. The ingress chooses the node, so repeat the request until you have seen every node's `instance.instanceId`:

```sh
curl -fsS -u "admin:$ADMIN_PASSWORD" https://entryway.example.org/_ready
```

What must match before you continue:

| Change | Compare on every node |
| --- | --- |
| Activation | `fingerprint.authority` is `registry-serving` |
| Verifier targets or CA bundle | `fingerprint.verifier.targetsDigest` and `caDigest` |
| Health contacts | `fingerprint.healthContacts.digest` |
| Trusted clients or `OAUTH_CLIENT_URL` | `fingerprint.clients.trustedDigest` |
| Registry keyring | `fingerprint.keyring.activeKeyId`, `keyIds` and `keyChecks` (equal `keyIds` alone do not show equal keys) |
| `OAUTH_DPOP_SECRET`, `BETTER_AUTH_SECRET` | `fingerprint.secrets.dpop` and `fingerprint.secrets.session`, when they are not `null` |
| `ADMIN_UCAN_SIGNING_KEY` | `fingerprint.signing.adminUcanDid`, which is `null` without the key |
| A release | `fingerprint.application` and `fingerprint.schema` |
| Any of these, when finished | `fingerprint.digest` |

Nodes that report the same `fingerprint.digest` loaded the same values for the inputs in this table. Settings outside it, such as `ADMIN_PASSWORD`, SMTP and the tuning variables, are not compared: set them from one source.

A `null` under `secrets` means that secret is not 64 hexadecimal characters with at least 10 different characters, as the generator produces. Nothing derived from it is published, so two nodes that both report `null` are not shown to agree: compare such a secret at its source.

A node that has not restarted keeps its old fingerprint. A restart with unchanged settings keeps the fingerprint and changes only `instanceId`.

### Restart one node at a time on local Docker

This continues from [Run multiple nodes](#run-multiple-nodes): it uses the node names `entryway` and `entryway-b` and the `local.env` that sets `DEPLOYMENT_MODE=multi-node`.

1. Change the setting in `local.env`, or in the file that `local.env` points to (for example a mounted contacts or keyring file), so that every node reads the new value.
2. Stop one node, remove it and start it again with the same command as in Run multiple nodes:

   ```sh
   docker stop entryway-b && docker rm entryway-b
   docker run -d --name entryway-b --network entryway \
     --stop-timeout 20 --env-file local.env entryway:local
   ```

   The stop takes about `SHUTDOWN_WITHDRAWAL_MS` longer than the node needs to finish its requests, because it keeps serving until the ingress has withdrawn it.
3. Wait until the node is ready, then read its start line:

   ```sh
   for i in $(seq 60); do
     docker exec entryway-b node -e 'fetch("http://127.0.0.1:3000/_readyz").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' && break
     [ "$i" = 60 ] && { echo "entryway-b is not ready after 60 s; read docker logs entryway-b" >&2; break; }
     sleep 1
   done
   docker logs entryway-b 2>/dev/null | grep '"event":"entryway.started"' | tail -n 1
   ```

4. Check that requests through the ingress reach the new process: its `instanceId` appears in the `x-entryway-instance` response header. Repeat the request until you have seen it:

   ```sh
   curl -si http://127.0.0.1:8080/admin/login | grep -i x-entryway-instance
   ```

5. Repeat for the next node. Finish when every node reports the same `fingerprint.digest`.

### Restart one node at a time on Railway

This applies when each node is its own Railway service listed in the ingress's `ENTRYWAY_UPSTREAM`.

1. Set the changed variable on every node service with `--skip-deploys`, or change one shared variable that every node service references.
2. Redeploy one node service. Railway makes the new deployment active only after `/_readyz` answers 200, then sends `SIGTERM` to the previous one:

   ```sh
   railway redeploy --service <node-service> --yes
   ```

3. Wait until the previous deployment has logged `entryway.stopped`. Take `<old-deployment-id>` from `platform.deploymentId` in the old node's `entryway.started` line, which you read before the redeploy. Until then two processes of that node are running: the old one still holds the old settings and still counts toward the [connection budget](database.md#connection-budget).

   ```sh
   railway logs <old-deployment-id> --service <node-service> --lines 50 --json
   ```

4. Read the new deployment's `entryway.started` line and compare its fingerprint.
5. Check through the ingress that the new deployment answers: its `instanceId` appears in `x-entryway-instance`.
6. Repeat for the next node service.

Keep `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=20` or higher: it is in seconds, `SHUTDOWN_TIMEOUT_MS` is in milliseconds, and the first must be larger than the second divided by 1000 (15 seconds for the default `15000`).

### What clients see while nodes restart

- **A node restarted in place (the same container) behind the shipped ingress fails no request while another node is ready.** It answers `/_readyz` with 503 `draining` as soon as its database probe returns (at most `DATABASE_PROBE_TIMEOUT_MS`) and keeps serving for `SHUTDOWN_WITHDRAWAL_MS`, so the ingress withdraws it before it closes. See [What clients see](#what-clients-see) for the other faults.
- **Flows continue on another node.** Sign-in codes, pending authorizations, refresh tokens and browser sessions live in the database, so a flow started on one node continues on another or on its replacement.
- **Pending authorizations still expire.** An authorization expires five minutes after its last activity. An open email-code page renews it every 60 seconds while visible, up to the 15-minute sign-in limit; once it has expired the page offers "Start over", which returns the user to the client with `error=access_denied`. That return works for 24 hours after the request expired.
- **A killed node can fail a request.** A node stopped by `SIGKILL` or a crash can fail the request it was serving.

## Sign-in settings after upgrading

Three settings decide what people see when they sign in. None is an environment variable; set them on **Clients & Settings** (`/admin/clients`) or through `updateRuntimeSettings`, and each applies to the next request without a restart.

- **Terms of service and privacy policy.** Under **Terms & Privacy Policy**, enter both `https` addresses (`termsOfServiceUrl` and `privacyPolicyUrl`; no user name, password, spaces or control characters; at most 2048 characters each). The email form then ends with "By signing in, you agree to Certified's Terms of Use and Privacy Policy", and both account choosers and the consent page offer both as short links. The code page, the handle page and notices carry none. With one address alone the setting is saved and the page says the line is hidden; nothing is shown until both are set. Leave a field blank to remove that link.
- **Code length.** ePDS sends six-digit codes; Entryway's default is eight. To match ePDS, set **Code length** to 6 under **Sign-in Code Policy**. Codes already sent stay valid under the length they were issued with. The rules are in [Sign-in code policy](architecture.md#sign-in-code-policy).
- **Sender name.** Sign-in mail is titled "Your Certified sign-in code" and shows the code alone near the top. A bare `MAIL_FROM` address is sent as `Certified <address>`; to use another name, set a display name in `MAIL_FROM`. An application's name becomes the sender only for a trusted client that supplies its own HTML email template. The Resend webhook compares the `MAIL_FROM` mailbox whatever the display name is.

The sign-in screens of this release post to `/auth/remembered-login`, `/auth/another-account` and `/auth/choose` in ways the previous release refuses, so nodes of the two releases cannot serve side by side: see [Cut over for another reason](#cut-over-for-another-reason).

## Upgrade several nodes

Nodes of two releases can serve side by side only when both releases use the same database schema and the newer one does not change how sign-in, authorization or device records are written. Every other release is a coordinated cutover. Decide which it is before you start.

### Decide: roll or cut over

Check every row that applies to the release; one row that says cut over decides it.

| Change | How | Why |
| --- | --- | --- |
| A release with the same `schema` values (`identity`, `migrations`, `head`) and no cutover note | Roll: one node at a time | Nodes share all state in the database; a node restarted in place behind the shipped ingress fails no request, provided the release being stopped already has `SHUTDOWN_WITHDRAWAL_MS`; rolling onto the first release that has it can still answer 502 from the old nodes |
| A release whose schema `identity` differs and whose image has more migrations than the nodes report | Cut over | The first new node migrates the database; every older node then fails `/_readyz` and refuses requests. An image with fewer migrations is a rollback: it fails with `SchemaConflict` and needs a backup restore |
| A release whose note says "coordinated cutover" (for example a change to authorization codes or device memberships) | Cut over | Mixed releases can answer `invalid_request` or `invalid_grant`; clients must restart authorization |
| Adding a verifier origin for a new host | Roll | Existing hosts' policy fingerprints do not change |
| Changing an existing host's addresses | Cut over for that host | Restarted nodes refuse the host until its policy is transitioned and reauthorized |
| Registry keyring, phase 1 or phase 2 | Roll, with the checks of the [keyring runbook](pds-registry.md#rotate-the-registry-keyring) | Each phase is safe once every node reports the same keyring; a node left behind withdraws itself |
| Health contacts | Roll | Until every node has restarted, a notice goes to the contacts of the node that records the incident |
| Trusted clients, `OAUTH_CLIENT_URL`, tuning variables | Roll | Each node applies the value it loaded at start, so behaviour differs between nodes until all have restarted (for example which client skips consent). `SHUTDOWN_WITHDRAWAL_MS` must stay below `SHUTDOWN_TIMEOUT_MS` on every node |
| `ADMIN_PASSWORD` | Roll | Each node accepts only the value it loaded. During the rollout an administrator request through the ingress gets 401 from the nodes that hold the other value |
| `ADMIN_UCAN_SIGNING_KEY` | Cut over, as in [Replace the UCAN signing key](#replace-the-ucan-signing-key) | A node with another key, or without one, answers 401 to every grant that this key signed |
| `OAUTH_ISSUER_URL`, `SERVICE_DID`, the other signing keys, `OAUTH_DPOP_SECRET`, `BETTER_AUTH_SECRET` | Not a rolling change | Nodes with different values reject each other's tokens, proofs and sessions; `fingerprint.signing` and `fingerprint.secrets` show a node that differs. Never change the issuer or the service DID |

**How to tell before you deploy.** Compare the new image with what the nodes report.

- Schema: run

  ```sh
  docker run --rm --entrypoint sh <new-image> -c 'cd dist/src/database/migrations/postgresql && sha256sum ../../schema/postgresql.sql && ls */migration.sql | sort | tail -n 1 | cut -d/ -f1 && ls */migration.sql | wc -l'
  ```

  and compare the three lines with `fingerprint.schema.identity`, `fingerprint.schema.head` and `fingerprint.schema.migrations` of a running node. All three equal: the schema allows a roll. The identity differs and the image has more migrations than the node reports, with the node's `head` among them: cut over. The identity differs and the image has fewer migrations, or a different `head`: it is an older or diverged image, and starting it against this database fails with `SchemaConflict`; going back to it means restoring a backup (step 6 of the cutover procedure), not a cutover. The identity is equal but `head` or `migrations` differs: do not deploy that image; it will stop at startup with `SchemaConflict`.
- CA bundle: a different bundle needs only a restart, not a cutover. To see which bundle a node loaded, read `fingerprint.verifier.caDigest`; for the image's bundle compare it with `docker run --rm --entrypoint sha256sum <new-image> /etc/ssl/certs/ca-certificates.crt`. A CA file you mount yourself does not change with the image.
- The release note says when a release needs a cutover for another reason.

**Before either procedure.** Keep the nodes' clocks synchronized, and keep the PostgreSQL connection budget large enough for old and new processes that overlap (see [Connection budget](database.md#connection-budget)).

### Roll a release

1. Confirm that the checks above say "roll".
2. Replace one node with the new image, following [Restart one node at a time on local Docker](#restart-one-node-at-a-time-on-local-docker) or [on Railway](#restart-one-node-at-a-time-on-railway). On Railway, `railway redeploy` redeploys the existing build; a push to the tracked branch rebuilds the node services.
3. Wait until it is ready and compare: `fingerprint.application` shows the new version or revision; `fingerprint.schema` is unchanged in all three values; `fingerprint.verifier.caDigest` may differ if the image carries a newer CA bundle, which needs no cutover.
4. Repeat for the next node.
5. Done when every node reports the same `fingerprint.digest`.

To go back, roll the previous image the same way; this is possible only because `identity`, `migrations` and `head` did not change.

### Cut over to a release that changes the schema

1. Take a database backup. Going back after the migration needs it.
2. Start one node of the new release. It takes the migration lock, migrates, and advances the schema identity. Writes on other nodes wait while it holds the lock.
3. From that moment every node of the old release answers `/_readyz` 503 and refuses new requests with 503 and `Retry-After: 2`; the ingress withdraws them. Only upgraded nodes serve, so capacity is reduced until step 4 is finished. If the first new node does not become ready, no node serves.
4. Replace the remaining nodes without delay.
5. Done when every node reports the new `fingerprint.schema` and the same `fingerprint.digest`.
6. Going back: restore the backup and start the old release on every node. A node of the old release started against the migrated database stops with `SchemaConflict`; see [When a deploy fails with `SchemaConflict`](#when-a-deploy-fails-with-schemaconflict).

A database contract test pins that a running node stops being ready when the stored schema identity changes, and another pins that an older build fails to start with `SchemaConflict` on a changed identity. The refusal of requests with 503 comes from the lifecycle code and its own tests. A cutover between two releases on several nodes has not been rehearsed.

### Cut over for another reason

Use this for a release whose note asks for a coordinated cutover without a schema change. Replace all nodes in one maintenance window instead of one at a time, so that old and new nodes serve together for as short a time as possible; expect clients in the middle of an authorization to have to start again. When the release note says every host's verifier-policy fingerprint changes, from the first replaced node on each upgraded node refuses checks, health sampling and outbound calls for every host, and once all nodes are replaced no host is sampled at all until the policy is transitioned; a host that is not sampled for 45 seconds opens a monitoring-stale incident. So replace the nodes quickly, and run `transitionPdsPolicy`, `checkPdsHost` and `reauthorizePdsHost` for every host immediately after the last node is replaced, following [Reauthorize after a verifier policy change](pds-registry.md#reauthorize-after-a-verifier-policy-change). Otherwise follow only the steps the release note names.

### Replace the UCAN signing key

Entryway does not stop nodes that hold different keys from serving together, so set, replace or remove `ADMIN_UCAN_SIGNING_KEY` on all nodes in one maintenance window.

A new key gives Entryway a new UCAN identity (`did:key`), and every grant names the old one. So a replacement ends **every** UCAN grant at once, on every PDS, together with everything that the holders delegated further. Delegated admin keys with a secret, accounts and sessions are not affected.

1. Generate a key: `docker run --rm entryway:local node scripts/generate-secrets.mjs 2>/dev/null | grep '^ADMIN_UCAN_SIGNING_KEY='`. Use only this line of the output.
2. Set it on every node and replace all nodes.
3. Compare `fingerprint.signing.adminUcanDid` on every node.
4. Revoke the old grants and issue new ones. The list of a PDS does not show which key signed a grant.

## When a deploy fails with `SchemaConflict`

Entryway upgrades databases forward automatically, but fails closed with `SchemaConflict` if the database does not match a known migration prefix. Common causes are rolling back to an older release after a migration ran, booting against a pre-migration database older than the baseline schema, or a tampered migration history.

- **Symptom.** Deploy status shows `FAILED`, the previous deployment keeps serving, and logs contain `SchemaConflict` with `"Database schema does not match this application"`.
- **Safe recovery (production).** Keep the compatible release running, or restore a database backup taken before the failed rollout. Never drop a production schema.
- **Cutover interrupted after the migrations committed.** Restart the **same new** release; it completes the cutover by itself instead of failing with "Database schema does not match this application". On SQLite only, if the foreign-key check still reports violations the restart is still refused with `SchemaConflict` and the message "Database foreign key check failed": fix or remove the orphan rows reported by `PRAGMA foreign_key_check`, then restart. The previous release cannot start on the migrated database, so restoring the backup (losing later writes) remains the only way back. A database left interrupted by a build without this change has no recorded cutover and still needs the backup.
- **Several nodes.** A node of an older release that is already running does not fail with `SchemaConflict`; it stays alive, answers `/_readyz` 503 and refuses requests until it is replaced. `SchemaConflict` appears only when a release starts.
- **Reset (disposable environments only).** Drop and recreate the schema, then redeploy:

  ```sh
  railway connect Postgres
  ```

  ```sql
  DROP SCHEMA public CASCADE; CREATE SCHEMA public;
  ```

  ```sh
  railway redeploy --service entryway --yes
  ```

  After a reset, repeat [First run to a serving registry](#first-run-to-a-serving-registry) with emptied or new PDS hosts and keep the same secrets. DIDs created before the reset remain orphaned on PLC.

## Observe

Use these endpoints, admin pages, and structured logs to monitor a running deployment:

- **Liveness.** `GET /_health` returns `{"status":"ok","role":…}` (`registry-bootstrap` before activation, `entryway` afterward).
- **Readiness.** `GET /_readyz` returns HTTP 200 `ready`, or HTTP 503 `unavailable` or `draining`. Railway gates deploys on it. `unavailable` also covers a multi-node process whose registry keyring lacks a key that stored credentials reference; see [Rotate the registry keyring](pds-registry.md#rotate-the-registry-keyring).
- **Operator status.** `GET /_ready` requires `ADMIN_PASSWORD` in both phases and answers HTTP 401 without it. After 60 rejected credentials in 15 minutes from one IPv6 `/56`-normalized client address (shared through the database per role, with a bounded in-memory outage fallback), Entryway returns HTTP 429 with `Retry-After`; valid credentials are never counted.
  - Mounted before admission so operators still receive HTTP 503 diagnostics (`status`, `reason`, `dependencies`, and, in serving phase, `recovery`) while a node is draining, missing keyring keys, or disconnected from the database.
  - Because Caddy's `reverse_proxy` removes any replica whose `/_readyz` is unready, requests to the public issuer URL only reach ready replicas (or receive a generic 503 from Caddy when no replica is ready). To inspect a draining or unready replica's HTTP 503 `/_ready` diagnostics directly, query that replica's private/internal address with the issuer `Host` header:

  ```sh
  # Through ingress (answers from a ready replica):
  curl -fsS -u "admin:$ADMIN_PASSWORD" https://entryway.example.org/_ready

  # Directly against an unready or draining replica:
  curl -sS -u "admin:$ADMIN_PASSWORD" -H "Host: entryway.example.org" http://<replica-internal-address>:3000/_ready
  ```

  - Both phases return `instance`, `fingerprint`, and `authorityPhase`; in bootstrap phase, HTTP 200 returns only those three fields, while HTTP 503 adds `status`, `reason`, and `dependencies` (`database` and `keyring`). After activation, serving responses also include `status`, `reason`, `schema`, `pending`, `dependencies` (`database`, `keyring`, `pdsFleet`, `mail`), `recovery`, and `custody` (with `pdsFleet` and `recovery` set to `null` during database outages).
  - The `instance` object names the answering process: `instanceId` (matching `x-entryway-instance` and `entryway.started`), `deploymentMode`, `hostname`, and `platform` (`replicaId` and `deploymentId` when Railway sets `RAILWAY_REPLICA_ID` or `RAILWAY_DEPLOYMENT_ID`):

  The `instance` object looks like this (placeholder values; `platform` is omitted when neither variable is set):

  ```json
  {"instance":{"instanceId":"00000000-0000-4000-8000-000000000000","deploymentMode":"multi-node","hostname":"entryway-b","platform":{"replicaId":"replica-1","deploymentId":"deployment-1"}}}
  ```

  The `fingerprint` object reports what this process loaded at start; it never changes while the process runs. Its parts:

  - `digest`: one SHA-256 over every part below.
  - `application`: `version`, and `revision`, when a 40-character commit is available: the source commit baked into an image built with `--build-arg ENTRYWAY_REVISION=<40-hex commit>`, or else `RAILWAY_GIT_COMMIT_SHA` on Railway git deployments. The baked value wins when both are valid.
  - `schema`: `backend`, `identity`, `migrations` and `head` of the database schema this release expects.
  - `authority`: the application this process mounted, `bootstrap` or `registry-serving`.
  - `keyring`: `activeKeyId`, the sorted `keyIds` it loaded, and `keyChecks`, one 12-character check value per loaded registry key. The check value is a one-way keyed function of the key bytes, so two nodes that hold the same key ID with different key bytes differ; equal `keyIds` alone do not show equal keys.
  - `verifier`: `digest`, `targetsDigest`, `caDigest` (the SHA-256 that `sha256sum` prints for the CA file) and the number of `origins`.
  - `signing`: the public identifiers `issuer`, `serviceDid`, `jwtPublicKeyHex`, `plcRotationKeyDid`, `plcRecoveryKeyDid` and `adminUcanDid`, the `did:key` of `ADMIN_UCAN_SIGNING_KEY` or `null` without it; the whole part is `null` when the issuer or a key setting is unusable.
  - `secrets`: `dpop` and `session`, 12-character check values derived from `OAUTH_DPOP_SECRET` and `BETTER_AUTH_SECRET` with a one-way keyed function, never the secrets. Each is `null` when the secret is not 64 hexadecimal characters with at least 10 distinct characters, as `scripts/generate-secrets.mjs` produces; nothing derived from such a secret is published, so the fingerprint cannot show whether nodes agree on it.
  - `clients.trustedDigest`: the trusted-client list as resolved, including the default built from `OAUTH_CLIENT_URL`.
  - `healthContacts.digest`: a plain SHA-256 of the contact list. It shows a difference between nodes; someone who can read it could confirm a guessed list.

  Nodes that report the same `fingerprint.digest` loaded the same values for these inputs. Other settings are not covered: `ADMIN_PASSWORD`, the private signing keys, SMTP, `SERVICE_HANDLE_DOMAINS` (nor the list an administrator stores, which nodes share through the database), `PLC_DIRECTORY_URL` and the tuning variables. The fingerprint holds identifiers, digests and check values only. `authorityPhase` is read from the database on every request and is not part of the digest; a node whose `fingerprint.authority` differs from `authorityPhase.phase` needs a restart.

- **Operator operation and account diagnostics.** Use Basic-authenticated `GET /_operations/pending`, `POST /_operations/status`, `POST /_operations/account-diagnostics`, and `POST /_operations/recovery` to inspect secret-free pending operations, uncertain external attempts, redacted mail outbox failures, and per-account independent recovery authority without direct SQL. For categories, fields, and Basic-auth lockout limits, see [Shared account operation ownership and recovery](shared-operations.md#abuse-controls-and-rateattempt-limits).

- **Which node answered.** The `x-entryway-instance` response header carries the same `instanceId`; `/_readyz` sends it as well.
- **Admin interface and XRPC.** Inspect fleet health, per-host details, active drains, and retirement blockers at `/admin` and `/admin/pds/<hostId>`, find accounts at `/admin/accounts` and read one at `/admin/accounts/<did>`, or query `/xrpc/org.hypercerts.entryway.admin.*` from scripts. On the account's page an administrator can change the email, send mail, deactivate or reactivate the account, revoke all its sessions, [move it to another PDS](pds-registry.md#move-one-account-to-another-host), take it down, delete it and authorize recovery of an uncertain operation. Each form names the account and is confirmed with a checked box or, for an email change, a move and a deletion, with the typed handle. Reactivating cancels a deletion that the user scheduled; an administrator cannot schedule one. Revoking the sessions keeps the main password and the app passwords, but signs the user out of every account of the same sign-in identity.
- **Finding accounts.** Filter the list by PDS, status, confirmed or unconfirmed email, and state that needs attention. The search reads its term like this:
  - With `did:` at the start: a DID or the start of one, with at least four characters after the method, such as `did:plc:abcd`. Case matters.
  - With an `@` inside: a whole email address, or the start of one. What could be a whole address, such as `alice@example.co`, matches that address only; to find longer ones, leave out the last part (`alice@example`).
  - Anything else: the start of a handle or of an email address.

  A search term travels in the URL of `/admin/accounts` and of `listAccounts`, so a proxy in front of Entryway that logs request URLs records it, and it can be an email address.
- **Audit records of account actions.** Each account action by an administrator is stored in the database, in `key_value_state` under the namespace `security:events`; no page or method lists them. A record holds the type (`admin-takedown`, `admin-takedown-reversed`, `admin-content-takedown` for a [record or blob](data-custody.md#takedown-of-a-record-or-a-blob), `admin-delete`, `admin-email-change`, `admin-handle-change`, `admin-password-set`, `admin-mail`, `admin-deactivate`, `admin-reactivate`, `admin-sessions-revoked`, `admin-invites-disabled`, `admin-invites-enabled`, `admin-move`, `admin-move-cancelled` or `admin-recovery-authorized`), the account's `did`, the administrator's DID in `actorDid` (`null` for the shared `ADMIN_PASSWORD`, also in a `com.atproto.admin.*` call), `actorRole` and the time. For a [delegated admin key](pds-registry.md#delegated-admin-keys), `actorRole` is `delegated-key`, `keyId` is the public id of the key and `actorDid` is who created it. A mail record is written before the mail is sent, so it does not prove delivery. `admin-deactivate` and `admin-reactivate` are written before the PDS is asked, so such a record can exist for a change that did not take effect; its `operationId` names the operation. `admin-handle-change` is written when the signed change is saved, before it is published, or, when an administrator finishes a change that needs no new signature, when Entryway saves the handle; it holds both handles. `admin-invites-disabled` and `admin-invites-enabled` hold the `note` of the request, or `null`, and a repeat that changes nothing leaves none. `admin-move` is written when the move is saved, before any PDS is asked, so it does not prove that the account moved; it holds the `transferId` and the ids of both hosts. No record holds a password or the text of a mail; an email change holds both addresses. Mail that a PDS sends through Entryway with a service token is not an administrator's and leaves none. `POST /_operations/recovery` writes no record here: its authorization stays with the attempt.
- **Log line of each administrative change.** Every change through `/admin` or `org.hypercerts.entryway.admin.*`, and every one with a [delegated admin key](pds-registry.md#delegated-admin-keys), writes one JSON line to stdout, also when it is refused for the role, the CSRF token, the capabilities or its content. It has `event` (`admin.action`), `action` (the method name, or the route pattern of the page, such as `/admin/pds/:hostId/stage`), `actorDid` (`null` for `ADMIN_PASSWORD`), `actorRole` (`fleet-admin`, `pds-operator` or `delegated-key`), `keyId` for a delegated key only (its public id; `actorDid` is then who created it), `operationId` and `outcome` (`ok` or an error code). It never holds the account, the PDS or anything else that was sent. Signing in or out, a request without a valid credential, a `com.atproto.*` call with `ADMIN_PASSWORD`, `reconcile` and `registerScopeReference` do not write it. Neither does a request whose body cannot be read, such as broken JSON or one that is too large: Entryway refuses it before it checks who sent it.
- **Log line of a refused UCAN request.** A request with a [key for a `did:key`](pds-registry.md#keys-for-a-didkey-ucan) that gets `401` writes one JSON line to stdout with `admin.key_refused` in `event`, `operationId`, and in `code` the reason that the caller is not told, such as `ucan_expired`, `ucan_input`, `ucan_replay` or `ucan_grant` for a grant that is revoked, expired or not known. `ucan_subject` is a request for another DID than that of this node's `ADMIN_UCAN_SIGNING_KEY`, and `ucan_unconfigured` one on a node without that key: when many of them come, compare `fingerprint.signing.adminUcanDid` on every node. These two do not count towards the limit of refused keys, except `ucan_subject` for a container with gzip. `rootCid`, the id of the key that the request names, is there only when every signature was valid. It never holds a token.
- **Log line of each other read with a key.** `getAccountInfo`, `getAccountInfos`, `searchAccounts`, `getSubjectStatus` and `getInviteCodes` with a valid [delegated admin key](pds-registry.md#delegated-admin-keys) write one JSON line to stdout, also when they are refused or fail. It has the fields of the line of an administrative change, with `admin.read` in `event`, and the PDS of the key in `hostId`. It holds nothing of the request and of the answer: no account, no address and no search term. A read with `ADMIN_PASSWORD` writes none.
- **Log line of each repository read.** Every [repository read](pds-registry.md#read-repositories) that Entryway accepts for a PDS writes one JSON line to stdout when it ends. It has the fields of the line above, with `admin.read_proxy` in `event`, and the PDS in `hostId`; `ADMIN_PASSWORD` is logged as well. It names no account and no content. `outcome` is `ok`, the error code of the answer, or why an answer was cut off: `ClientClosed`, `PdsInterrupted`, `PdsResponseTooLarge`, `PdsTimeout` or `ServiceStopping`. `PdsTimeout` also covers a client that took nothing for 30 seconds. The last five have no line of the event `request.failed`.
- **Structured JSON logs.** `entryway.started` (with `issuer`, `instanceId`, `deploymentMode`, `databaseBackend`, `hostname`, the optional `platform` and `fingerprint`; the log line is how to read the configuration of a node the ingress has withdrawn) and `entryway.stopped` (with `outcome`, `instanceId`, `hostname` and the optional `platform`) write to stdout; `registry.keyring.unavailable`, `worker.failed`, `request.failed`, `pds-health.sample.failed`, `login-hint.lookup-failed`, `session.did-doc-omitted`, and `entryway.stop.failed` write to stderr. `railway logs --json` flattens the JSON line to top-level fields (`.event`, `.code`, `.outcome`, `.operationId`). `session.did-doc-omitted` carries the directory's HTTP `status`, or 500 when it did not answer. Correlate requests by `x-request-id` (which equals `operationId`):

  ```sh
  railway logs --service entryway --lines 200 --json
  railway logs --service entryway --lines 200 --filter "request.failed" --json
  ```

  A failed request logs `{status, code, operationId}`. Because `railway logs` defaults to the active deployment, pass the replaced deployment ID to confirm `entryway.stopped` with `"outcome":"complete"` after a redeploy:

  ```sh
  railway logs <old-deployment-id> --service entryway --lines 50 --json
  ```

- **Health incidents.** Incident notices mail contacts in `PDS_HEALTH_CONTACTS`; unresolved notices appear on `/admin/pds/<hostId>`.

### Log Resend email events (optional)

If you send Entryway mail through Resend, you can have Resend report delivery events (delayed, bounced, complained) to Entryway, which writes them to the service logs. This is for operators diagnosing mail that does not arrive. Entryway works the same without it, and with any other SMTP provider. No environment variable is involved: you configure it in the Admin interface, and until you enable it `POST /webhooks/resend` answers `404` like any unknown path.

1. In the Resend dashboard, add a webhook for `https://entryway.example.org/webhooks/resend` (your issuer URL) and subscribe it to `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.opened`, `email.bounced`, `email.failed`, `email.complained`, `email.suppressed` and `email.scheduled`. Entryway acknowledges `email.clicked`, `email.received` and any other event type without logging it. `email.opened` arrives only if you turn on open tracking for the sending domain in Resend.
2. Copy the webhook's signing secret (`whsec_…`) from the Resend dashboard.
3. Open **Clients & Settings** (`/admin/clients`), find **Resend Email Event Logs**, paste the secret, tick **Log Resend delivery events** and save. From a script, call `setResendWebhook` instead:

   ```sh
   curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
     --data '{"enabled":true,"secret":"whsec_…"}' \
     https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.setResendWebhook
   ```

   The response, the page and `getRuntimeSettings` show only `{"enabled":…,"configured":…}`. The secret is stored encrypted under the registry keyring, never shown again, and re-encrypted by `rewrapKeyring` during a [keyring rotation](pds-registry.md#rotate-the-registry-keyring). To replace it, save a new secret; to stop logging, save with `enabled` off (the stored secret is kept, and you can switch back on without pasting it again).
4. Send a sign-in code through your production SMTP configuration and look for `mail.provider-event` lines with `eventType` `sent` and `delivered` in the logs. Resend does not document whether SMTP-submitted mail emits webhooks, so confirm this before relying on the logs.

Each logged event is one JSON line: `event` (`mail.provider-event`), `provider` (`resend`), `eventId`, `eventType` (`sent`, `delivered`, `delayed`, `opened`, `bounced`, `failed`, `complained`, `suppressed` or `scheduled`), `occurredAt`, `messageId` and `recipientDomain` (the lower-cased domain of the recipient, for example `hotmail.com`, which is enough to see that one provider is deferring your mail; it is left out when the recipient cannot be parsed or its domain is not a plain host name of letters, digits, dots and hyphens, such as an internationalized domain name or one containing `_`, and the event is still logged). `delayed`, `complained` and `suppressed` log at `warn` (stderr); the rest log at `info` (stdout). The recipient address and the subject are never logged, because a subject can carry a sign-in code; to find the recipient of one message, look up its `messageId` in the Resend dashboard. Nothing is stored in the database. A request with a missing or invalid signature, or a timestamp more than five minutes from the server's clock, is refused with `401` and logs `mail.provider-event.rejected` with a `reason`.

Resend webhooks cover your whole Resend account, so Entryway logs only events whose `from` mailbox equals the address in `MAIL_FROM`; others are acknowledged without logging. Entryway environments that share a Resend account must use distinct `MAIL_FROM` addresses, or their events cannot be told apart. Resend retries and may deliver one message's events out of order: deduplicate by `eventId` and order each `messageId` by `occurredAt`. An `opened` event only means the tracking pixel was fetched. The route accepts at most 300 requests per minute from one client address. That limit applies before the check of the setting, so a flood of requests to `/webhooks/resend` gets `429` even while the receiver is disabled; within the limit, a disabled receiver answers `404`.

## Verify a new deployment

Run these checks once after the first deployment:

1. Confirm both builds succeed and each deployment reaches `SUCCESS` only after `/_readyz` returns HTTP 200. Keep `entryway` without a public domain so Railway probes `/_readyz` over the private network; adding a public domain bypasses `ingress` CORS and `X-Forwarded-For` stripping.

2. Run `railway logs --service entryway --lines 50 --json` and confirm `entryway.started` appears.

3. Run `curl -i -u admin:wrong https://entryway.example.org/xrpc/org.hypercerts.entryway.admin.getAuthorityPhase` and confirm HTTP 401. Confirm the logs contain a `request.failed` entry with `"code":"AuthRequired"` whose `operationId` matches the response's `x-request-id`.

4. After a redeploy, run `railway logs <old-deployment-id> --service entryway --lines 50 --json` on the replaced deployment and confirm `entryway.stopped` with `"outcome":"complete"`.

5. Confirm `/admin/authority` (or `GET /xrpc/org.hypercerts.entryway.admin.getAuthorityPhase`) reports `bootstrap` before activation and `registry-serving` afterward.

6. Request `https://alice.users.example.org/.well-known/atproto-did` and confirm it returns the DID with `Access-Control-Allow-Origin: *`. (Step 9 of the first-run procedure creates a permanent DID on `plc.directory` unless `PLC_DIRECTORY_URL` points to a test directory.)

7. Confirm a Resend OTP email arrives.

8. **Verify client address forwarding through `ingress`.** Probe a temporary second ingress pointed at a temporary `traefik/whoami` service with a generated Railway domain so production `ingress` keeps serving Entryway:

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

   With `railway 5.78.0`, apply `build.dockerfilePath` and `source.repo`/`source.branch` in the dashboard or via GraphQL because `railway environment edit --service-config` is a no-op.

   In the following checks, `<probe-domain>` is the domain returned by the final command:

   - Request `https://<probe-domain>/` several times and confirm `X-Forwarded-For` reports only your public IP address as one entry on every request.
   - Repeat with forged headers:

     ```sh
     curl -fsS -H 'X-Forwarded-For: 198.51.100.7' https://<probe-domain>/
     curl -fsS -H 'X-Real-IP: 198.51.100.8' https://<probe-domain>/
     ```

     Confirm `X-Forwarded-For` still reports your public address and never `198.51.100.7` or `198.51.100.8`.
   - If the probe reports an edge or CGNAT address (such as `100.64.0.x` on Railway), the platform proxy sits outside Caddy's `private_ranges` and all clients share that proxy's per-IP request budgets (including the 50 sign-in starts per 5 minutes of each public app) until trusted:
     - **On Railway:** both proxy hops rotate across addresses (so a `/32` fails) and Railway publishes no proxy CIDR list. Set `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP` on `ingress-probe` and repeat the preceding three probes across several requests:

       ```sh
       railway variable set TRUSTED_PROXIES=100.64.0.0/10 CLIENT_IP_HEADERS=X-Real-IP --service ingress-probe
       ```

     - **On other platforms:** set `TRUSTED_PROXIES` on `ingress-probe` to the platform's documented proxy range (plus private ranges if a private hop also sits in front) and repeat the probes.
     - Copy the variables to `ingress` only when repeated plain requests consistently report your public address as one entry and neither forged header appears.
     - If `198.51.100.7` or `198.51.100.8` appears as the client, the edge did not overwrite or append that header; remove the candidate variable(s) from `ingress-probe` and do not set them on `ingress`.
     - If requests still report a proxy address, widen `TRUSTED_PROXIES` on `ingress-probe` and repeat before touching `ingress`.
   - Delete the temporary services (omit `--environment` when linked, or pass `--environment <environment>` when unlinked):

     ```sh
     railway service delete --service ingress-probe --yes --json
     railway service delete --service whoami --yes --json
     ```

## Limits

- **Verified:** two nodes started together on local Docker behind the shipped ingress, under the faults listed in [What clients see](#what-clients-see), by the image smoke check. Adding or removing a node is not exercised. The configuration changes described in [PDS registry operations](pds-registry.md) (activation, verifier targets, health contacts, keyring rotation) were exercised with two nodes on local Docker, each node recreated with its new settings behind a test router. A restart under traffic was exercised with two nodes on local Docker behind the shipped ingress, each node restarted in place.
- **Not yet verified:** several nodes on Railway.
- Release upgrades across several nodes follow [Upgrade several nodes](#upgrade-several-nodes); rolling a release without a schema change rests on the staggered restart of two nodes on local Docker; a schema-changing cutover between two releases has not been rehearsed.
- **Not exercised:** a changed CA bundle; a node that holds both registry keys but still has the old one active; removing a container and creating it again under the same name behind the ingress while requests are flowing; host-role health contacts during a contact change; every node withdrawn for a missing registry key, and its recovery.
- Forward-only schema migrations: rolling back to an older release after a migration requires restoring a pre-deploy database backup into isolated storage; see [Backup, restore, signing keys, and rollback](backup-and-recovery.md). Local container and k3s rehearsals do not substitute for off-site disaster recovery drills.
