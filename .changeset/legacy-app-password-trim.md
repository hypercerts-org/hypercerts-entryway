---
"hypercerts-entryway": patch
---

Legacy credentials: `com.atproto.server.revokeAppPassword` now trims leading and trailing whitespace from the supplied app password name, matching app password creation so whitespace-padded names revoke the matching app password and its sessions instead of returning silently. No configuration or operator action is required.
