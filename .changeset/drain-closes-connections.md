---
"hypercerts-entryway": patch
---

- A graceful stop no longer runs to `SHUTDOWN_TIMEOUT_MS` and exits `1` when a proxy or client keeps reusing a kept-alive connection, for example an ingress that probes `/_readyz`. Responses sent while draining now carry `Connection: close`.
