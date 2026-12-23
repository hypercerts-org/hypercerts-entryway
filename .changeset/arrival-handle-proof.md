---
"hypercerts-entryway": patch
---

An incoming migration can no longer claim a domain that does not point to the migrating DID. The handle must be a free, unreserved label of 3 to 18 characters under a hosted domain, or a domain that resolves to the DID by DNS TXT record or HTTPS file. Arrivals prepared before the upgrade are not checked again.
