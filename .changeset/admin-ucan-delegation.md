---
"hypercerts-entryway": minor
---

An admin key can be made for a `did:key` instead of with a secret. Its holder signs each request as a UCAN 1.0 Invocation, and can delegate less to other keys without asking Entryway: fewer methods, a shorter time, or a policy such as one account only.

- **Turn it on.** Set the new optional `ADMIN_UCAN_SIGNING_KEY`, a secp256k1 private key of 64 hexadecimal characters that `scripts/generate-secrets.mjs` now generates. It must differ from the JWT signing key and the PLC keys. Without it, Entryway makes and accepts no such keys.
- **Setting, changing or removing it needs a coordinated cutover** of all nodes: a node with another key, or without one, refuses the requests. A new key ends every UCAN grant, so issue them again. Compare `fingerprint.signing.adminUcanDid` on every node.
- **Create a key** on the page of the PDS with the new field **Delegate key**, or with `audienceDid` in `createAdminKey`, which then answers with `keys` and `delegations`. Entryway shows the delegations once. The new method `getAdminKeyService` tells the DID and the commands to sign for.
- **Same rules.** Such a key can do what a key with a secret and the same commands can do, on one PDS, and ends in the same cases. The limits on requests count both kinds together. Revoking it ends everything that was delegated from it at the next request.
- **Limits.** Each Invocation is accepted once and lives at most 300 seconds. The tokens travel in one header of at most 12 KiB and repeat the request, so a long mail needs a key with a secret. Entryway refuses what it does not interpret, also a field in the request that the method does not use and an account that is named by its handle. For an answer of `401`, the log line `admin.key_refused` has the reason.

Keys with a secret work as before. In the answers of `createAdminKey`, `listAdminKeys` and `revokeAdminKey`, a key has the new field `audienceDid`, which is `null` for them.

This release is a coordinated cutover, because delegated admin keys add a table that a node of the previous release refuses. Follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

The wire format and the policies are in [Keys for a `did:key`](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#keys-for-a-didkey-ucan), and the replacement of the key in [Replace the UCAN signing key](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#replace-the-ucan-signing-key).
