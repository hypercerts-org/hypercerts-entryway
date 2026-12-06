---
"hypercerts-entryway": patch
---

PostgreSQL shared authority and Better Auth transactions explicitly use `READ COMMITTED`, even when the database session has a different default isolation level. This ensures an advisory-lock waiter observes the preceding authority transaction's commit. No operator action is required.
