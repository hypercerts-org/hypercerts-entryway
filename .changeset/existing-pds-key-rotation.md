---
"hypercerts-entryway": minor
---

Onboarding an existing PDS can now add Entryway's keys to the imported accounts. After the import completes, enter the PDS's PLC rotation private key on the host page (or through `setPdsRotationKey`). Entryway stores it encrypted under the registry keyring, adds its hot key and the offline recovery key after the existing rotation keys of every imported `did:plc`, checks each account against the PLC directory, and deletes the stored key in the same transaction that settles the last account. Existing keys are never removed, so the PDS key stays listed. Accounts that cannot be rotated (a `did:web`, an identity that moved or was tombstoned, one that adding the keys would take past five) are left unaltered and listed; entering a key again retries them, and `discardPdsRotationKey` ends the rotation and deletes the key. Hosts imported before this release can take a key now. Database backups taken while a rotation is open contain the encrypted key.

This release adds the tables `pds_host_key_rotations` and `pds_host_key_rotation_items`, and the older release cannot read them, so multi-node deployments need a coordinated cutover; see https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes.
