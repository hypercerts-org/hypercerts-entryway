---
"hypercerts-entryway": minor
---

Add a shared browser and `pds-registry qualify` operation that authorizes one test write against an exact staged PDS revision and running deployment. Issuance requires the route-owning deployment controller configured through `PDS_QUALIFICATION_CONTROLLER_FILE` and separate per-host operator credentials configured through `PDS_QUALIFICATION_OPERATORS_FILE`. Consuming a grant retains an attempt that may have dispatched even if the response is lost. Both routes are rate limited across nodes, and a client over its budget receives `429 RateLimitExceeded` with `Retry-After`. This does not qualify, associate, switch or enable a PDS. The new attempt journal is part of the fresh database schema; it is not a database upgrade procedure.
