---
"hypercerts-entryway": patch
---

Entryway now marks the PLC updates it submits itself (PLC key rotation of imported accounts, handle changes, incoming handoffs, and retained returns) with `If-Match: *`, so the directory applies its update rate limits instead of identifier-creation limits. No configuration changes are required, and old and new nodes can serve together. Directories without support for the header ignore it; directories that support it answer HTTP 412 when they do not hold the DID. Key rotation then records `PlcRejected` and tries that account again later with backoff; handle changes, incoming handoffs, and retained returns stay pending until operator recovery. See https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/shared-operations.md.
