# Deployment lifecycle and profile verification

Entryway supports one process backed by SQLite or PostgreSQL, or multiple processes backed by shared PostgreSQL. `DATABASE_BACKEND`, `DEPLOYMENT_MODE`, and `DATABASE_URL` select the active topology; [Database configuration](database.md) rejects shared SQLite. `DEPLOYMENT_MODE` declares the topology; it does not detect other processes.

All replicas in a deployment share the same canonical issuer, signing configuration, and authority database. Each process generates a per-boot instance ID rather than maintaining a durable node registry. Load-balancing requests across Entryway replicas neither relocates repositories nor replicates PDS data. The shipped ingress image (`ingress/Dockerfile`) balances across several replicas and withdraws unready ones; see [Run multiple nodes](deployment.md#run-multiple-nodes). The Caddy example under [Browser access to XRPC](#browser-access-to-xrpc) is a separate configuration for your own proxy.

Database-aware admission, graceful worker draining, three consumer-owned verification profiles, and the registry CLI implementing the [operator onboarding gate](architecture.md#operator-onboarding) are implemented. Complete production resilience, fleet qualification, and existing-PDS conversion qualification remain separate work.

## Shared-authority outages

Replicas serve one issuer and share authority state; they are not independent identity authorities. Another organization can run a separate, fully isolated Entryway without inter-Entryway login federation or a discovery router, relying on standard public AT Protocol discovery and migration.

- **Impact of total authority loss.** Losing all usable Entryway replicas or the shared authority database disrupts login, token refresh, signup, and delegated account operations across the associated PDS fleet. Adding replicas protects against process loss, not shared-dependency or custody failures. Recovery must restore the same authority and preserve durable pending operations; failover does not authorize a second issuer or a new key set.
- **Behavior of already-issued tokens.** Existing tokens can continue supporting PDS-local operations while valid and while the PDS can verify signature, audience, scope, proof, account state, and expiry locally. Endpoints requiring an Entryway callback fail while Entryway is unavailable, and token expiry or failed local checks end access.
- **Verification scope.** The current resilience profiles verify their named node and database fault cases rather than every endpoint or arbitrary outage duration.

## PLC directory outages

Entryway waits at most three seconds for a DID document, the stock PDS's default.

- **Password sessions keep working.** `createSession`, `refreshSession` and `getSession` answer without the optional `didDoc`, as the stock PDS does, and log `session.did-doc-omitted`. An application that uses Entryway's address instead of the PDS's learns the PDS address from `didDoc`, so its repository calls fail until it refreshes the session after the outage.
- **Checks stay strict.** Account methods a PDS forwards with a service token, including `getSession`, need the account's signing key from the directory. They answer `503 UpstreamUnavailable`, and the same token can be retried until it expires. A migration tool's retained-source deactivation also gets `503 UpstreamUnavailable` and can retry, whether the directory fails on the DID document or on its audit log; a `401` remains when the directory answers but its history is missing, invalid or does not match, or when the directory fails only during the second check just before the change. Nothing is changed in that last case, and the tool can repeat the call with a new token. Incoming migrations refuse a source service token they cannot verify, and handle changes, PLC operations and migrations fail or stay pending until the directory answers.

## Admission and shutdown

Entryway separates liveness, ingress readiness, and authenticated operator diagnostics across three endpoints:

- `GET /_health`: confirms that the HTTP process is alive.
- `GET /_readyz`: lightweight, nonsecret ingress probe that passes only when initialization is complete, authority storage is usable, the process is not draining and, with several nodes, the registry keyring holds every key that stored credentials reference. Returns status and the per-boot instance ID, which is also sent as the `x-entryway-instance` response header.
- `GET /_ready`: authenticated endpoint exposing detailed operator status, including an `instance` object that identifies the answering process (`instanceId`, `deploymentMode`, `hostname`, and an optional `platform` locator). Mounted before request admission so operators can still inspect `status` (`ready`, `draining`, or `unavailable`), `reason` (`initializing`, `withdrawing`, `draining`, `keyring-unavailable`, `database-unavailable`, or `bootstrap-inactive`), `dependencies` (database, keyring, PDS fleet health summary, and mail outbox summary), and `recovery` counts (uncertain external attempts, approved recovery attempts, pending authority operations, active drains, departure holds, and pending takedown syncs) even while the node answers HTTP 503. In both phases it also returns `fingerprint` and `authorityPhase`; see [Observe](deployment.md#observe).

When readiness fails, Entryway rejects new application requests with HTTP 503 and `Retry-After: 2`. For `/oauth/*` and `/.well-known/oauth-authorization-server` non-HTML requests, both Entryway and the shipped ingress emit CORS headers and OAuth-shaped `temporarily_unavailable` JSON (`error_description` + `message`); for `/xrpc/*` they emit `ServiceUnavailable` JSON with CORS headers. The browser refusal page states that the request did not start, makes no claim that unsent details were saved, and links back to the previous page. This refusal is distinct from [durable pending recovery](shared-operations.md) for an already-dispatched account operation.

The following table lists the probe and shutdown deadline environment variables:

| Setting | Default | Accepted range |
| --- | --- | --- |
| `DATABASE_PROBE_TIMEOUT_MS` | `2000` ms | Integer `1`–`10000` ms |
| `SHUTDOWN_TIMEOUT_MS` | `15000` ms | Integer `1`–`60000` ms |
| `SHUTDOWN_WITHDRAWAL_MS` | `5000` ms | Integer `0`–`30000` ms, below `SHUTDOWN_TIMEOUT_MS` |

### Database probing

- At most one physical readiness probe is in flight per database instance.
- **SQLite** uses its existing connection gate and a bounded native busy timeout; an expired queued probe never joins another authority transaction.
- **PostgreSQL** uses an owned single-query connection with bounded acquisition and query time and absolute socket cleanup, even when a peer withholds graceful closure. Configured TLS negotiation stays enabled.
- Idle pool errors mark storage unavailable without triggering an unhandled process error. Probe timeouts do not alter ordinary authority query timeouts.

### Background workers and graceful drain

Startup mail retry runs as tracked background work after initialization and HTTP binding. Mail and reconciliation scheduling coalesce by worker name.

On `SIGTERM` or `SIGINT`, Entryway executes an ordered drain (repeated signals join the same shutdown):

1. Reports draining: `/_readyz` answers 503, every response carries `Connection: close`, and no new worker starts.
2. Keeps serving requests for `SHUTDOWN_WITHDRAWAL_MS`, so the ingress stops choosing this node before it closes.
3. Stops HTTP admission, closes the listener and waits for already-admitted requests and workers.
4. Closes database storage.

Key shutdown and lease invariants:

- A connection aborted while its readiness check is pending starts no downstream work; normal completed request bodies remain valid.
- An already-admitted request whose client disconnects stays conservatively tracked, because socket closure does not confirm that authority work finished. A forwarded [repository read](pds-registry.md#read-repositories) that is cut off is released once its request to the PDS is closed. Step 3 cuts off every read that is still open, so that none keeps the process until the deadline; its log line says `ServiceStopping`.
- A completed drain exits `0`. Reaching `SHUTDOWN_TIMEOUT_MS` exits `1` and leaves durable claims and uncertain external attempts intact without clearing ownership or asserting remote cancellation. The deadline counts from the signal and includes `SHUTDOWN_WITHDRAWAL_MS`, so with the defaults admitted work has 10 seconds after the listener closes.
- From the stop signal on, every response whose headers are not yet sent carries `Connection: close`, so a proxy or client that reuses connections cannot keep the process from stopping.
- `GET /_ready` reports `status: "draining"` (with `reason: "withdrawing"` during `SHUTDOWN_WITHDRAWAL_MS` and `reason: "draining"` after the listener closes) with HTTP 503 so operators can distinguish graceful drain from database or keyring unavailability. `/_readyz` remains the unauthenticated ingress probe.
- Run Entryway directly as `node dist/src/main.mjs` under a supervisor that forwards signals, as the repository container and templates do.
- Account operation leases default to 120 seconds with renewal every 30 seconds; mail claims remain 30 seconds. Existing recovery requirements are unchanged.

## Browser access to XRPC

Entryway sends no CORS headers on `/xrpc/*` or `/.well-known/atproto-did`. Because a stock PDS allows any origin on both routes — and web migration tools, password-login apps, and browser OAuth handle resolution depend on them — deployments serving browser clients place a reverse proxy in front of Entryway that adds CORS to those two paths on the issuer host and every hosted handle domain.

- **Excluded routes.** Do not add unconditional response CORS headers on `/oauth/*` or `/.well-known/oauth-authorization-server`; the OAuth provider already emits them on live responses, and duplicate `Access-Control-Allow-Origin` headers cause browser rejection. Only `OPTIONS` preflight requests (answered directly by the proxy) and proxy-generated `502`/`503`/`504` outage responses carry proxy CORS headers for `/oauth/*` and `/.well-known/oauth-authorization-server`. Account pages and other browser routes are same-origin and must not receive CORS headers.
- **Stock-matched policy.** Allow any origin (`*`) without credentials, reflect requested preflight headers (`Authorization`, `DPoP`, `Content-Type`, and custom headers), cache preflights for one day (`86400` seconds), and expose `DPoP-Nonce`, `WWW-Authenticate` (for DPoP nonce retries), and `Retry-After` (for rate limits and draining).
- **Cookie-authenticated XRPC defense.** Wildcard origins without credentials block cross-origin response reads but do not stop browsers from attaching cookies to simple cross-origin requests. `com.atproto.server.createAccount` reads the browser session:
  - With a `did`, a request with a verified session must pass Entryway's `Origin` check against the issuer and supply a body CSRF token; without a session, it authenticates its own credential and requires `did` to match that account.
  - Without a `did`, a verified session with a matching email replaces the email code, relying on `SameSite=Lax` cookies and its JSON-only body (which triggers a preflight that fails without `Access-Control-Allow-Credentials`).
  - Any future cookie-authenticated XRPC route must enforce its own `Origin` and CSRF checks rather than relying on CORS.

Use the following Caddy configuration for the reverse proxy:

```caddyfile
(atproto_cors) {
	@preflight {
		method OPTIONS
		path /xrpc/* /.well-known/atproto-did /oauth/* /.well-known/oauth-authorization-server
	}
	handle @preflight {
		header Access-Control-Allow-Origin "*"
		header Access-Control-Allow-Methods "GET, HEAD, PUT, PATCH, POST, DELETE"
		header Access-Control-Allow-Headers "{http.request.header.Access-Control-Request-Headers}"
		header Access-Control-Max-Age "86400"
		header Vary "Access-Control-Request-Headers"
		respond 204
	}
	header /xrpc/* >Access-Control-Allow-Origin "*"
	header /xrpc/* >Access-Control-Expose-Headers "DPoP-Nonce, WWW-Authenticate, Retry-After"
	header /.well-known/atproto-did >Access-Control-Allow-Origin "*"
}

entryway.example.com, *.handles.example.com {
	import atproto_cors
	reverse_proxy entryway-a:3000 entryway-b:3000 {
		lb_policy least_conn
		lb_try_duration 5s
		health_uri /_readyz
		health_interval 2s
		health_timeout 3s
	}
}
```

Replace the site addresses and upstreams with your deployment's values (the second address represents the hosted handle domain). In this example a request goes to another upstream when its connection failed or, for `GET`, after a failed round trip. The example has no error handler: the 503 with `Retry-After: 2` and the page that says the service is unavailable come from the shipped ingress image (`ingress/Dockerfile`), which sends that 503 only after waiting up to 5 seconds for a node to become ready, so a short outage may pass without a refusal (see the [ingress reference](deployment.md#deploy-on-railway)). A wildcard site requires a covering certificate: Caddy issues wildcard certificates only via the ACME DNS challenge, so configure a DNS provider module or load a certificate with the `tls` directive. The proxy also terminates TLS and must forward the client address for per-IP request budgets (`trust proxy` is set to `1` hop).

## Repeatable profile checks

Run the three-profile verification suite through the repository's pinned Atmosphere in a Box harness:

```sh
./tests/local.sh resilience-profiles
```

The harness creates separate fresh Compose projects for SQLite single-node, PostgreSQL single-node, and PostgreSQL two-node, requiring a complete receipt from all three. Each profile runs one canonical TLS issuer behind a consumer-owned test ingress that selects processes for crossover assertions and excludes unready processes for ordinary traffic (its explicit node-selection header is test machinery, not a production routing or fleet API).

### Exercised journeys and faults

- **Core journeys across all profiles.** Fresh Mailpit signup, returning OTP and session use, independent-client OAuth, and direct PDS reads and writes.
- **Two-node PostgreSQL crossover.** Crosses observed boot IDs for OTP completion, session use, authorization-code consumption, token refresh and replay, and revocation. A separate shared-email OAuth sign-in alternates nodes across code request, verification, account choice, and consent, confirming each response's boot ID, session DID, token audience, and account-scoped write. Submitting another email's DID in the chooser fails on both nodes. Concurrent cold client initialization retains identical public metadata keys across nodes. Safe attempt receipts tie work to boot identity while keeping private keys and credentials in private volumes.
- **Process and database faults.** Graceful stop and `SIGKILL` followed by survivor session and PDS use and node rejoin. PostgreSQL profiles interrupt the authority PostgreSQL service; the SQLite profile uses controlled schema-probe unavailability rather than simulating disk failure. Both paths verify HTTP refusal, liveness, recovery, and a browser journey retaining an entered draft through Back navigation and resubmission, with desktop, narrow-viewport, and keyboard-focus captures for application and ingress refusal.
- **Shipped ingress under traffic (two-node PostgreSQL).** An ingress built from `ingress/Dockerfile`, balancing `round_robin`, runs in front of both nodes beside the test ingress. A request loop of `GET /_readyz` through it spans the stop, kill and database stages. The receipt's `shippedIngress` summary records whether each check held: the graceful-stop and kill failover bounds; during the database outage, no connection failure, 502 or 504, and any ingress refusal is the documented 503 with `Retry-After: 2`; and each node rejoining within 10 seconds. The verifier rejects a two-node receipt without the summary or with a failed check.
- **Replica worker takeover.** Uses distinct OS processes and PostgreSQL connections with production reconciliation and mail code under default leases. Holds and terminates an owner at deterministic checkpoints to verify takeover and stale-completion rejection over controlled transport (upstream PDS fencing and arbitrary scheduler failures are outside this check). Uncertain PDS work keeps its exact attempt and target while unrelated accounts proceed; SMTP takeover still allows uncertain duplicate delivery.

### Timing bounds and receipt integrity

The following table lists the hard timing bounds enforced by the profile suite:

| Bound | Scope |
| --- | --- |
| 8 seconds | Ingress withdrawal and readiness loss from the recorded fault trigger |
| 10 seconds | Readiness recovery from the recorded recovery trigger |
| 20 seconds | Application stop, including the default 15-second drain deadline |
| 30 seconds | Node rejoin and browser/controller coordination marker |
| 75 seconds | Mail takeover after held-owner process loss |
| 190 seconds | Account reconciliation takeover after held-owner process loss |
| 195 seconds | Controlled worker case, including teardown |
| 480 seconds | Entire profile exercise after managed startup, not per phase |

- Ingress withdrawal is observed concurrently with graceful stop because they have separate deadlines. Probe attempts consume the remaining fault budget, including controller and container startup.
- An external controller deadline stops unresponsive exercise work, allowing an extra 5 seconds for hard controller termination while recording scoped temporary-container cleanup separately. Timeouts always fail; no receipt turns a late observation into a pass.
- Receipts bind source, build, and controller inputs, installed pins, configuration hashes, image and container identities, actual exit codes, and observed process IDs. The verifier rejects any missing profile or a two-node profile that ran only one process.
- Failed projects and original failures stay intact for inspection; cleanup targets only the selected owned rootless projects. Existing `fresh` and `database-contracts` gates remain required alongside `resilience-profiles`.

### Profile limits

Local container and k3s rehearsals do not qualify off-site disaster recovery, zero-downtime JWT key overlap (stock PDS holds one verification key), or exhaustive fault and abuse coverage. The [credential-lifetime defect](implementation-assessment.md#known-limits) remains open. For coordinated restore, signing-key rotation, and release rollback runbooks, see [Backup, restore, signing keys, and rollback](backup-and-recovery.md).

## SMTP delivery configuration

Configure authenticated TLS SMTP with `MAIL_SMTP_MODE=tls`, `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`, `MAIL_SMTP_USER`, `MAIL_SMTP_PASSWORD`, and `MAIL_FROM`:

- **Sender format (`MAIL_FROM`).** Use one ASCII dot-atom mailbox (for example, `sender@example.test`), optionally preceded by a plain display name (for example, `Certified Support <sender@example.test>`). Display names may contain letters, digits, spaces, periods, underscores, and hyphens. A bare address is sent as `Certified <address>`; a display name you set is kept. The Resend webhook compares the mailbox whatever the display name is.
- **Implicit TLS and CA trust.** The relay must accept implicit TLS. Entryway verifies the certificate and hostname against Node's trusted CAs; for a private CA, mount its certificate in a protected file and set `NODE_EXTRA_CA_CERTS`. Never disable TLS verification.
- **Credentials and errors.** Inject credentials through your deployment platform's secret manager rather than committed files, and restart replicas after rotating relay credentials. Incomplete settings fail startup without printing values.
- **Private capture relays.** The sandbox default uses `mail-capture:2525` and the sandbox sender. For another isolated, trusted plaintext capture relay, explicitly set `MAIL_SMTP_MODE=private`, `MAIL_SMTP_HOST`, and `MAIL_SMTP_PORT` (and `MAIL_FROM` if needed); credentials are forbidden in `private` mode. Keep private capture relays isolated from untrusted networks.
- **Delivery semantics.** SMTP acceptance confirms relay handoff rather than inbox receipt; a lost acknowledgement can trigger a retry and duplicate delivery.

### Development: synthetic TLS relay

This local test check exercises authenticated delivery, certificate rejection, and credential rejection inside an owned Atmosphere in a Box sandbox after building the `test` image. The managed `contracts` phase runs it automatically before route contracts; to run it standalone, execute:

```sh
docker --context rootless compose --project-name "$SANDBOX_PROJECT" \
  -f "$SANDBOX_CHECKOUT/compose.yaml" \
  -f "$SOURCE_CHECKOUT/tests/atmosphere/stacks/incoming-source-mail.yaml" \
  run --rm --no-deps test node tests/support/smtp-tls-relay.mjs
```

This synthetic relay check does not test delivery to a real mail provider or inbox.
