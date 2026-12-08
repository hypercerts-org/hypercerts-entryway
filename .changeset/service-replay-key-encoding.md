---
"hypercerts-entryway": patch
---

Service credential replay tracking now distinguishes `(did, jti)` pairs unambiguously. Previously, within the 300-second service token replay window, a valid service credential whose `jti` contained a colon could collide with a previously admitted pair and be rejected as `401 InvalidToken` (`Replayed service credential`). No configuration or operator action is required.
