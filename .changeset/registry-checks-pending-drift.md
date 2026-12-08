---
"hypercerts-entryway": patch
---

PDS registry: `GET /admin/pds-registry/hosts/:hostId` no longer reports a stale `outbound.pending: true` check status after policy, trust, staged revision, or receipt lifetime drifts before completion. Stale pending attempts are now invalidated and reported as `outbound.pending: false`. No configuration or operator action is required.
