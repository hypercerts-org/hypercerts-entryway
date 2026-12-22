---
"hypercerts-entryway": minor
---

Users no longer choose their data server in the web interface.

- The signup form has no data server field; Entryway places each new account by the configured host order. A `pdsId` posted to the form is ignored.
- In `random` handle mode the account is created right after email verification even when several data servers are eligible.
- Account settings can no longer start a data server migration. A migration already saved and unfinished can still be continued there.
- XRPC `com.atproto.server.createAccount` and the `org.hypercerts.entryway.migration.*` methods are unchanged and still accept `pdsId`.
- No configuration or database change is required.
