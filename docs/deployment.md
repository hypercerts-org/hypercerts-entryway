# Deploying Entryway

This guide takes an operator from an empty machine to a serving Entryway registry using the container image, either on a local Docker host or on Railway. It covers PostgreSQL setup, environment variables, initial registry enrollment, observability, and recovery from a schema mismatch.

Terminology follows the [glossary](glossary.md). For registry CLI commands and request files, see [PDS registry operations](pds-registry.md); for database backend details, see [Database configuration](database.md); for lifecycle and draining bounds, see [Deployment lifecycle](deployment-profiles.md); for durable recovery semantics, see [Shared operations](shared-operations.md).

## Before you start

Prerequisites depend on whether you are running a local Docker verification container or deploying a public service on Railway.

### Common requirements

- An AT Protocol handle/DID to set as `ADMIN_SEED_DID` for signing into the web admin interface at `/admin`.
- Docker to build the image and run containers locally (add `--context rootless` to every `docker` command when using rootless Docker).

### Local Docker

- Local runs require no Railway account, public domain, or Resend account. They use a local PostgreSQL container and an optional local Mailpit container.

### Railway Pro and Resend

- An issuer domain (for example, `entryway.example.org`) and a wildcard handle domain (for example, `*.users.example.org`).
- A first-party client application hosted on a different origin (for example, `https://app.example.org`), served outside Entryway. Entryway returns HTTP 404 on that host.
- [Resend](https://resend.com) with a verified sending domain and an API key.
- Railway **Pro**, because SMTP egress is available only on Pro. Lower tiers have no mail transport in this release.

## Generate secrets

No pre-built image is published. Build the image from a checkout, then generate one consistent set of secrets:

```sh
umask 077
docker build -t entryway:local .
docker run --rm entryway:local node scripts/generate-secrets.mjs > entryway.env 2> recovery.txt
```

- Store `entryway.env` in your secret manager; it holds the service's secret variables.
- Store `recovery.txt` offline and never set it on the service; it holds the PLC recovery private key.
- Never regenerate these values after creating the first account, and never change `OAUTH_ISSUER_URL` or `SERVICE_DID`.

## Variables

Entryway reads service settings from environment variables or from the JSON file named by `SERVICE_CONFIG_PATH`. `SERVICE_CONFIG_PATH` is optional and has no default. The JSON file uses configuration keys such as `issuer`, `adminPassword`, `publicHandles`, `trustedClientIds`, and `browserClientMetadataUrl` rather than environment variable names.

For service settings, a set environment variable overrides the same setting in the file, and an unset variable keeps the file value. The `database`, `mail`, `lifecycle`, `operationLease`, and `pdsHealth` settings are environment-variable-only; matching keys in the JSON file are ignored.

### Service settings

The following table lists the core identity, signing, and administrator environment variables:

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `OAUTH_ISSUER_URL` | yes | no | `https://entryway.example.org` | `https` only. Never change it. |
| `SERVICE_DID` | yes | no | `did:web:entryway.example.org` | Never change it. |
| `OAUTH_CLIENT_URL` | yes | no | `https://app.example.org` | Must be a different host from the issuer. |
| `SERVICE_HANDLE_DOMAINS` | yes | no | `.users.example.org` | Comma-separated. |
| `PLC_DIRECTORY_URL` | yes | no | `https://plc.directory` | Production PLC creates permanent DIDs; use a test directory for disposable environments. |
| `JWT_SIGNING_KEY_JWK` | yes | yes | from the generator | One-line secp256k1 JWK. |
| `JWT_PUBLIC_KEY_HEX` | yes | no | from the generator | |
| `PLC_ROTATION_KEY_HEX` | yes | yes | from the generator | |
| `PLC_ROTATION_KEY_DID` | yes | no | from the generator | |
| `PLC_RECOVERY_KEY_DID` | yes | no | from the generator | Keep the private key offline. |
| `OAUTH_DPOP_SECRET` | yes | yes | from the generator | |
| `BETTER_AUTH_SECRET` | yes | yes | from the generator | |
| `ADMIN_PASSWORD` | yes | yes | from the generator | Headless/bootstrap XRPC fallback and `com.atproto.admin.*` / `/_ready` / `/_operations/*`. |
| `ADMIN_SEED_DID` | no | no | `did:plc:…` | Initial administrator DID seeded once for `/admin` AT Protocol handle sign-in (removable once another admin is added). |
| `INVITE_CODE_REQUIRED` | no | no | `false` | Exactly `true` or `false`. |

Startup fails fast on invalid configuration:

- Missing or empty required service settings, a non-object `JWT_SIGNING_KEY_JWK`, or an `INVITE_CODE_REQUIRED` value other than `true` or `false` stop startup with `InvalidServiceConfiguration`. These messages name the variable and never print its value.
- Incomplete or invalid SMTP settings stop startup with `InvalidSmtpConfiguration` (fixed text).
- An empty or invalid merged `adminPassword`, or a malformed `ADMIN_SEED_DID` (`adminSeedDid`), stops startup with `InvalidAdministratorConfiguration` (fixed text).
- Leaving every `MAIL_SMTP_*` variable unset does **not** fail startup: Entryway falls back to the sandbox default `mail-capture:2525`, boots into `ready`, and fails only when mail delivery is attempted.

### Database, mail and tuning

The following table lists the database, SMTP, OAuth trust, health-sampler, and lifecycle tuning variables:

| Variable | Required | Secret | Example | Note |
| --- | --- | --- | --- | --- |
| `DATABASE_BACKEND` | with PostgreSQL | no | `postgresql` | Default `sqlite`. |
| `DEPLOYMENT_MODE` | no | no | `single-node` | Default `single-node`. This release runs one node. |
| `DATABASE_URL` | with PostgreSQL | yes | `postgresql://entryway:…@db:5432/entryway` | Refused with SQLite. |
| `STATE_DIRECTORY` | no | no | `/data` | Default `/data`. Only SQLite writes here. |
| `PORT` | no | no | `3000` | Default `3000`. |
| `MAIL_SMTP_MODE` | yes | no | `tls` | `tls` for Resend. Omitting all `MAIL_SMTP_*` variables falls back to `mail-capture:2525`. |
| `MAIL_SMTP_HOST` | yes | no | `smtp.resend.com` | |
| `MAIL_SMTP_PORT` | yes | no | `465` | Implicit TLS only (`secure: true` for `tls`); port 587 STARTTLS fails handshake. |
| `MAIL_SMTP_USER` | yes | no | `resend` | |
| `MAIL_SMTP_PASSWORD` | yes | yes | the Resend API key | |
| `MAIL_FROM` | yes | no | `Entryway <login@example.org>` | Bare address or `Display Name <addr>` on the Resend-verified domain. |
| `OAUTH_TRUSTED_CLIENTS` | no | no | `https://app.example.org/client-metadata.json` | Comma-separated client metadata URLs. |
| `BROWSER_CLIENT_METADATA_URL` | no | no | `https://app.example.org/client-metadata.json` | |
| `PDS_HEALTH_INTERVAL_MS` | no | no | `10000` | `1000`–`600000`; `2 × interval + timeout < 45000`. |
| `PDS_HEALTH_TIMEOUT_MS` | no | no | `3000` | `100`–`10000`. |
| `DATABASE_PROBE_TIMEOUT_MS` | no | no | `2000` | At most `10000`. |
| `SHUTDOWN_TIMEOUT_MS` | no | no | `15000` | At most `60000`. |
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

Set `PDS_REGISTRY_TARGETS` and `PDS_REGISTRY_CA` together (either both or neither). Because the container image includes the system root bundle, `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt` is sufficient for public CAs.

### Never set in a deployment

Never set `ENTRYWAY_TEST_CLIENT`, `SOURCE_FIXTURE_URL`, or `SOURCE_FIXTURE_TOKEN_FILE` in a deployment.

## PostgreSQL

Entryway creates its tables automatically on first start.

- **On Railway.** Add a `Postgres` service and set `DATABASE_URL=${{Postgres.DATABASE_URL}}` on `entryway`.
- **Self-managed PostgreSQL.** Create a dedicated role and database owned by that role:

```sql
CREATE ROLE entryway LOGIN PASSWORD '<password>';
CREATE DATABASE entryway OWNER entryway;
```

For a self-managed remote server, append `?sslmode=verify-full` to `DATABASE_URL`. When using a private CA, also append `&sslrootcert=<path-to-CA-bundle>` inside the container. Entryway is tested with PostgreSQL 16; Railway's `${{Postgres.DATABASE_URL}}` needs neither parameter.

**Fresh-only schema.** A release that changes the schema requires a new, empty database. Startup refuses an incompatible schema with `SchemaConflict` without altering it; see [When a deploy fails with `SchemaConflict`](#when-a-deploy-fails-with-schemaconflict). Production backup and restore procedures are not covered yet.

## Run locally

Start PostgreSQL, wait until it accepts connections, then start Mailpit and Entryway on one Docker network:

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

- **Secret cleanup.** Both `entryway.env` and `local.env` contain generated secrets (and `recovery.txt` contains the offline PLC recovery key). Store them securely or delete both `entryway.env` and `local.env` after a throwaway local run.
- **Optional Mailpit.** If you skip Mailpit and omit all `MAIL_SMTP_*` variables, Entryway falls back to the sandbox default `mail-capture:2525`. Product mail is not initialized until the registry leaves `bootstrap` phase; once serving (or if a health incident triggers a notice), delivery attempts to `mail-capture:2525` fail visibly in the service logs and mail outbox.
- **Optional CORS ingress.** Build and run `ingress/Dockerfile` to add CORS headers for browser clients:

```sh
docker build -f ingress/Dockerfile -t entryway-ingress:local .
docker run -d --name entryway-ingress --network entryway \
  -e PORT=8080 -e ENTRYWAY_UPSTREAM=entryway:3000 -p 127.0.0.1:8080:8080 entryway-ingress:local
```

- **Verification scope on plain HTTP.** Against this local plain-HTTP container, use `curl` to verify startup, `/_health`, and `/_readyz` (and `/_ready` once the authority is activated). Signing into `/admin` with an external AT Protocol handle and completing first-run enrollment require a TLS origin such as Railway or a local TLS proxy.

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
   | `ENTRYWAY_UPSTREAM` | yes | `${{entryway.RAILWAY_PRIVATE_DOMAIN}}:3000` | `host:port` of `entryway`. |
   | `TRUSTED_PROXIES` | no | `100.64.0.0/10` | Replaces Caddy's `private_ranges` default (which excludes `100.64.0.0/10`). List every trusted hop, space-separated. |
   | `CLIENT_IP_HEADERS` | no | `X-Real-IP` | Default `X-Forwarded-For`. Header Caddy reads from a trusted proxy for `{client_ip}`, space-separated. |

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

Set `ADMIN_SEED_DID` to your AT Protocol DID before starting Entryway. On first boot, Entryway seeds that DID once into the `admins` table (after adding another administrator in `/admin/admins`, you can remove the seed DID and it will stay removed across restarts).

Open `https://entryway.example.org/admin` in a browser and sign in with your AT Protocol handle (works with handles hosted on any external PDS even while Entryway is in `bootstrap` phase). For headless automation, every admin operation is also available under `/xrpc/org.hypercerts.entryway.admin.*` using `Authorization: Basic admin:<ADMIN_PASSWORD>`.

1. Confirm the **Authority & Keyring** page (`/admin/authority`, or `GET /xrpc/org.hypercerts.entryway.admin.getAuthorityPhase`) reports `bootstrap` (generation `1`).

2. Copy Entryway's public trust settings from `/admin/authority` (or `GET /xrpc/org.hypercerts.entryway.admin.getPublicTrust`), have the PDS operator apply them to the PDS, and restart the PDS. The following table maps each trust field to its Bluesky reference PDS variable:

   | Public trust field | Bluesky reference PDS variable |
   | --- | --- |
   | `issuer` | `PDS_ENTRYWAY_URL` |
   | `serviceDid` | `PDS_ENTRYWAY_DID` |
   | `jwtPublicKeyHex` | `PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX` |
   | `plcRotationKeyDid` | `PDS_ENTRYWAY_PLC_ROTATION_KEY` |

3. Set `PDS_REGISTRY_TARGETS` on `entryway` to the approved IP addresses of the PDS public and internal origins (from `dig +short A <pds-host>` or `getent ahostsv4 <pds-host>`), set `PDS_REGISTRY_CA_FILE=/etc/ssl/certs/ca-certificates.crt`, and redeploy:

   - **Railway-hosted PDS.** Entryway requires HTTPS on both `publicUrl` and `internalUrl`, whereas Railway's `*.railway.internal` serves plain HTTP only. Set `internalUrl` equal to `publicUrl` so Entryway connects over the public HTTPS origin.
   - **Dynamic edge IPs.** Railway does not guarantee static ingress IPs. If a pinned Railway edge IP changes, PDS calls and health checks fail until you update `PDS_REGISTRY_TARGETS`, redeploy, and run the verifier policy-transition sequence from the host's detail page (`/admin/pds/<hostId>`).

4. Open **Add PDS** (`/admin/pds/new`) to stage the host with structured fields (host ID, service DID, public/internal URLs, placement order, outbound PDS admin password, and the generated inbound callback token). For complete workflow details, see [PDS registry operations](pds-registry.md):

   - Leave **Staged incoming migration** unchecked for initial empty-stock association, even when running the staged `#5831` PDS image. Enable it afterward by staging and promoting a successor revision on `/admin/pds/<hostId>`.
   - Copy the generated 32-byte base64url `inboundToken` to the PDS operator for `PDS_ENTRYWAY_ADMIN_TOKEN` before submitting—it is stored encrypted and never displayed again.

   Wait for confirmation that the host is empty, the exact trust settings and inbound token were applied, and the PDS restarted. Then on `/admin/pds/<hostId>`, run **Run outbound check**, complete **Attest**, click **Associate**, and activate the authority on `/admin/authority`.

   ```sh
   registry check --host pds-new --revision 1
   registry show --host pds-new
   registry attest --host pds-new --request-file attest.json
   registry associate --host pds-new --request-file associate.json
   ```

   `attest.json` contains `revision`, `receiptId` (`.outbound.last.receiptId` from `check` or `show`), a unique `idempotencyKey`, and `emptyStock`, `manifestApplied`, `callbackCredentialApplied`, and `restartedBeforeCheck`, each set to `true`. `associate.json` contains `revision`, `attestationId`, and a unique `idempotencyKey`.

5. Activate the authority and redeploy so `entryway` leaves `bootstrap` phase. Write `{"expectedGeneration":1,"commandKey":"<unique-key>"}` to `activate.json`:

   ```sh
   registry activate --request-file activate.json
   railway redeploy --service entryway --yes
   curl -fsS https://entryway.example.org/_health
   ```

   `/_health` now returns `"role":"entryway"`.

6. Enable placement on the host. Write `{"command":"enable","revision":1,"expectedLifecycleVersion":0,"commandKey":"<unique-key>"}` to `lifecycle.json` using the current revision and lifecycle version from `show`:

   ```sh
   registry lifecycle --host pds-new --request-file lifecycle.json
   ```

7. Sign up in a browser at `https://entryway.example.org`. When `PLC_DIRECTORY_URL` is `https://plc.directory`, signup creates a permanent production DID whose rotation keys are Entryway's offline recovery key and active rotation key.

After changing a PDS IP address or CA bundle, update the variable, redeploy, and run `policy-status`, `policy`, `check`, and `reauthorize` as described in [Reauthorize after a verifier policy change](pds-registry.md#reauthorize-after-a-verifier-policy-change).

## Add another PDS host

Once the registry is serving (`registry phase` returns `registry-serving`), add each additional empty PDS without running `activate` again:

1. **Configure the PDS and ingress.**
   - Apply the four public trust variables from `registry trust` (from step 2 of the first-run procedure), set `PDS_HOSTNAME` and `PDS_SERVICE_DID` (`did:web:<pds-host>`), choose a distinct `PDS_ADMIN_PASSWORD` (different from Entryway's `ADMIN_PASSWORD` and the host's `inboundToken`), and generate a unique 32-byte unpadded base64url `PDS_ENTRYWAY_ADMIN_TOKEN` not shared with any other host (reusing a token fails with `PdsInboundCredentialConflict`). If you cloned an existing PDS service, generate fresh `PDS_JWT_SECRET` and `PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX` values so hosts never share signing material.
   - If multiple Railway PDS services share one Caddy ingress (for example, `pds-ingress`), route by `Host` header to each service's private domain (`<service>.railway.internal:3000`) without altering existing routes. Confirm `https://<pds-host>/.well-known/oauth-protected-resource` and `https://<pds-host>/xrpc/com.atproto.server.describeServer` return HTTP 200 with the new host's DID and Entryway issuer before continuing.

2. **Merge the new host into `PDS_REGISTRY_TARGETS` and redeploy `entryway`.**
   Resolve the new host's IP (`dig +short A <pds-host>` or `getent ahostsv4 <pds-host>` — Railway can assign a different edge IP per custom domain even on a shared ingress), append `"https://<pds-host>":["<ip>"]` alongside every existing entry in `PDS_REGISTRY_TARGETS` (do not overwrite existing hosts), and let `entryway` redeploy (`railway variable set` without `--skip-deploys` triggers one automatically). Verifier policy fingerprints are computed per host from that host's `publicUrl`, `internalUrl`, and CA bundle, so adding a new origin keeps existing associated hosts serving and healthy without reauthorization.

3. **Stage, check, attest, and associate.**
   Run `stage` (`expectedRevision: 0`, `"stagedIncomingMigration": false`, unique `hostId`, `serviceDid`, `publicUrl`/`internalUrl`, and `order`), `show`, `check` (returning `.outbound.last.receiptId`), `attest`, and `associate` as in step 4 of the first-run procedure. Ordinary signups, handle changes, and completed managed moves do not block associating a new empty host; unfinished moves, recorded arrival claims, external imports, unfinished or DID-bound standalone signing-key reservations, and unrecognized records still block association. For full rules, see [Drain and retire a host](pds-registry.md#drain-and-retire-a-host).

4. **Wait for health and enable.**
   Wait until `registry show --host <host-id>` reports `"state":"healthy"` and `"fresh":true` (two consecutive passing samples, typically two `PDS_HEALTH_INTERVAL_MS` intervals; the first pass leaves `state` as `unknown`), then run `lifecycle` with `{"command":"enable","revision":1,"expectedLifecycleVersion":0,"commandKey":"<unique-key>"}`.

5. **Verify.**
   Confirm `registry list` and `registry show` report both the new and existing hosts as `enabled` and `healthy`, and `/_ready` returns `ready`.

## When a deploy fails with `SchemaConflict`

A release that modifies the database schema cannot start against an existing database.

- **Symptom.** The deployment shows `FAILED`, the previous deployment keeps serving, and deploy logs contain `SchemaConflict` and `"Database schema does not match this application"`. Subsequent deploys fail the same way.
- **Choice.** Keep running the old deployment, or reset the database and lose all accounts.
- **Reset.** Drop and recreate the schema, then redeploy:

  ```sh
  railway connect Postgres
  ```

  ```sql
  DROP SCHEMA public CASCADE; CREATE SCHEMA public;
  ```

  ```sh
  railway redeploy --service entryway --yes
  ```

- **Re-enroll.** Repeat [First run to a serving registry](#first-run-to-a-serving-registry) with emptied or new PDS hosts. Because association requires empty hosts, wipe the PDS hosts or enroll new ones.
- **Keep the same secrets.** DIDs created before the reset remain orphaned on PLC.

## Observe

Use these endpoints, CLI commands, and structured logs to monitor a running deployment:

- **Liveness.** `GET /_health` returns `{"status":"ok","role":…}` (`registry-bootstrap` before activation, `entryway` afterward).
- **Readiness.** `GET /_readyz` returns HTTP 200 `ready`, or HTTP 503 `unavailable` or `draining`. Railway gates deploys on it.
- **Operator status.** `GET /_ready` requires the administrator password:

  ```sh
  curl -fsS -u admin:"$(cat admin)" https://entryway.example.org/_ready
  ```

- **Registry CLI.** Run `registry status`, `registry show --host <host-id>`, `registry drain-status --host <host-id>`, and `registry retirement-status --host <host-id>`.
- **Structured JSON logs.** `entryway.started` and `entryway.stopped` write to stdout; `worker.failed`, `request.failed`, `pds-health.sample.failed`, `login-hint.lookup-failed`, and `entryway.stop.failed` write to stderr. `railway logs --json` flattens the app's JSON line to top-level fields (`.event`, `.code`, `.outcome`, `.operationId`) rather than nesting under `.message`. Filter by event and correlate requests by `x-request-id` (which equals `operationId`):

  ```sh
  railway logs --service entryway --lines 200 --json
  railway logs --service entryway --lines 200 --filter "request.failed" --json
  ```

  A failed request logs `{status, code, operationId}`. Because `railway logs` defaults to the active deployment, pass the replaced deployment ID to confirm `entryway.stopped` with `"outcome":"complete"` after a redeploy:

  ```sh
  railway logs <old-deployment-id> --service entryway --lines 50 --json
  ```

- **Health incidents.** Incident notices mail contacts in `PDS_HEALTH_CONTACTS`; unresolved notices appear in `registry show`.

## Verify a new deployment

Run these checks once after the first deployment:

1. Confirm both builds succeed and each deployment reaches `SUCCESS` only after `/_readyz` returns HTTP 200. Keep `entryway` without a public domain so Railway probes `/_readyz` over the private network; adding a public domain to `entryway` bypasses `ingress` CORS and `X-Forwarded-For` stripping.

2. Run `railway logs --service entryway --lines 50 --json` and confirm `entryway.started` appears.

3. Run `curl -i -u admin:wrong https://entryway.example.org/admin/pds-registry/phase` and confirm HTTP 401. Confirm the logs contain a `request.failed` entry with `"code":"AuthRequired"` whose `operationId` matches the response's `x-request-id`.

4. After a redeploy, run `railway logs <old-deployment-id> --service entryway --lines 50 --json` on the replaced deployment and confirm `entryway.stopped` with `"outcome":"complete"`.

5. Confirm `registry phase` returns `bootstrap` before activation and `registry-serving` afterward.

6. Request `https://alice.users.example.org/.well-known/atproto-did` and confirm it returns the DID with `Access-Control-Allow-Origin: *`. (Step 7 of the first-run procedure creates a permanent DID on `plc.directory` unless `PLC_DIRECTORY_URL` points to a test directory.)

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
   - If the probe reports an edge or CGNAT address (such as `100.64.0.x` on Railway), the platform proxy sits outside Caddy's `private_ranges` and all clients share that proxy's per-IP request budgets until trusted:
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

- Single-node deployment only; multi-node production deployment is outside this guide.
- Fresh-only schema: no in-place schema upgrade path and no production backup or restore workflow yet.
