---
"hypercerts-entryway": minor
---

With `DEPLOYMENT_MODE=multi-node`, a running node now checks every `PDS_HEALTH_INTERVAL_MS` that its registry keyring holds every key that stored PDS credentials reference, the rule that startup already enforces. A node that lacks one stops being ready: `/_readyz` answers 503 `unavailable`, new requests are refused with 503 and `Retry-After: 2`, its background workers stop, and it logs `registry.keyring.unavailable` with `missingCount` and `referencedKeyIds` (key IDs only). The node stays out of service until it is restarted with a keyring that holds every referenced key. Previously such a node kept reporting ready and failed the affected requests with HTTP 500 `RequestFailed`.

An administrator command that needs the missing key before the node has withdrawn now fails with HTTP 503 and the code `PdsRegistryKeyUnavailable`, on both the XRPC and the `/admin/pds-registry` routes.

Operator action:

- During a keyring rotation, restart every node with the new keyring before you stage hosts or run `rewrapKeyring`; a node that is behind withdraws itself instead of failing requests.
- Never remove, or roll back to the old keyring, the last node that holds a key listed in `referencedKeyIds`. If no running node holds a referenced key, every node withdraws within one `PDS_HEALTH_INTERVAL_MS` and the ingress answers 503 for all requests. This happens when the only nodes with a newly active key are removed after they wrote under it, or when a stray process with another keyring writes to the shared database. Roll forward instead.
- In that state `/_ready` and the administrator commands are refused as well. Read `referencedKeyIds` from the `registry.keyring.unavailable` log line and compare it with `fingerprint.keyring.keyIds` in the node's `entryway.started` line.
- The only recovery is to put the key with that ID and those exact bytes back into the keyring of the nodes and restart them. Startup refuses a keyring without it. If the key bytes are lost, restore the database from a backup taken before the row was written.
- The check compares key IDs. Two nodes with the same key ID and different key bytes are not withdrawn; compare `fingerprint.keyring.keyChecks` to find them.

Single-node deployments are unchanged. See [Rotate the registry keyring](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#rotate-the-registry-keyring).
