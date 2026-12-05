---
"hypercerts-entryway": patch
---

Entryway now answers `/.well-known/change-password` with a redirect to the account password page (`/account/manage/password`). A 0.6.0 PDS behind Entryway redirects that path to Entryway, and password managers use it. Route the path to Entryway at any front proxy that serves it.
