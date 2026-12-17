---
"hypercerts-entryway": patch
---

Starting a host drain holds the deployment-wide PostgreSQL authority lock for less time on a host with many accounts: the start writes its drain items in statements of up to 500 rows instead of one statement per account. Drain behavior, configuration and the schema are unchanged.
