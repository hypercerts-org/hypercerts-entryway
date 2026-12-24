---
"hypercerts-entryway": patch
---

In the admin console, taking an account down, reversing a takedown and authorizing the recovery of an operation now need a checked box that names the account, like the other actions on the account's page. Until now one click took an account down. The `org.hypercerts.entryway.admin.*` and `com.atproto.admin.*` methods are unchanged.

No action is needed, and nodes can be upgraded one at a time. If a form that was opened before the upgrade answers "Check the box that names the account to confirm.", reload the page.
