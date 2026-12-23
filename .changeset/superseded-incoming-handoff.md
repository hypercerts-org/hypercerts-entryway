---
"hypercerts-entryway": patch
---

An incoming handoff that the source has overtaken, for example by a handle change after the arrival was prepared, now answers `409 IdentityConflict` and claims nothing, so the user can prepare the arrival again. Before, the arrival was claimed first and kept the DID, handle and email held. If the directory cannot be read during the check, nothing is claimed; repeat the same request. `/incoming` now shows the unresolved-request notice for any dispatched request with no recorded outcome, including a handoff. No schema change, so no coordinated cutover.
