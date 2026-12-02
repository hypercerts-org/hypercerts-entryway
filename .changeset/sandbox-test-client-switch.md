---
"hypercerts-entryway": minor
---

A registry-serving Entryway hosts the synthetic OAuth test client on the configured client origin only when `ENTRYWAY_TEST_CLIENT` is exactly `1`, and then only for the origins of the PDS hosts associated when it starts. This is Atmosphere in a Box test machinery: never set `ENTRYWAY_TEST_CLIENT` in a deployment. On a registry authority, unset or any other value mounts no test client; on the static authority the test client still mounts regardless of the switch until static mode is removed. Consent and session checks are unchanged either way.
