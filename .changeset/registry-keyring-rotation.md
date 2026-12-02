---
"hypercerts-entryway": minor
---

Registry keyring rotation is now an operator command. Add the new key to the keyring file on every node with `activeKeyId` set to it, keep the old key, and restart every node. Then run `node scripts/pds-registry.mjs rewrap --url <entryway-origin> --auth-file <operator-secret-file> --active-key-id <new-key-id>` (`POST /admin/pds-registry/keyring/rewrap`) to re-encrypt every stored host credential, of every revision, under the new key. The command prints `rewrapped`, `alreadyCurrent`, `conflicts` and `retiredReplays` counts, is safe to repeat or run concurrently, and is refused with `PdsRegistryKeyringMismatch` (HTTP 409) if the node's loaded active key differs. `pds-registry status` now also reports `activeKeyId` and `referencedKeyIds`; once only the new key is listed, remove the old key from every node and restart. An exact replay of a stage request made before the rotation then fails with `PdsHostIdempotencyConflict`.
