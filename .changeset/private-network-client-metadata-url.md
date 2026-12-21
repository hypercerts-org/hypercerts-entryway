---
"hypercerts-entryway": minor
---

`BROWSER_CLIENT_METADATA_URL` is now `PRIVATE_NETWORK_CLIENT_METADATA_URL`, and the
configuration file key `browserClientMetadataUrl` is now
`privateNetworkClientMetadataUrl`. The old names are ignored. Rename the setting only
if that client's metadata document resolves to a private address; otherwise remove it.

An invalid value now stops the node at startup, before authority activation, with an
error naming the variable. Previously a bootstrap node started and the node crashed
on its first start after activation.
