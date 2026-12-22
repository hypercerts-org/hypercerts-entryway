---
"hypercerts-entryway": patch
---

Password sign-in and session refresh now work while the PLC directory is unavailable. `createSession`, `refreshSession` and `getSession` used to fail, or wait without limit, because they read the account's DID document. Entryway now waits at most three seconds, then answers without the optional `didDoc` and logs `session.did-doc-omitted`.

Account methods that a PDS forwards with a service token still need the directory to verify the token. While it does not answer they are refused with `503 UpstreamUnavailable` instead of `401 InvalidToken`; this includes a migration tool's retained-source deactivation, which also reads the account's audit log. No operator action is needed. See [PLC directory outages](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment-profiles.md#plc-directory-outages).
