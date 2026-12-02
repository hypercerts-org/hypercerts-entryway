---
"hypercerts-entryway": minor
---

A registry-serving Entryway hosts the synthetic OAuth test client on the configured client origin only when `ENTRYWAY_TEST_CLIENT` is exactly `1`, and then only for the origins of the PDS hosts associated when it starts. This is Atmosphere in a Box test machinery: never set `ENTRYWAY_TEST_CLIENT` in a deployment. Unset, or any other value, mounts no test client; consent and session checks are unchanged either way.
