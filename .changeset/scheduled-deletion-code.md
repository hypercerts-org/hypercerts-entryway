---
"hypercerts-entryway": minor
---

Scheduling the deletion of an account now needs a code sent to the account's email. Users do it in account settings, under **Account status and deletion**: they choose 7, 30 or 90 days, then enter the code and, if the account has one, the main password. The account is deactivated at once and deleted after the date shown. Reactivating the account cancels the deletion; deactivating it again no longer removes the date.

`com.atproto.server.deactivateAccount` with `deleteAfter` now answers `400 InvalidRequest` for every session and token that may deactivate the account, and changes nothing. The message names the settings page. Applications that only want to deactivate must leave the field out.

Deletions scheduled before the upgrade stay scheduled. Nodes can be updated one at a time; an older node still accepts `deleteAfter`, and deactivating on it still removes a saved date, until it is replaced. Scheduling also ends the account's app sessions and app passwords, and a completed move to another PDS removes a scheduled deletion. See [Scheduled deletion](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/data-custody.md#scheduled-deletion).
