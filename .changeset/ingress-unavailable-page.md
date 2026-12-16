---
"hypercerts-entryway": minor
---

When the ingress built from `ingress/Dockerfile` has no ready node, a browser
(a request whose `Accept` header contains `text/html`) now gets a branded page
that says the service is unavailable and links to https://certified.instatus.com.
The page is shown whenever the ingress itself refuses a request: HTTP 503 with
`Retry-After: 2` when no node is ready, including the window after
`Activate authority` until a node restarts, and Caddy's 502 or 504 after a failed
upstream round trip. It keeps the status, `Cache-Control: no-store` and the CORS
headers on `/xrpc/*` and `/.well-known/atproto-did`, and is sent with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` (the application's page
policy without a script source), `Referrer-Policy: same-origin` and
`X-Content-Type-Options: nosniff`. API clients still get the JSON body. See
[deployment](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md).
