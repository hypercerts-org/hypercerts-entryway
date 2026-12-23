---
"hypercerts-entryway": patch
---

Signing in with an email code now works while an incoming migration is paused. It used to answer 404 "Account not found" and create no session, so someone who had lost their browser session could not return to `/incoming` to recover credentials or activate the account. Sign-in now shows a notice that the migration is unfinished, at `/login` and during an application's authorization. The account still cannot be changed or used with applications until it is activated.
