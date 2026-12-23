---
"hypercerts-entryway": minor
---

The sign-in, code, handle, consent and email screens now follow the ePDS layout: a light card with one primary action, "Enter your code" with one code box per digit, a "Choose your handle" page, and a consent page that lists permissions in plain words. People who use the service see it as **Certified**; "Entryway" remains on Admin screens, in operator mail and logs.

**Coordinated cutover.** Replace every node in one maintenance window; do not roll one node at a time. A page served by a new node posts a freshly remembered account to `/auth/remembered-login`, and an unverified browser to `/auth/another-account` and `/auth/choose`. The previous release refuses all three, so a person in the middle of signing in through mixed nodes gets an error and must start again. See [Cut over for another reason](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#cut-over-for-another-reason) and [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes).

What changes for people:

- `/oauth/authorize` on a device with remembered accounts shows those accounts first. Choosing one signs in without a code when the session is fresh, and skips the consent page only when the client already holds every requested scope and the provider's existing approval policy allows it. Untrusted public clients, `prompt=consent` and new scopes still show consent.
- The code page shows a masked address (`al***@example.com`). "Send a new code" and "Use a different email" sit side by side; "Recover with backup email" follows.
- An application's own name and logo appear on the sign-in page, the consent page and the code email only when the application is a trusted client. Otherwise the sign-in page shows its client ID host and the consent page calls it "An application". The consent page always prints the full client ID as the application's address, for trusted applications too.
- Once both terms links are set (below), the email form ends with "By signing in, you agree to Certified's Terms of Use and Privacy Policy", and the account chooser and the consent page carry short "Terms" and "Privacy" links. The code page, the handle page and notices carry none.

What changes for applications:

- A trusted client's `branding.css` now applies on top of the sign-in styles. Before, the page's content security policy made browsers drop every other style on a page that had one, so check your branded sign-in page after upgrading.
- An authorization whose permission sets and space declarations together exceed 64 KiB is refused with `invalid_scope`, because the consent page could not show all of it.

What changes in email:

- Sign-in mail is titled "Your Certified sign-in code" and shows the code alone near the top. Account-proof mail keeps the sentence `Your confirmation token is <token>.`
- A bare `MAIL_FROM` address is sent as `Certified <address>`. A display name you configured is kept. A trusted client's name becomes the sender only when that client supplies its own HTML template.
- Each delivery carries a fresh `X-Entity-Ref-ID`, so a mail provider does not thread a resent code under the earlier one. The Resend webhook still compares the `MAIL_FROM` mailbox.

What to do after upgrading (all on **Clients & Settings**, `/admin/clients`):

1. **Terms of service and privacy policy.** Enter both https addresses under **Terms & Privacy Policy** and save. The two are runtime settings `termsOfServiceUrl` and `privacyPolicyUrl` (also through `updateRuntimeSettings`): https, no user name or password, at most 2048 characters each. With only one set, it is saved, the page says the line is hidden, and sign-in pages show nothing. A blank field removes that link.
2. **Code length.** To match ePDS, set **Code length** to 6 under **Sign-in Code Policy** (default 8). Codes already sent stay valid.
3. **Sender name.** If `MAIL_FROM` is a bare address and you want another name, add a display name (`Your Name <address>`); otherwise mail arrives from `Certified`.
