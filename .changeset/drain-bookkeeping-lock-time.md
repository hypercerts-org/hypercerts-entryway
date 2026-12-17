---
"hypercerts-entryway": patch
---

Starting a host drain holds the deployment-wide PostgreSQL authority lock for less time on a host with many accounts: the start writes its drain items in statements of up to 500 rows instead of one statement per account. Drain behavior, configuration and the schema are unchanged.

Each drain worker pass, and the completion of a drain, ask the database only for the accounts that still need a drain item, instead of reading every live account and every departure hold of the host and comparing them with the run's items in the node.
