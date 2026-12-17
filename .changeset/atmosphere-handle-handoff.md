---
"hypercerts-entryway": minor
---

OAuth clients can now offer "Sign in with Atmosphere" on the Entryway sign-in page by declaring `epds_handle_login_url` in their client metadata. The URL must be an absolute `https:` URL (plain `http:` only for `localhost` and `127.0.0.1`) without credentials; any other value is ignored and the page shows only email sign-in. Entryway sends the browser to that URL with `handle` (what the user typed), `iss` (this Entryway's issuer) and the pushed request's `state` added to the query, keeping the client's other query parameters, so the client can resolve the handle and start a new authorization at the user's own PDS. The hand-off is not offered to standalone `/login` sign-in. No Admin setting or environment variable is involved.
