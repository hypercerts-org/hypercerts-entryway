---
"hypercerts-entryway": patch
---

Service credential replay tracking now distinguishes `(did, jti)` pairs unambiguously. Previously, within the 300-second service token replay window, a valid service credential whose `jti` contained a colon could collide with a previously admitted pair and be rejected as `401 InvalidToken` (`Replayed service credential`). No configuration change is required. Replay records written before an in-place upgrade keep the old key format, so a service token that the old instance already used is not detected as a replay and can be used once more before it expires (tokens live at most 300 seconds). On a multi-node rollout this lasts until the old nodes are replaced and the tokens they admitted have expired.
