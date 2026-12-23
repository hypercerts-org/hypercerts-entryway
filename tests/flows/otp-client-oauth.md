# Email OTP and client OAuth

Use this flow specification to verify email one-time password (OTP) sign-in, multi-binding account selection, consent rules, client trust, login hints, and browser OAuth token lifecycle.

## Prerequisites and inputs

Ensure the sandbox is prepared and running, private TLS trust is loaded in the browser runner, and Mailpit is healthy. Run this flow with `./tests/local.sh browser` or as part of `./tests/local.sh fresh`.

Each scenario uses a synthetic email, generated handle, selected managed PDS, client metadata URL, and requested scope. Google and GitHub sign-in are outside this flow.

## Steps and assertions

Execute and verify the OAuth flow in the following order.

1. **Start client authorization.** Initiate authorization with the original pushed authorization request (PAR), client metadata, and requested scope.

2. **Verify email OTP through Better Auth.** Request and verify the email OTP through the real Better Auth public sign-in boundary. Account bindings are not disclosed before verification.

3. **Handle single-account, multi-account, and mailbox switching paths.**
   - Preserve the zero-account and single-account paths.
   - When multiple established bindings exist, require an explicit choice; selection re-reads current bindings and continues only with the chosen DID.
   - Confirm each linked account displays its own `"Continue with this account"` button and status. This email chooser is distinct from the pre-existing device account picker.
   - Before consent is granted, allow returning from consent to the linked-account chooser using the existing verified mailbox to pick another bound DID; the client then shows the last chosen account.
   - To switch mailboxes, choose `"Use another email address"` and verify it with a new code; the original client request, expiry, hints, and code limits stay in effect.
   - Reopening the authorization URL after verification resumes at the consent, account chooser, or signup page without sending another code.

4. **Verify consent, remembered-device expiry, hints, client trust, and silent sign-in.**
   - **App identity:** The consent page always shows the client ID; it shows the client's own name only for a trusted client.
   - **Identity and request retention:** Complete the consent flow when required, and confirm the returned identity equals the intended DID while retaining the original OAuth request.
   - **Stale remembered devices:** A remembered device older than seven days lists its account as `"Sign in with an email code"` instead of one-click consent. Choosing it sends the code to the account's own email without prompting for an address, displays the address masked, and omits both the full address and its local part from the HTML. With a shared email, the chooser remains visible and is limited to the selected DID.
   - **Hint preservation and expired flows:** Both the OAuth `login_hint` and the selected-account hint must still match after restart. Restarting an expired authorization requires renewed proof, showing the sign-in page with a fresh per-flow code budget instead of automatically signing in a remembered hinted account.
   - **Trusted clients and signup consent skip:** Client trust is configured Entryway-wide through `OAUTH_TRUSTED_CLIENTS`. A newly created account skips consent only when a trusted client's metadata opts in with `epds_skip_consent_on_signup`. In the sandbox, the primary and secondary clients are trusted; the secondary client and an additional untrusted client opt in, while the primary client does not. A returning account signing in with a code always sees consent, even for a previously approved client.
   - **Login hints and automatic code limits:** `tests/browser/hinted-code-limit.spec.mjs` verifies that a handle `login_hint` sends at most two automatic codes before falling back to the email form. An OAuth client may also start email-first sign-in with `login_hint=<email>` on the authorize redirect; a handle or DID hint from the pushed request takes precedence, and an invalid email falls back to the sign-in page without sending mail.
   - **Silent sign-in (`prompt=none`):** Signs in a remembered, approved account silently, returns `consent_required` for a client that was never approved, returns `login_required` without a hint, and is refused for an untrusted public client.
   - **Decision-table coverage:** `tests/browser/browser.spec.mjs` and `tests/browser/consent-map.spec.mjs` cover returning-account consent, trusted signup consent skip, email `login_hint` sign-on, and consent without a code. `src/features/oauth-authorization/consent-skip.test.mjs` and `src/features/oauth-authorization/authorization-routes.test.mjs` hold the full decision tables.

5. **Exercise issued credentials.** Use the resulting OAuth credentials for a real PDS write and token refresh.

6. **Verify denied and revoked paths.** Check denied and revoked credential behavior in the accompanying [account and device lifecycle flow](account-device-lifecycle.md).

## Source cases and fixture notes

Browser assertions live in the following Playwright specs:

- `tests/browser/browser.spec.mjs`
- `tests/browser/experience-browser.spec.mjs`
- `tests/browser/account-chooser.spec.mjs`
- `tests/browser/consent-map.spec.mjs`
- `tests/browser/hinted-code-limit.spec.mjs`
- `tests/browser/oauth-remembered-device.spec.mjs`
- `tests/browser/oauth-sign-in-hints.spec.mjs`
- `tests/browser/oauth-atmosphere-handoff.spec.mjs`
- `tests/browser/browser-oauth.spec.mjs`
- `tests/browser/oauth-lifecycle.spec.mjs`

Unit decision tables live in `src/features/oauth-authorization/consent-skip.test.mjs` and `src/features/oauth-authorization/authorization-routes.test.mjs`.

Keep the following fixture boundaries in mind when interpreting results:

- **Mailbox access:** Newer cases read sign-in codes from visible Mailpit messages, while browser cases read delivered codes through the private Mailpit API. Do not treat every imported case as an end-to-end SMTP proof.
- **Shared-email fixtures:** Account chooser and remembered-device cases create a second real PDS account for a sandbox-only shared-email fixture through the reviewed account authority helper. This does not test joining-PDS association import.
- **Database aging:** Remembered-device cases age one account's device row directly in the database. Experience cases age the stored verification or authorization flow to exercise expiry, then check the expired code or expired flow alongside a usable replacement.

## Repeat strategy

Run `./tests/local.sh fresh` for isolated state. Ordinary browser identities use run-specific names where implemented; repeating a persistent run does not provide a clean baseline. Reports and screenshots are written to the selected artifact directory.
