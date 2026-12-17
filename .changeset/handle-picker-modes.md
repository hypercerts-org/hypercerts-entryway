---
"hypercerts-entryway": minor
---

Add configurable signup handle modes. Clients choose a mode with `epds_handle_mode` (`picker`, `random` or `picker-with-random`) in their client metadata or on the `/oauth/authorize` URL; otherwise the Admin setting `defaultHandleMode` applies, which defaults to `picker-with-random` and is changed under **Clients & Settings** (no environment variable). The signup form checks handle availability while typing and offers a "Generate random handle" button; `random` mode assigns the handle on the server (the user never chooses it) and creates the account at once when no invite code or data server choice is needed.
