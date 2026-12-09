---
"hypercerts-entryway": minor
---

Persist departure holds in `account_departure_holds` when departure verification observes a real departure signal (the PLC endpoint left its managed host, or an `active` account's source PDS is already deactivated) that does not qualify for local settlement, including partial moves, moved or returned accounts, incoming arrivals, and unbuilt settlement lanes.

- **Credentials preserved:** Held accounts keep their current status and Entryway credentials untouched until an operator reconciles them; holds never auto-resolve or auto-expire, and ordinary active accounts or transient PLC/PDS errors never record a hold.
- **Host drain exclusion:** Host drains skip accounts carrying an active departure hold for their current `(did, hosting_generation)`, refuse drain move admission, and release any pre-existing unstarted drain items as `cancelled` without mutating the account row.
- **Retirement visibility and blocking:** `getPdsRetirement` and host retirement blockers now report `departureHolds` and `samples.departureHolds`, and the reference proof decodes departure holds as `placement` references on their source host so retention release cannot bypass an active hold.
- **Database migration:** Adds the `account_departure_holds` table via additive Drizzle Kit migrations on both SQLite and PostgreSQL, applied automatically on startup.

See [docs/data-custody.md](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#what-is-implemented) and [docs/pds-registry.md](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#inspect-retirement-blockers-and-reference-reconciliation) for operational details.
