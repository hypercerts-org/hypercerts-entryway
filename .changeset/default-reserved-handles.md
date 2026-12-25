---
"hypercerts-entryway": patch
---

Expand the built-in default `reservedHandles` list (applied when no custom list is saved in **Clients & Settings** or via `updateRuntimeSettings`) from `admin` and `auth` to 26 common infrastructure, mail, and service labels: `admin`, `api`, `app`, `auth`, `autoconfig`, `autodiscover`, `bounce`, `dns`, `entryway`, `ftp`, `imap`, `login`, `mail`, `mx1`, `mx2`, `ns1`, `ns2`, `oauth`, `pds`, `pop`, `send`, `smtp`, `status`, `support`, `www`, and `xrpc`.

Deployments that already saved a custom `reservedHandles` list (including `[]`) keep their stored list unchanged. Existing accounts and accounts imported from an existing PDS keep their handles. Operators setting up a new deployment should review `reservedHandles` on `/admin/clients` before enabling placement, and reserve any additional explicit DNS or service labels before creating those DNS records; see [Reserved handles](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/architecture.md#reserved-handles) and [First run to a serving registry](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#first-run-to-a-serving-registry).
