---
"hypercerts-entryway": patch
---

PostgreSQL: a database operation whose callback throws an error with a cyclic `cause` chain now rolls back, releases the connection, and rejects with that error instead of looping indefinitely during error classification and hanging the Node.js event loop. No configuration or operator action is required.
