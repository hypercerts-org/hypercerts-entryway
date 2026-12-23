---
"hypercerts-entryway": minor
---

Users can now use a domain they own as their handle, as on a stock PDS, through the account console or `com.atproto.identity.updateHandle`. The domain must first point to the account, with a DNS TXT record `_atproto.<domain>` or a file at `https://<domain>/.well-known/atproto-did`. Entryway and the account's PDS both check this before anything is published, so both need outbound DNS (TXT) and HTTPS. An account can start 10 such checks in five minutes. Handle changes now also accept capital letters and deactivated accounts. Sign-up still offers only the hosted domains.

A domain is not checked again later. A domain that another account on this Entryway holds is refused, also after that account was deleted or moved away. Nodes can be replaced one at a time; older nodes refuse own domains until then. See [Handles on a user's own domain](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#handles-on-a-users-own-domain).
