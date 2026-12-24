---
"hypercerts-entryway": minor
---

Extend readiness diagnostics, operator status endpoints, abuse controls, and outage error handling:

- **Operator readiness diagnostics (`GET /_ready`):** Mounted before request admission so authenticated operators receive HTTP 503 with structured `status`, `reason`, `dependencies` (database, keyring, PDS fleet health, and mail outbox summary), and `recovery` counts even while draining, missing keyring keys, or disconnected from the database.
- **Operator operation and account diagnostics:** Added `GET /_operations/pending` and `POST /_operations/account-diagnostics` alongside `diagnosticCategory` (`pending-plc-publication`, `uncertain-pds-write`, `uncertain-external-write`) and `pendingOperation` on `POST /_operations/status`, exposing secret-free recovery, mail outbox, and independent recovery authority diagnostics without direct SQL access.
- **Diagnostic precision and redaction:** Distinguished `ExpiredToken` from `InvalidToken` on protocol confirmation challenges (including PLC signing), added actionable messages in staged incoming readiness checks for missing repository data, incomplete blobs, and pending DID publication, and masked unexpected 5xx internal error messages across OAuth middleware, browser flows, account console, and admin form redirects.
- **Fleet-wide abuse controls:** Added shared database-backed IPv6 `/56`-normalized failure rate limiting (`30` failed attempts per 15 minutes, with `Retry-After`) across Basic administrator authentication routes, verified deletion proofs before account/password checks in `com.atproto.server.deleteAccount`, added per-IP limits and cross-replacement hourly lockouts on browser OTP, protocol challenges, recovery, and signup routes, fixed valid security proofs not to consume the hourly failed-attempt budget, and added a per-DID rate limit (`10` per 5 minutes) on hosted handle changes.
- **Outage OAuth CORS and error responses:** Extended shipped ingress (`ingress/Caddyfile`) and application lifecycle 503 refusals to emit CORS headers and OAuth-shaped `temporarily_unavailable` JSON responses on `/oauth/*` and `/.well-known/oauth-authorization-server`.
