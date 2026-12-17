---
"hypercerts-entryway": minor
---

The admin interface now shows when a PDS host needs reauthorization after its verifier policy changes, for example after a change to `PDS_REGISTRY_TARGETS` or a release that changes how the policy is computed. Previously the host only showed stale health, and the policy controls were hidden in a collapsed section.

- The fleet overview at `/admin` shows a banner listing each affected host and its next step, and marks the host **Verifier policy changed** or **Reauthorization required**.
- The host's page opens with a **Verifier policy changed** card that walks through advancing the policy, running an outbound check and reauthorizing the active revision. A pending successor revision must be resolved first, and a retired host gets only the advance. While the policy still differs, the health card states that health samples are refused.
- `listPdsHosts` and `getPdsHost` return `policyAction` (`resolve-successor`, `advance`, `check`, `reauthorize` or `null`), and `getPdsPolicy` returns `authorized`: for an associated host, whether its serving revision is authorized under the stored policy generation; `null` for an unassociated host.

See [Reauthorize after a verifier policy change](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#reauthorize-after-a-verifier-policy-change).
