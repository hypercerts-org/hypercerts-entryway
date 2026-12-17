---
"hypercerts-entryway": minor
---

The PDS verifier-policy fingerprint no longer includes the CA bundle digest, so updating `PDS_REGISTRY_CA_FILE` or the image's `ca-certificates` needs only a restart of every node, not a policy transition. Every node still verifies PDS TLS against the bundle it loaded, and `fingerprint.verifier.caDigest` in `/_ready` still shows which one.

This release changes every associated host's policy fingerprint once, so it needs a coordinated cutover; see [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Replace all nodes together, then reauthorize every host: open each host flagged on `/admin` and follow its **Verifier policy changed** card, or run `transitionPdsPolicy`, `checkPdsHost` and `reauthorizePdsHost`, following [Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change). After that, CA updates need only restarts.

During the cutover window, each upgraded node refuses checks, health sampling and outbound calls for every host until the policy is transitioned, and a host that is not sampled for 45 seconds opens a monitoring-stale incident, so replace the nodes quickly. Associated hosts need `transitionPdsPolicy`, `checkPdsHost` and `reauthorizePdsHost`; unassociated hosts with a recorded policy need only the transition and a new check. This applies whether the CA comes from `PDS_REGISTRY_CA` or `PDS_REGISTRY_CA_FILE`; afterwards changing either needs only a restart.
