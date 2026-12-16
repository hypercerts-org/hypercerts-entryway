---
"hypercerts-entryway": minor
---

A node that receives `SIGTERM` or `SIGINT` now keeps serving for a short time before it closes, so that a stop behind the ingress fails no request. At the signal, `/_readyz` answers 503 `draining` and every response carries `Connection: close`; the node still admits and serves requests for `SHUTDOWN_WITHDRAWAL_MS`, then closes its listener and drains as before. Previously the listener and idle connections closed at once, and a request other than `GET` that the ingress wrote to a closing connection could be answered 502.

New setting `SHUTDOWN_WITHDRAWAL_MS`: default `5000`, integer `0`–`30000`. Keep it at or above the ingress's `ENTRYWAY_HEALTH_INTERVAL` plus `ENTRYWAY_HEALTH_TIMEOUT` (2 s and 3 s by default). `0` restores the immediate close.

Operator action:

- Every stop takes about 5 seconds longer. `SHUTDOWN_TIMEOUT_MS` still counts from the signal and now includes this wait: with the defaults, admitted work has 10 seconds to finish instead of 15. Raise `SHUTDOWN_TIMEOUT_MS`, and your platform's stop timeout with it, if you need the full 15 seconds.
- Startup now fails with `InvalidLifecycleConfiguration` when `SHUTDOWN_WITHDRAWAL_MS` is not below `SHUTDOWN_TIMEOUT_MS`. A deployment that sets `SHUTDOWN_TIMEOUT_MS` to `5000` or less must also set `SHUTDOWN_WITHDRAWAL_MS`.
- `GET /_ready` still answers `status: "ready"` during the wait; `/_readyz` reports `draining`.
