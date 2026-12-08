---
"hypercerts-entryway": minor
---

Add `CLIENT_IP_HEADERS` to `ingress/Caddyfile` (default `X-Forwarded-For`, space-separated) so deployments behind a platform edge that overwrites a dedicated client-IP header can select it without trusting undocumented public proxy ranges. On Railway, where traffic arrives through an inner `100.64.0.0/10` hop (outside Caddy's `private_ranges`) behind rotating edge PoP addresses and Railway sets `X-Real-IP`, operators can set `TRUSTED_PROXIES=100.64.0.0/10` and `CLIENT_IP_HEADERS=X-Real-IP` and verify forged-header rejection with [Verify a new deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#verify-a-new-deployment), step 8. Existing deployments that leave `CLIENT_IP_HEADERS` unset keep `X-Forwarded-For` unchanged.
