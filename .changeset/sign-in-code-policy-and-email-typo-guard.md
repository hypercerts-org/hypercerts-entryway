---
"hypercerts-entryway": minor
---

Add an Admin-configured sign-in code policy, cleaner code entry, and an email typo suggestion. No environment variables are involved and defaults keep today's behavior.

- **Code policy.** On **Clients & Settings** (`/admin/clients`) or through `updateRuntimeSettings`, set `otpLength` (an integer from 4 to 12, default 8) and `otpCharset` (`numeric` or `alphanumeric`, default `numeric`; alphanumeric codes use upper-case `A-Z` and `0-9`). Entryway reads them each time it issues a code, so a change needs no restart, and codes already sent still verify. Values outside these rules are rejected with `InvalidRequest`. A code page shown again after a change uses the new length and characters. Codes shorter than 8 characters are weaker: each code allows 5 attempts. Recovery and account-confirmation codes, and XRPC email proof tokens, stay eight digits.
- **Code entry.** The sign-in code page and the incoming-migration code field follow the policy (cell count, `inputmode`, length limits), drop characters the policy does not allow as people type, and spread a pasted code such as `1234-5678` across the field. The recovery code fields keep their fixed eight-digit codes and only gain the same filtering and paste spreading. Typed letters are matched case-insensitively.
- **Email typo suggestion.** The sign-in email form offers `gmail.com`, `hotmail.com`, `outlook.com`, `yahoo.com` or `icloud.com` when the domain is one edit away (for example `gmial.com`). The person can accept the correction or keep what they typed; Entryway never changes an address on its own. Trusted-client `branding.css` can theme the banner with `--email-typo-bg`, `--email-typo-border` and `--email-typo-foreground`.
