---
"hypercerts-entryway": minor
---

Add a root `Dockerfile` for the Entryway image. It runs as uid 1000, listens on `PORT` (default `3000`) and takes every setting from variables; `node scripts/generate-secrets.mjs` is included and prints a consistent set of secrets. With PostgreSQL, `/data` is not needed. Allow a stop grace period of 20 seconds or more so a stop finishes cleanly.

Four settings are documents or PEM text that are awkward as variables: the registry keyring, the PDS registry targets, the registry CA bundle and the health contacts. Set each either as content or as a file, never both:

| Content variable | File variable |
|---|---|
| `PDS_REGISTRY_KEYRING` | `PDS_REGISTRY_KEYRING_FILE` |
| `PDS_REGISTRY_TARGETS` | `PDS_REGISTRY_TARGETS_FILE` |
| `PDS_REGISTRY_CA` | `PDS_REGISTRY_CA_FILE` |
| `PDS_HEALTH_CONTACTS` | `PDS_HEALTH_CONTACTS_FILE` |

The image entrypoint writes a content variable to a `0600` file under `/run/entryway`, sets the file variable and unsets the content variable. If both are set, the container prints `<CONTENT> and <FILE> are both set` and exits 1. Outside the image, the file variables keep their meaning: `PDS_REGISTRY_KEYRING_FILE`, `PDS_REGISTRY_TARGETS_FILE`, `PDS_REGISTRY_CA_FILE` and `PDS_HEALTH_CONTACTS_FILE`.
