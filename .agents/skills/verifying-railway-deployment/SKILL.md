---
name: verifying-railway-deployment
description: Check an operator's pasted observations of a multi-node Entryway deployment on Railway against the repository and report pass, gap or not observed per evidence item. Use when asked to confirm, review or sign off Railway deployment observations, `/_ready` output, ingress behaviour or node logs; never for making changes on Railway.
---

# Verifying a Railway multi-node deployment

You compare what the operator pasted with what the repository says it should be. You cannot see Railway.

## 1. Ground rules

- The operator runs every command and pastes the result. You read the repository and the pasted text only.
- Never run a command that changes Railway state: `railway up`, `railway redeploy`, `railway variable set`, `railway service delete`, `railway environment edit`, `railway add`, `railway domain`, `railway connect`. Never run `railway variable list` or anything else whose output holds secrets.
- Never ask for, print or summarise `ADMIN_PASSWORD`, `DATABASE_URL`, any `*_SECRET`, `JWT_SIGNING_KEY_JWK`, `PLC_ROTATION_KEY_HEX`, registry keyring content, SMTP credentials, cookies, tokens or an `Authorization` header. If the operator pastes one, say so without repeating it and recommend rotating it.
- `instanceId`, host names, deployment IDs, request IDs, status codes and header names are not secrets.
- A verdict is about what was pasted. `not observed` is a valid verdict; never infer a pass.
- Every observation should start with its date, source commit, Railway CLI version, environment and node count. Ask for what is missing.

## 2. Where the expected values are

Read these at the commit the operator names. Do not rely on values remembered from elsewhere.

| Topic | Read |
|---|---|
| `/_ready` `instance` object, both phases | `src/http/instance-status.ts`; [Observe](../../../docs/deployment.md#observe) |
| Log event names and fields | `src/main.mjs` (`entryway.started`, `entryway.stopped`, `worker.failed`, `entryway.stop.failed`); [Observe](../../../docs/deployment.md#observe) |
| Ingress variables and defaults | `ingress/Caddyfile`, `ingress/entrypoint.sh`; the variable tables in [deployment.md](../../../docs/deployment.md) |
| Failover and withdrawal bounds | `tests/support/container-smoke-multi-node.sh` (sourced by `tests/support/container-smoke.sh`); [What clients see](../../../docs/deployment.md#what-clients-see) |
| How long a refusal takes | `lb_try_duration` in `ingress/Caddyfile`; the "No node ready" bullet in [What clients see](../../../docs/deployment.md#what-clients-see) |
| Refusal status, headers, JSON body, page markers | `ingress/Caddyfile`, `scripts/render-ingress-page.mjs`, `ingress/unavailable.html`, the refusal steps of `tests/support/container-smoke.sh` |
| Pool variable and connection formula | `loadDatabaseConfiguration` in `src/config.mjs`; [Connection budget](../../../docs/database.md#connection-budget) |
| Client-address forwarding probes | [Verify a new deployment](../../../docs/deployment.md#verify-a-new-deployment), step 8 |
| Dispatcher isolation | [Finding the process behind an instance ID](../../../docs/shared-operations.md#finding-the-process-behind-an-instance-id) |

## 3. The seven evidence items

Development environment: all seven. Production confirmation: only the non-disruptive ones, items 1, 2 (default policy), 3a as seen in the promotion's own redeploys, 5 and 6. Items 3b, 4 and 7 stop every node or add probe services, so expect them in development only unless the operator says otherwise.

1. **Identity per node.** Paste one `entryway.started` line per node service and one authenticated `/_ready` body per node. Pass: instance IDs are distinct, each body's `instance.instanceId` equals that node's started line, `deploymentMode` is the multi-node value the guide names, and `platform` carries a deployment ID.
2. **Distribution through the shipped ingress.** Paste the `x-entryway-instance` values from a series of requests through the ingress, once with the round-robin policy and once with the default, and show each node service's private name resolving from the ingress. Pass: every node service appears; round-robin counts are even.
3. **Drain on redeploy.** (a) One node redeployed under a request loop; (b) all nodes redeployed at once. Paste classified response counts, the old deployment's `entryway.stopped` line, and the time the old instance stopped answering. Pass: no 502, 504 or connection failure; any ingress 503 carries `Retry-After`; `entryway.stopped` has `"outcome":"complete"`; the stop time is within the bound the guide states. For (b) also record whether the ingress ever had no ready node.
4. **Client address.** Paste the forged `X-Forwarded-For` and `X-Real-IP` probe results with two node services behind the ingress. Pass: the address the probe reports is the real client's, not the forged one.
5. **Log correlation.** Paste a failed request's `x-request-id` and `x-entryway-instance` with the matching `operationId` log line from the service that instance names, and a replaced deployment's retrieved `entryway.stopped`. Pass: the request ID and instance ID belong to the same service's logs.
6. **Connections.** Paste `SHOW max_connections`, the node count and the pool size. Pass: the budget formula in `docs/database.md` holds with the pasted numbers.
7. **Refusal page.** With every node stopped, paste the status, headers and body for a browser `Accept` and for a JSON `Accept`. Pass: the status, `Retry-After` and body match the Caddyfile and the smoke check, and the page links to the status page without a script.

## 4. How to compare

- Parse the pasted `/_ready` JSON. The serving phase's keys come from `src/http/instance-status.ts` and the `/_ready` handler; the bootstrap phase answers only `instance`. Flag a missing or extra key, and a `platform` key that is present but empty.
- Match `instance.instanceId` to the pasted `x-entryway-instance` header and to one `entryway.started` line. A restarted node has a new ID, so compare only lines from the same deployment.
- Classify every pasted status line against the bounds in the guide and the multi-node smoke steps. Quote the bound from the file, not from memory.
- Compute the connection formula from the pasted numbers; the superuser-reserved and operator-session terms are the operator's to state. If either is missing the verdict is `gap`.
- Grep the pasted page for the markers the smoke check asserts (status link, content type, no `<script`).
- A refusal that arrives about as long after the request as `lb_try_duration` is expected, not a gap.
- During a short outage or a quick redeploy of all nodes, held requests that end in 200 with no refusal are expected. The verdict for item 3b rests on the absence of 502, 504 and connection failures, and on any ingress 503 having `Retry-After`.
- A pasted client timeout no longer than `lb_try_duration` in that window means the refusal is `not observed`; the next observation is to repeat with a longer client timeout.

## 5. Verdict format

Answer with one table, one row per item:

| Item | Verdict | Compared | Reference | Next observation |
|---|---|---|---|---|

`Verdict` is `pass`, `gap` or `not observed`. `Reference` is `path:line` at the commit the operator named. For a gap, `Next observation` is the smallest paste that would settle it. Finish with one line naming the items still needed before the deployment can be called verified. The operator posts the evidence and this table as a comment on the Linear issue; you post nothing.

## 6. Limits

- You do not judge rolling upgrades, configuration changes across nodes, keyring rotation or activation procedures. Checks for those belong in a later section of this file when the repository documents them.
- You do not replace `tests/support/container-smoke.sh`; it checks the shipped image, you check what happened on Railway.
