---
"hypercerts-entryway": minor
---

The administrator XRPC API (`/xrpc/org.hypercerts.entryway.admin.*`) is now described by Lexicon schemas in `lexicons/org/hypercerts/entryway/admin/`: every query and procedure with its parameters, input, output and named errors, plus the shared object definitions in `defs.json`. Scripts can use them to validate requests and responses. See [`lexicons/README.md`](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/lexicons/README.md).

Correction: a duplicate or missing administrator or trusted client, removal of the last administrator, and a missing or invalid CSRF token on an administrator XRPC call now answer with their own error names (`AdminAlreadyExists`, `AdminNotFound`, `LastAdminCannotBeRemoved`, `TrustedClientAlreadyExists`, `TrustedClientNotFound`, `InvalidCsrf`). The deployed application previously reported each of them as `RequestFailed`; the HTTP status codes are unchanged.

Incompatible change for scripts and the sample client: five JSON endpoints moved to XRPC methods with Lexicon schemas, and the old paths no longer exist. Update callers:

| Old path                      | New method                                                        |
| ----------------------------- | ----------------------------------------------------------------- |
| `POST /signup/request-code`   | `POST /xrpc/org.hypercerts.entryway.signup.requestCode`           |
| `POST /migration/request`     | `POST /xrpc/org.hypercerts.entryway.migration.requestMigration`   |
| `POST /migration/status`      | `POST /xrpc/org.hypercerts.entryway.migration.getStatus`          |
| `POST /admin/reconcile`       | `POST /xrpc/org.hypercerts.entryway.admin.reconcile`              |
| `POST /admin/scope-reference` | `POST /xrpc/org.hypercerts.entryway.admin.registerScopeReference` |

`getStatus` now answers `404 NotFound` instead of a `null` body when the account has no managed migration. `reconcile` now answers `{"results": [...]}` for a full pass and `{"observation": {...}}` when given a `did`, instead of a bare array or object. Authentication and request bodies are unchanged.
