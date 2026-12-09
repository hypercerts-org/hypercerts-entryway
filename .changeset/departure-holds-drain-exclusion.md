---
"hypercerts-entryway": minor
---

Entryway now persists departure holds in `account_departure_holds` when departure verification sees a real departure signal that fails local settlement qualification. Held cases include partial moves, moved or returned accounts, incoming arrivals, and unbuilt settlement lanes.

- **Credentials preserved:** Held accounts keep their current status and Entryway credentials untouched until an operator reconciles them. Holds never auto-resolve or auto-expire, and ordinary accounts or transient PLC/PDS errors never record a hold.
- **Host drain exclusion:** Host drains skip accounts with an active departure hold for their current `(did, hosting_generation)` and refuse drain admission. Entryway cancels pre-existing unstarted drain items without mutating the account row.
- **Retirement visibility and blocking:** `getPdsRetirement` and host retirement blockers now report `departureHolds` and `samples.departureHolds`. The reference proof decodes departure holds as `placement` references on their source host, so retention release cannot bypass an active hold.
- **Database migration:** Additive Drizzle Kit migrations add the `account_departure_holds` table on SQLite and PostgreSQL. Entryway applies these migrations automatically on startup.

See [Data model and custody: What is implemented](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [PDS registry operations: Inspect retirement blockers and reference reconciliation](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.
