---
"hypercerts-entryway": minor
---

Apps that call Entryway's XRPC methods now receive the error names a stock PDS sends, or the standard XRPC names, so they can act on them instead of seeing `RequestFailed` or `InvalidToken`. Callers and alerts that matched the old names need updating:

- `AppPasswordAlreadyExists`, `AppPasswordLimit`, `AuthFactorTokenUnsupported`, `RegistrationProvenanceInvalid` and `IncorrectKemKey` are no longer replaced by `RequestFailed`.
- A request body that is not valid JSON answers 400 `InvalidRequest`, one over 64 kB answers 413 `PayloadTooLarge`, and an unsupported charset or encoding answers 415 `UnsupportedMediaType`. These are the standard XRPC names for those statuses; a stock PDS sends the parser's own names. The message no longer quotes the body.
- A DPoP-bound OAuth call that fails answers with the OAuth error name (`invalid_dpop_proof`, `invalid_token` or `use_dpop_nonce`) and its `WWW-Authenticate` header, including for a revoked token. Previously these were `InvalidToken` with no header for a revoked token. A request whose `Authorization` header cannot be read now answers 400 `invalid_request` instead of 401.
- A failure of Entryway's own database while checking a DPoP-bound token keeps its own status (500, or 503 `AuthorityBusy` with `Retry-After`) and no `WWW-Authenticate` header, so clients do not read it as an invalid token. A token whose account has no current PDS answers 403 `AccountUnavailable`.
- `createAccount` with a handle on a domain this service does not host answers `UnsupportedDomain` instead of `InvalidHandle`.
- The `code` of `request.failed` log lines now carries these names where it carried `RequestFailed` before, so alerts keyed on that code change.
