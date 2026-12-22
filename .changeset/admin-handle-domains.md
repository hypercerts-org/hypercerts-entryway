---
"hypercerts-entryway": minor
---

Administrators can change the hosted handle domains on Clients & Settings (`/admin/clients`) or through `updateRuntimeSettings` with the key `serviceHandleDomains`: one to 20 lowercase domains, each with a leading dot, such as `.users.example.org`. The first is the default at sign-up. Every node reads the setting on each use, so a change applies without a restart. Leaving the field blank removes the setting and returns to `SERVICE_HANDLE_DOMAINS`, which remains required and is the default.

Point wildcard DNS and TLS for a new domain at Entryway before adding it. A domain that accounts use cannot be removed: the change is refused with `HandleDomainInUse`, naming the PDSes, and the accounts when fewer than five use it. Change those handles first. Change the setting only once every node runs this release, because older nodes ignore it.
