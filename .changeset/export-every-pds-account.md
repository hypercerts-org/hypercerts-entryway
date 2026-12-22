---
"hypercerts-entryway": minor
---

`scripts/export-pds-accounts.mjs` now exports every account of the PDS, whatever its state: taken-down and pending-deletion accounts are no longer skipped, and `skippedTakedown`, `skippedDeleting` and `skippedInvalid` are gone from the summary. An account without a usable DID, handle, email or timestamp, or without account information, makes the export fail without writing a file, and the failing DIDs and fields are listed; repair them on the PDS and export again. An HTTP export (`--pds-url`) likewise fails and writes nothing when a listing has no `repos` array, a repository has no DID, or the PDS repeats a cursor. See [Onboard an existing stock PDS](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/pds-registry.md#onboard-an-existing-stock-pds).
