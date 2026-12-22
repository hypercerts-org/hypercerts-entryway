---
"hypercerts-entryway": minor
---

Reserved handles are now an administrator setting on Clients & Settings (`/admin/clients`) or through `updateRuntimeSettings` with the key `reservedHandles`: up to 500 lowercase labels such as `support`. Unset means `admin` and `auth`; a stored list replaces that default, a blank field returns to it, and an empty array reserves nothing. Nobody can newly take a reserved name under any hosted handle domain at sign-up, in a handle change or in an incoming migration, which answer `409 HandleNotAvailable`. Accounts that already hold or have claimed a reserved handle keep it, imports never apply the list, and a handle on someone's own domain is unaffected. The four hard-coded `entryway.test` names are gone, so add the first name of every service host under a handle domain, such as `entryway` for `entryway.example.org`.
