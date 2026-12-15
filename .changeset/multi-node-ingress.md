---
"hypercerts-entryway": minor
---

Let the ingress image (`ingress/Dockerfile`) front several Entryway nodes. `ENTRYWAY_UPSTREAM` now takes one or more `host:port` values separated by spaces. The ingress probes `/_readyz` on every upstream and sends traffic only to ready ones. A request goes to another upstream when its connection failed or, for `GET`, after a failed round trip. New variables:

- `ENTRYWAY_LB_POLICY`: default `least_conn`; `round_robin` is also accepted, for deterministic tests. Any other value stops the ingress at startup with `ENTRYWAY_LB_POLICY must be least_conn or round_robin`.
- `ENTRYWAY_HEALTH_INTERVAL`: default `2s`, a Caddy duration.
- `ENTRYWAY_HEALTH_TIMEOUT`: default `3s`, a Caddy duration; keep it above `DATABASE_PROBE_TIMEOUT_MS`.

Existing deployments with a single `ENTRYWAY_UPSTREAM` need no change.

Behaviour change: the ingress withdraws an upstream as soon as its `/_readyz` fails. When no upstream is ready, it answers HTTP 503 itself, with `Retry-After: 2`, `Cache-Control: no-store`, a JSON body that points to https://certified.instatus.com, and the usual CORS headers on `/xrpc/*` and `/.well-known/atproto-did`. While no upstream is ready, the ingress holds each request for up to 5 seconds before it answers the 503, and serves the request instead if a node becomes ready in that time. Caddy's 502 and 504 keep their status, gain the same body and `Cache-Control: no-store`, and carry no `Retry-After`. After `Activate authority`, every node that started in bootstrap stops being ready, so the ingress refuses requests until at least one node has been restarted: treat activation and restart as one maintenance step. See [Deploy on Railway](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#deploy-on-railway).
