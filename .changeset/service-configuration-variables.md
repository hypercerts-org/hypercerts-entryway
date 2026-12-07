---
"hypercerts-entryway": minor
---

Start Entryway with variables instead of a configuration file. Every required
service setting now has a variable, and a set variable overrides the same key
in the file. `SERVICE_CONFIG_PATH` is optional and has no default path: without
it, every setting comes from variables.

Generate a consistent set with `node scripts/generate-secrets.mjs`. It prints the
variables on stdout and the PLC recovery private key on stderr; store that key
offline and never set it on the service.

| Variable                 | Required | Example                                                                  |
| ------------------------ | -------- | ------------------------------------------------------------------------ |
| `OAUTH_ISSUER_URL`       | yes      | `https://entryway.example.org` (never change it after the first account) |
| `SERVICE_DID`            | yes      | `did:web:entryway.example.org`                                           |
| `OAUTH_CLIENT_URL`       | yes      | `https://app.example.org`                                                |
| `SERVICE_HANDLE_DOMAINS` | yes      | `.users.example.org` (comma-separated)                                   |
| `PLC_DIRECTORY_URL`      | yes      | `https://plc.directory`                                                  |
| `JWT_SIGNING_KEY_JWK`    | yes      | one-line secp256k1 JWK from the generator                                |
| `JWT_PUBLIC_KEY_HEX`     | yes      | from the generator                                                       |
| `PLC_ROTATION_KEY_HEX`   | yes      | from the generator                                                       |
| `PLC_ROTATION_KEY_DID`   | yes      | from the generator                                                       |
| `PLC_RECOVERY_KEY_DID`   | yes      | from the generator                                                       |
| `OAUTH_DPOP_SECRET`      | yes      | from the generator                                                       |
| `BETTER_AUTH_SECRET`     | yes      | from the generator                                                       |
| `ADMIN_PASSWORD`         | yes      | from the generator; also the content of the CLI `--auth-file`            |
| `INVITE_CODE_REQUIRED`   | no       | `true` or `false` (default `false`)                                      |

A missing or empty required variable, a `JWT_SIGNING_KEY_JWK` that is not a JSON
object, or an `INVITE_CODE_REQUIRED` other than `true` or `false` stops startup
with `InvalidServiceConfiguration`. The message names the variable and never
includes its value. An empty `ADMIN_PASSWORD` still stops startup with
`InvalidAdministratorConfiguration`. `OAUTH_ISSUER_URL` must use `https`. A file
that cannot be read, or is not a JSON object, fails with
`InvalidServiceConfiguration` as well.
