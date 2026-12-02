---
"hypercerts-entryway": minor
---

For operators running the synthetic external-migration workflow on a registry authority, reserve the exact destination host revision and recheck eligibility before the first destination signing-key request. Imported accounts retain that revision for routing and recovery; missing or changed placement tuples are refused. Uncertain requests still require verified operator recovery, without choosing a replacement host.

This changes the fresh database schemas; recreate disposable databases rather than restoring incompatible state. It does not qualify public-provider interoperability or change individual incoming-migration policy.
