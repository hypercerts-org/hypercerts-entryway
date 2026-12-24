---
name: verifying-railway-deployment
description: Check an operator's pasted observations of a multi-node Entryway deployment on Railway against the repository and report pass, gap or not observed per evidence item. Use when asked to confirm, review or sign off Railway deployment observations, `/_ready` output, ingress behaviour or node logs; never for making changes on Railway.
---

# Verifying a Railway multi-node deployment

You compare what the operator pasted with what the repository says it should be. You cannot see Railway.

## 1. Ground rules

- The operator runs every command and pastes the result. You read the repository and the pasted text only.
- Run no `railway` command at all. In particular never run a command that changes Railway state: `railway up`, `railway redeploy`, `railway variable set`, `railway service delete`, `railway environment edit`, `railway add`, `railway domain`, `railway connect`. Never run `railway variable list` or anything else whose output holds secrets.
- Never ask for, print or summarise `ADMIN_PASSWORD`, `DATABASE_URL`, any `*_SECRET`, `JWT_SIGNING_KEY_JWK`, `PLC_ROTATION_KEY_HEX`, `ADMIN_UCAN_SIGNING_KEY`, registry keyring content, SMTP credentials, cookies, tokens or an `Authorization` header. If the operator pastes one, say so without repeating it and recommend rotating it.
- Read repository files at the commit the operator named, without switching branches: `git show <commit>:<path>`. If the pasted commit is missing or not in the repository, every `Reference` is provisional; say so.
- `instanceId`, host names, deployment IDs, request IDs, status codes, header names, fingerprint digests and secret check values are not secrets.
- A verdict is about what was pasted. `not observed` is a valid verdict; never infer a pass.
- Every observation should start with its date, source commit, Railway CLI version, environment and node count. The date is part of the header: if it is missing, ask for it and say so above the table. Questions about a single non-secret variable (for example the value of `CLIENT_IP_HEADERS` on the ingress) are allowed; ask for that variable by name, never for a listing.

## 2. Where the expected values are

Read these at the commit the operator names. Do not rely on values remembered from elsewhere.

