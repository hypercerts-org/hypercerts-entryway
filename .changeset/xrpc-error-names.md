---
"hypercerts-entryway": patch
---

Apps that call Entryway's XRPC methods now receive the same error names as from a stock PDS, so they can act on them instead of seeing `RequestFailed` or `InvalidToken`:

- `AppPasswordAlreadyExists`, `AppPasswordLimit`, `AuthFactorTokenUnsupported`, `RegistrationProvenanceInvalid` and `IncorrectKemKey` are no longer replaced by `RequestFailed`.
- A request body that is not valid JSON answers 400 `InvalidRequest`, one over 64 kB answers 413 `PayloadTooLarge`, and an unsupported charset or encoding answers 415 `UnsupportedMediaType`. The message no longer quotes the body.
- A DPoP-bound OAuth call that fails answers with the OAuth error name (`invalid_dpop_proof`, `invalid_token`, `use_dpop_nonce` or `invalid_request`) and its `WWW-Authenticate` header, including for a revoked token. A storage failure while checking the token is now a 5xx, not a 401.
- `createAccount` with a handle on a domain this service does not host answers `UnsupportedDomain` instead of `InvalidHandle`.
