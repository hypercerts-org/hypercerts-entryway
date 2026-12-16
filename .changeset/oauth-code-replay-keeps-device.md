---
"hypercerts-entryway": minor
---

Replaying an OAuth authorization code still fails with `invalid_grant` and revokes the session issued for that code, but no longer signs the browser out. A remembered device that is still fresh can authorize again without a new email code. This follows the stock `@atproto/oauth-provider` 0.29 behavior. See [Login and application authorization](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#login-and-application-authorization).

The consent screen now groups and describes `space:` permissions instead of listing them as unrecognized.

Nodes can be upgraded one at a time: stored authorization requests, tokens, device sessions and authorized clients keep the same format, and no database migration runs. Until every node is upgraded, the node that handles a request decides two things: whether a replayed authorization code also signs the browser out, and whether `space:` permissions are kept (new nodes) or dropped (previous release).
