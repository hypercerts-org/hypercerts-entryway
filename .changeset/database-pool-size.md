---
"hypercerts-entryway": minor
---

Add `DATABASE_POOL_MAX` to set the number of pooled PostgreSQL connections per
Entryway process. It defaults to `10` and accepts an integer from `2` to `100`.
It applies to PostgreSQL only: startup fails with `InvalidDatabaseConfiguration`
when it is out of range or set with SQLite. Budget connections as
`max_connections ≥ peak nodes × (DATABASE_POOL_MAX + 2) + superuser-reserved + operator sessions`.
See [connection budget](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/database.md#connection-budget).
