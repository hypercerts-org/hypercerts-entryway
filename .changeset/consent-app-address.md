---
"hypercerts-entryway": patch
---

The consent page now always shows an application's address (its full client ID) and shows the name the application gives itself only when the client is trusted. Before, any application could present itself under any name. To show an application's name, add its client metadata URL to `OAUTH_TRUSTED_CLIENTS` or on Clients & Settings (`/admin/clients`). Trust also lets the application brand its sign-in pages and emails and, if it asks to, skip consent for new accounts, so add only applications you have checked.
