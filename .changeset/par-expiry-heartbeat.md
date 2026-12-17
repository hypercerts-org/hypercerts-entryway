---
"hypercerts-entryway": minor
---

An open email-code page in an OAuth sign-in now checks every 60 seconds, while
its tab is visible, that the client's pushed authorization request is still
alive, and each check renews the request's five-minute inactivity window. When
the request or the 15-minute sign-in has expired, the page hides "Send a new
code" and offers "Start over", which returns the user to the `redirect_uri` from
the client's pushed authorization request with `error=access_denied`,
`error_description=Sign-in session expired`, `iss` and `state`, instead of
stranding them on an Entryway error page. Code verification, resending,
changing the email, account creation and the other authorization-flow pages
leave the same way when their request has expired, including when the provider
itself reports the expiry. The provider's other refusals (already authorized,
another client, another device) are unchanged and still return the provider's
own `access_denied` description.

Two routes are new. `GET /auth/ping?flow=<id>` answers `{"ok":true}` or
`{"ok":false,"reason":"par_expired" | "flow_expired" | "no_par" | "transient"}`
with `Cache-Control: no-store`. It never renews or rotates the device session
and never sets a cookie, and it does not extend a code's expiry, the 15-minute
sign-in limit or a sign-in session. Its only side effects are renewing the
pushed request and the provider's own cleanup of a broken device cookie pair or
a dead request. A failure it cannot classify answers `transient` with status 503
and logs `par.ping-failed` with a stable error code. `POST /auth/abort` (the
"Start over" form, with the flow's CSRF token) ends the flow, removes the pushed
request and leaves for the client; if the request cannot be removed it answers
500 and logs `par.retire-failed` instead of telling the client the sign-in
ended. The code page's content security policy now includes
`connect-src 'self'` for the heartbeat. No Admin setting, environment variable
or schema migration is involved, and nodes of the previous release can serve
alongside this one.
