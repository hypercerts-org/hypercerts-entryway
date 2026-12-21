---
"hypercerts-entryway": patch
---

A refused admin action now says what was wrong, such as an inbound callback token in the wrong format, a missing registry verifier, or activation before any PDS host is associated, instead of "Invalid admin request" or "Registry request conflicts with existing state". The error is also written to the browser console and logged by the node with its failure code.

The "public trust variables" panels now print `PDS_ENTRYWAY_PLC_ROTATION_KEY`, the name the PDS reads. A PDS configured with the previously shown `PDS_ENTRYWAY_PLC_ROTATION_KEY_K256_PUBLIC_KEY_DID` does not start; rename the variable.
