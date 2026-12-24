---
"hypercerts-entryway": minor
---

Extend readiness diagnostics, operator status endpoints, abuse controls, and outage error handling:

- **Operator readiness diagnostics (`GET /_ready`):** Mount `/_ready` before admission so authenticated operators receive HTTP 503 with structured `status`, `reason`, `dependencies`, and (in serving phase) `recovery` counts even while draining, missing keyring keys, or disconnected from the database.
- **Operator operation and account diagnostics:** Add `GET /_operations/pending` and `POST /_operations/account-diagnostics`, and add `diagnosticCategory` and `pendingOperation` to `POST /_operations/status` for secret-free recovery, mail outbox, and independent recovery diagnostics without direct SQL.
- **Diagnostic precision and error redaction:** Distinguish `ExpiredToken` from `InvalidToken` on protocol confirmation challenges (including PLC signing), add actionable staged-arrival readiness messages for missing repository data, incomplete blobs, and pending DID publication, and mask unexpected 5xx error messages across application error boundaries.
- **Fleet-wide administrator and authentication abuse controls:** Add shared database-backed IPv6 `/56`-normalized failure rate limiting (`30` failures / 15m with `Retry-After`) across Basic administrator routes, verify deletion proofs before account or password checks in `com.atproto.server.deleteAccount`, and add per-IP limits, cross-replacement hourly lockouts, and per-DID hosted handle limits (`10` / 5m) while keeping valid security proofs uncounted.
- **Outage OAuth CORS and error responses:** Update shipped ingress (`ingress/Caddyfile`) and application lifecycle 503 refusals to emit CORS headers and OAuth-shaped `temporarily_unavailable` JSON on `/oauth/*` and `/.well-known/oauth-authorization-server`.