| Topic | Read |
| --- | --- |
| `/_ready` `instance` object, both phases | `src/http/instance-status.ts`; `src/http/config-fingerprint.ts`; the handlers `src/app.mjs` (serving) and `src/compose-registry-bootstrap.mjs` (bootstrap); [Observe](../../../docs/deployment.md#observe) |
| Log event names and fields | `src/main.mjs` (`entryway.started`, `entryway.stopped`, `worker.failed`, `entryway.stop.failed`); [Observe](../../../docs/deployment.md#observe) |
| Ingress variables and defaults | `ingress/Caddyfile`, `ingress/entrypoint.sh`; the ingress variable table under [Deploy on Railway](../../../docs/deployment.md#deploy-on-railway) |
| Failover and withdrawal bounds | `tests/support/container-smoke-multi-node.sh` (sourced by `tests/support/container-smoke.sh`); [What clients see](../../../docs/deployment.md#what-clients-see) |
| How long a refusal takes | `lb_try_duration` in `ingress/Caddyfile`; the "No node ready" bullet in [What clients see](../../../docs/deployment.md#what-clients-see) |
| Refusal status, headers, JSON body, page markers | `ingress/Caddyfile`, `scripts/render-ingress-page.mjs`, `ingress/unavailable.html`, the refusal steps of `tests/support/container-smoke.sh` |
| Pool variable and connection formula | `loadDatabaseConfiguration` in `src/config.mjs`; [Connection budget](../../../docs/database.md#connection-budget) |
| Fingerprint and multi-node procedures | `src/http/config-fingerprint.ts`; [Change settings across several nodes](../../../docs/deployment.md#change-settings-across-several-nodes); the activation, verifier-policy, health-contact and keyring sections of `docs/pds-registry.md` |
| Client-address forwarding probes | [Verify a new deployment](../../../docs/deployment.md#verify-a-new-deployment), step 8 |
| Dispatcher isolation | [Finding the process behind an instance ID](../../../docs/shared-operations.md#finding-the-process-behind-an-instance-id) |

## 3. The seven evidence items

Development environment: all seven. Production confirmation: only the non-disruptive ones, items 1, 2 (default policy), 3a as seen in the promotion's own redeploys, 5 and 6. Items 3b, 4 and 7 stop every node or add probe services, so expect them in development only unless the operator says otherwise.

1. **Identity per node.** Paste one `entryway.started` line per node service and one authenticated `/_ready` body per node. Pass: instance IDs are distinct, each body's `instance.instanceId` equals that node's started line, `deploymentMode` (in both the body and the started line) is the multi-node value in the guide's Observe example (`DEPLOYMENT_MODE` in `src/config.mjs` selects it), and `platform` carries a deployment ID.
2. **Distribution through the shipped ingress.** Paste the `x-entryway-instance` values from a series of requests through the ingress, once with the round-robin policy and once with the default, and show each node service's private name resolving from the ingress: the names are the `ENTRYWAY_UPSTREAM` entries (see the ingress table and step 4 of [Deploy on Railway](../../../docs/deployment.md#deploy-on-railway)); ask the operator to paste the output of a read-only name lookup of each entry, run from a shell inside the ingress service, and that a connection to the node port succeeds. Pass: every node service appears and the names resolve; in production only the default policy is run, so require just that run there. Record the per-node counts; only the round-robin run is expected to be near-even, and the guide states no tolerance.
3. **Drain on redeploy.** (a) One node redeployed under a request loop; (b) all nodes redeployed at once. Paste classified response counts, the old deployment's `entryway.stopped` line, and the time the old instance stopped answering, measured from the stop signal, not from the redeploy click. Entryway logs nothing when the signal arrives (`src/main.mjs`, signal handler) and `entryway.stopped` comes only after the drain, so ask the operator for the signal time and its source (for example the platform's deployment event). Without both, the timing in 3a and 3b is `not observed`. Pass: no 504 or connection failure; no 502 except one per stopped node: a 502 with no `x-entryway-instance` header on a request other than `GET`. On local Docker behind the shipped ingress the image smoke check allows none ([What clients see](../../../docs/deployment.md#what-clients-see)); on Railway this one stays allowed. That 502 is expected only if its time is not before the stop signal time the operator gave for that node, not after the timestamp of that node's `entryway.stopped` line, and it is the only such 502 for that node; if the signal time or that `entryway.stopped` line is missing, it is `not observed` and the verdict names what is missing (the bracket is the same one the image smoke check used before it stopped allowing any 502). A 502 of that shape outside the bracket is a gap, unless the operator states that the loop's clock and the platform's clock differ by at least as much as it lies outside the bracket; then it is `not observed`, and the next observation is a repeat on one clock or in UTC. Any other 502 is a gap: a `GET`, one with an instance header, or a second one for the node. Any ingress 503 carries the `Retry-After` set in `ingress/Caddyfile`; `entryway.stopped` has `"outcome":"complete"`; the stop time is within the bound the guide states. For (b), every old deployment needs its `entryway.stopped` line, and also record whether the ingress ever had no ready node.
4. **Client address.** The observation that counts is the output of the probes in step 8 of [Verify a new deployment](../../../docs/deployment.md#verify-a-new-deployment) (the probe service's echo of the client address), not an Entryway log line. The probes run against the temporary `ingress-probe`, not the production ingress. Also ask for the value of `CLIENT_IP_HEADERS` and of `TRUSTED_PROXIES` on `ingress-probe` when the probe ran — and on `ingress` once the values were copied there — one variable at a time (neither is secret; see the ingress variable table for defaults). A forged `X-Real-IP` matters only when `CLIENT_IP_HEADERS` on `ingress-probe` names it; if it does not, a reflected `X-Real-IP` is not evidence either way. Pass: as the guide states, the `X-Forwarded-For` reported in the step-8 probe output is the real client's address and never a forged value.
5. **Log correlation.** Paste a failed request (a response that logs `request.failed`, such as the 401 from step 3 of [Verify a new deployment](../../../docs/deployment.md#verify-a-new-deployment)) with its `x-request-id` and `x-entryway-instance`, the matching `operationId` log line from the service that instance names, and a replaced deployment's retrieved `entryway.stopped`. Pass: the request ID and instance ID belong to the same service's logs.
6. **Connections.** Paste `SHOW max_connections`, `SHOW superuser_reserved_connections`, the operator-session count, the peak node count including old and new processes that overlap during a deploy, and `DATABASE_POOL_MAX` if set (unset means the default in `loadDatabaseConfiguration`, `src/config.mjs`). Pass: the budget formula in `docs/database.md` holds with the pasted numbers.
7. **Refusal page.** With every node stopped (the all-node redeploy in 3b counts only if its page was captured), paste the status, headers and body for a browser `Accept` and for a JSON `Accept`. Pass: the status, `Retry-After` and body match the Caddyfile and the smoke check, and the page links to the status page without a script.

## 4. How to compare

- Parse the pasted `/_ready` JSON. The serving phase's keys come from `src/http/instance-status.ts` and the `/_ready` handler; both phases also answer `fingerprint` and `authorityPhase`; the bootstrap phase answers nothing else. Flag a missing or extra key, and a `platform` key that is present but empty.
- Match `instance.instanceId` to the pasted `x-entryway-instance` header and to one `entryway.started` line. A restarted node has a new ID, so compare only lines from the same deployment.
- Classify every pasted status line against the bounds in the guide and the multi-node smoke steps. Quote the bound from the file, not from memory. Judge a stop time only against the stop signal, and a held refusal of about `lb_try_duration` in 3b as expected, not a gap.
- Compute the connection formula from the pasted numbers; the superuser-reserved and operator-session terms are the operator's to state. If a term is missing or the node count is not stated as peak, item 6 is `not observed`, with the missing term as the next observation.
- Grep the pasted page for the markers the smoke check asserts (status link, content type, no `<script`).
- A refusal that arrives about as long after the request as `lb_try_duration` is expected, not a gap.
- During a short outage or a quick redeploy of all nodes, held requests that end in 200 with no refusal are expected. The verdict for item 3b rests on the absence of 504 and connection failures, on no 502 beyond one per stopped node under item 3's rule, and on any ingress 503 having the `Retry-After` value set in `ingress/Caddyfile`.
- A pasted client timeout no longer than `lb_try_duration` in that window means the refusal is `not observed`; the next observation is to repeat with a client timeout well above `lb_try_duration` (read it from `ingress/Caddyfile`; the repository states no other figure).

## 5. Verdict format

Answer with one table, one row per item:

| Item | Verdict | Compared | Reference | Next observation |
| --- | --- | --- | --- | --- |

For a configuration change, keyring rotation or activation, use one row per node, with the item `<change> / <node service>` (for example `keyring rotation / node-b`).

`Verdict` is `pass`, `gap` or `not observed`. `Reference` is `path:line` at the commit the operator named. For a gap, `Next observation` is the smallest paste that would settle it. Finish with one line naming the items still needed before the deployment can be called verified. The operator posts the evidence and this table as a comment on the Linear issue; you post nothing.

## 6. Limits

- For a release upgrade, compare each node's pasted `fingerprint.application` and `fingerprint.schema` with [Upgrade several nodes](../../../docs/deployment.md#upgrade-several-nodes): a rolled release keeps all three `schema` values, a cutover changes `identity` on every node. For a configuration change, keyring rotation or activation, compare the pasted `fingerprint` of every node with the section of the guide that describes that change, and report `pass`, `gap` or `not observed` per node; there is no separate evidence item for them.
- You do not replace `tests/support/container-smoke.sh`; it checks the shipped image, you check what happened on Railway.
