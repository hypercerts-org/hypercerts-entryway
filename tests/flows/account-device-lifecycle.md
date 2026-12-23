# Account and device lifecycle

Use this flow specification to verify account settings, email verification gates, multi-binding account selection, remembered OAuth devices, and session and grant controls.

## Prerequisites and inputs

Run the browser lifecycle suite with `./tests/local.sh browser` against a running sandbox with mailbox access and the trusted browser runner. Run cases serially so tests do not mutate shared state concurrently.

Each scenario creates its own dedicated synthetic accounts, browser sessions, device memberships, and OAuth clients and grants.

## Behavioral assertions

The lifecycle suite verifies identity isolation, email uniqueness, confirmation gates, and distinct revocation boundaries.

### Account selection and shared emails

- Account settings always refer to the expected DID, verification gates protect sensitive changes, and account selection never binds the wrong identity.
- For a verified identity with multiple bindings, `/account` requires an explicit DID choice, and every action and proof stays pinned to that DID.
- Duplicate, conflicting, foreign, and revoked selectors are rejected without falling back to a sibling account.
- Opening two selected-DID browser tabs keeps their actions isolated from one another.
- A shared email never selects an account during password sign-in, standard password reset (no mail is sent), or signup (`AccountExists`). Only the verified-email chooser selects among shared accounts.

### Email uniqueness and sharing boundaries

- Ordinary email changes, backup recovery, and administrator repair reject any normalized destination address already claimed as another DID's primary email.
- Moving an existing shared account to an unused address preserves sibling claims and bindings. Authorized migration and import remain the explicit exception that allows shared-email bindings.

### Session freshness and confirmation gates

- Remembered OAuth device authentication expires after seven days. Stale selected-DID account requests return to visible email sign-in.
- Sensitive account-console actions enforce a separate 10-minute Better Auth session check (`tests/browser/account-confirm.spec.mjs`):
  - Opening a protected settings page with an older session displays `"Confirm it's you"`, accepts a Mailpit code, and returns to the page's form.
  - A gated change submitted after the 10-minute window is not applied; the user confirms and submits the change again.
  - Sessions signed in or confirmed within 10 minutes are not prompted, and `noRecentLogin` actions never prompt.
  - A confirmation code works once and only for the session that requested it. Five wrong guesses spend the code until the user requests a new one.
  - Revoking an app password, changing the handle, and starting account deletion never ask a stale session to confirm. Changing a password does not ask for a current password.
- Each protected settings page identifies the selected handle and DID.
- A stale or revoked binding returns to account selection, where the user selects a current identity or signs in again before retrying.

### Distinct revocation effects

Logout and browser-session revocation, forgetting a device-account membership, and revoking an application grant each have distinct effects:

- **Ending a browser session:** Applies to the signed-in browser identity, including its selected DIDs. It leaves remembered OAuth device memberships and application grants intact, and does not necessarily revoke OAuth refresh credentials.
- **Forgetting a device:** Removes only the selected DID from that device. An authorization code published before device-forget remains redeemable until it expires; the pinned provider sets its authorization inactivity timeout to five minutes.
- **Revoking an application grant:** Removes that client's grant and refresh families for the selected DID while leaving other clients and DIDs intact. Grant revocation also fences redemption of an earlier authorization code.
- **Atomic lookup and visibility:** OAuth session removal looks up and removes the selected DID's session atomically. Changes are visible across nodes sharing the authority database.
- **Existing access tokens:** Already-issued access tokens can remain usable until expiration.

## Source test files

Inspect the following browser specs and contract tests for exact assertions:

- `tests/browser/account-console.spec.mjs`
- `tests/browser/account-confirm.spec.mjs`
- `tests/browser/experience-browser.spec.mjs`
- `tests/browser/oauth-lifecycle.spec.mjs`
- `tests/browser/shared-email-lookups.spec.mjs`
- `tests/contracts/account-security.test.mjs`
- `tests/contracts/account-schema.test.mjs`

Additional assertions live in accompanying contract suites under `tests/contracts/`.

## Repeat strategy

Use a fresh isolated project for acceptance runs. Keep independent client accounts and avoid parallel state mutations. Run the resilience suite only after these lifecycle cases finish because resilience interrupts shared services.

## Account actions and recovery

Each account-settings form displays or carries the selected DID and requires the browser's CSRF token. A rejected or stale binding returns to account selection, where you choose an account that remains linked or sign in to its current mailbox. Never assume a failed action completed.

The following table summarizes the required proof, expected outcome, and recovery step for each account action.

| Action                             | Proof and outcome                                                                                                                                                                                                                              | Common refusal and next step                                                                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handle                             | Current selected account and device proof; publishes the handle change.                                                                                                                                                                        | An unavailable or invalid handle leaves the old handle; choose another. An uncertain server outcome requires operator recovery.                                                       |
| Primary email                      | Verify the current mailbox, then the new mailbox; completion moves this DID's binding and requires signing in with the new address.                                                                                                            | An occupied address or an invalid or expired code leaves the change incomplete; choose an unused address or start a new proof.                                                        |
| Recovery email                     | Recent browser proof and a separate code sent to the recovery mailbox; confirmation adds it, and removal deletes its recovery claim.                                                                                                           | An unavailable address or an invalid or expired code leaves no verified recovery address; retry with an eligible address and a new code.                                              |
| Account password                   | Recent browser proof; setting or removing it ends sessions and removes app passwords for this DID.                                                                                                                                             | A stale session prompts for an email code; return to the password page and submit again.                                                                                              |
| App passwords                      | Creation requires recent browser proof and shows the secret once; revocation removes the named credential without reconfirmation.                                                                                                              | Creating a credential from a stale session prompts for confirmation; a changed binding returns to account selection. Create a new credential after signing in to the current mailbox. |
| Status                             | Recent browser proof; deactivation pauses writes and connected access, and reactivation restores writes.                                                                                                                                       | A stale session needs confirmation; resolve an unfinished migration or uncertain operation before retrying.                                                                           |
| Sessions, devices, and apps        | The selected DID scopes legacy and OAuth sessions, device membership, and grants; ending a browser session affects the signed-in identity.                                                                                                     | A missing session, device, or grant is reported as not found; refresh settings before choosing another.                                                                               |
| Deletion and unfinished-move links | Open the selected account's lifecycle operation, immediate or scheduled for 7, 30 or 90 days, and follow its own proof and confirmation steps; account settings only resume an already saved data server move and never start or redirect one. | Expired proof requires a new code. An uncertain external result requires operator recovery before continuing.                                                                         |
