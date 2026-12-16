---
"hypercerts-entryway": minor
---

Revoking an app grant now prevents earlier OAuth approvals and codes from issuing tokens, even during an exchange. Existing access tokens can remain valid until expiry. Forgetting a device returns 404 if the selected account is absent.

This release needs a coordinated cutover: nodes of the old and the new release must not serve together, because mixed nodes enforce grant revocation inconsistently. See https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes. Upgrade all serving nodes for consistent enforcement. Clients with unredeemed pre-upgrade codes must restart authorization.
