---
"hypercerts-entryway": minor
---

The **Accounts** page of the admin console (`/admin/accounts`) now lists every account in the fleet, newest first and 50 to a page. Search by full DID, full email address or the start of a handle, and filter by PDS, status or a state that needs attention: a takedown, a takedown the PDS has not confirmed, a departure hold, a move, an arrival or an unfinished operation.

- Each account has its own page with its email addresses, PDS, status, scheduled deletion, session and connected-app counts, moves and uncertain operations. It never shows passwords, tokens or codes. The takedown form is now on this page.
- Each PDS page links to the accounts on that PDS.
- The list and the account page also work before the authority is activated, so accounts imported during bootstrap are visible. Connected-app counts and uncertain operations appear only on nodes that serve accounts.
- Two new queries return the same data to scripts: `org.hypercerts.entryway.admin.listAccounts` (1 to 100 accounts per page, default 50, continued with `cursor`) and `org.hypercerts.entryway.admin.getAccount`.

A search term is part of the request URL. If a proxy in front of Entryway logs request URLs, its log records the term, which can be an email address. See [Observe](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#observe).
