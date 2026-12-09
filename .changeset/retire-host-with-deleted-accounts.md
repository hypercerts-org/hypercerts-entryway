---
"hypercerts-entryway": patch
---

Allow retiring a PDS host after releasing retention when the host holds deleted accounts created through registry signup or moved in by a managed migration. Previously, the host-reference proof classified those signup and move reservations as active placements rather than retention obligations, blocking retirement even after `releasePdsRetention` covered `deletedAccounts`.
