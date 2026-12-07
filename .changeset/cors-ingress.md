---
"hypercerts-entryway": minor
---

Add `ingress/Caddyfile` and `ingress/Dockerfile`, a Caddy reverse proxy for deployments whose platform terminates TLS at its edge, such as Railway. It adds CORS headers to `/xrpc/*` and `/.well-known/atproto-did` and forwards the client address as a single `X-Forwarded-For` entry, so per-IP request budgets keep seeing the client. It takes that address from a proxy on a private network (`trusted_proxies static private_ranges`) and does not use an `X-Forwarded-For` entry the client sent. If the platform's proxy is not on a private network, every client is seen as the proxy's address until that proxy's range is trusted. `/oauth/*`, the account pages and the admin routes get no CORS headers.

Build it from the repository root with `docker build -f ingress/Dockerfile .` (on Railway, `RAILWAY_DOCKERFILE_PATH=ingress/Dockerfile`). It listens on plain HTTP on `PORT` (default `8080`), takes the upstream from `ENTRYWAY_UPSTREAM` as `host:port`, and has no admin endpoint. Put it in front of Entryway as the only public service; use `/_readyz` as its healthcheck path, which it proxies to Entryway. See [Browser access to XRPC](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#browser-access-to-xrpc).
