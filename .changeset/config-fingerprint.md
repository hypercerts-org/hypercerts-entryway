---
"hypercerts-entryway": minor
---

`GET /_ready` now reports what the answering process loaded at start in a new `fingerprint` object, in both phases: `digest`, `application` (`version`, and `revision`, the 40-character source commit baked into the image as `ENTRYWAY_REVISION` or else `RAILWAY_GIT_COMMIT_SHA`), `schema` (`backend`, `identity`, `migrations`, `head`), `authority` (`bootstrap` or `registry-serving`, the application this process mounted), `keyring` (`activeKeyId`, the sorted `keyIds` it loaded, and `keyChecks` with one check value per key), `verifier` (`digest`, `targetsDigest`, `caDigest`, `origins`), `signing` (`issuer`, `serviceDid`, `jwtPublicKeyHex`, `plcRotationKeyDid`, `plcRecoveryKeyDid`), `secrets` (`dpop`, `session`), `clients.trustedDigest` and `healthContacts.digest`.

Nodes that report the same `fingerprint.digest` loaded the same values for these inputs. The digest does not cover other settings, such as `ADMIN_PASSWORD`, the private signing keys, SMTP, `SERVICE_HANDLE_DOMAINS`, `PLC_DIRECTORY_URL` or the tuning variables.

The object holds identifiers, SHA-256 digests and check values only: no key material, address list, CA content, client URL or e-mail address. `secrets.dpop` and `secrets.session` are 12-character check values of `OAUTH_DPOP_SECRET` and `BETTER_AUTH_SECRET`, so that nodes with different secrets are visible: the first 12 hex characters of an HMAC-SHA-256 keyed by the secret over a fixed label. They are not the secrets and not a value Entryway uses for anything else. A check value is published only for a secret of 64 hexadecimal characters with at least 10 distinct characters, as `scripts/generate-secrets.mjs` produces; for any other secret the field is `null`, nothing derived from the secret is published, and the fingerprint cannot show whether nodes agree on it. No startup rule changes: a deployment with a secret in another format starts as before.

`keyring.keyChecks` holds, for each loaded registry key, the first 12 hex characters of an HMAC-SHA-256 keyed by that key over a fixed label that includes the key ID. Two nodes that hold the same key ID with different key bytes report different values; equal `keyIds` alone do not show that. `healthContacts.digest` is a plain SHA-256 of the contact list: it shows a difference between nodes, and someone who can read it could confirm a guessed list, so it stays behind `ADMIN_PASSWORD` like the rest. `clients.trustedDigest` covers the trusted-client list as resolved, including the default built from `OAUTH_CLIENT_URL`.

`/_ready` also reports `authorityPhase`, the shared phase and generation read from the database. A node whose `fingerprint.authority` differs from `authorityPhase.phase` started before activation and needs a restart.

The `entryway.started` log line carries the same `fingerprint` object. `/_readyz` and `/_health` are unchanged, and `/_ready` still requires `ADMIN_PASSWORD`.
