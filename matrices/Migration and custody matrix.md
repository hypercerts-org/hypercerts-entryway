# Migration and custody matrix

# Migration and custody matrix

## Purpose

Define the requirements for incoming migration, departure, and custody without treating a synthetic fixture or internal transfer as proof of public-tool interoperability. This document serves M2 and M4; it is not an M1 completion criterion.

## Boundary

* Preserve the DID, repository data, referenced blobs, and approved identity authorities.
* The source, target, and Entryway use unmodified supported PDS tools and public endpoints.
* Destination email verification is not proof of control of the incoming DID.
* No operator database edit, private fixture API, hidden recovery key, or PDS fork may stand in for the user journey.

## Acceptance matrix

| ID | Required outcome | Evidence required | Owner |
| -- | -- | -- | -- |
| MI-01 | Comply with public AT Protocol migration/account/DID contracts using unchanged supported PDSs; no selected tool/version prerequisite. | Fresh public-protocol end-to-end run using ordinary authorized credentials; record software versions and commands for reproducibility. | [TECH-681](https://linear.app/hypercerts/issue/TECH-681/implement-the-public-incoming-migration-api) / [TECH-682](https://linear.app/hypercerts/issue/TECH-682/prove-independent-incoming-migration-and-post-move-oauth) |
| MI-02 | Authorize migration through standard protocol proofs and PLC confirmation/signing/publication; source/destination emails may differ; bind the exact source, target, destination identity and operation. | Wrong-owner, wrong-source, wrong-target, and replay rejection tests. | [TECH-681](https://linear.app/hypercerts/issue/TECH-681/implement-the-public-incoming-migration-api) / [TECH-699](https://linear.app/hypercerts/issue/TECH-699/decide-how-email-identities-relate-to-multiple-accounts) |
| MI-03 | Apply approved distinct PDS repository, Entryway hot PLC, operator offline recovery and optional user rotation-key roles; allow user-key addition during migration or other authorized PLC updates. | Approved custody decision and tests for the supported authorities. | [TECH-678](https://linear.app/hypercerts/issue/TECH-678/decide-custody-and-the-standard-tool-migration-contract) |
| MI-04 | Freeze a consistent source snapshot and verify CAR, record, blob, commit, CID, and digest integrity. | Empty, blob-free, blob-bearing, changed, and truncated-data cases. | [TECH-682](https://linear.app/hypercerts/issue/TECH-682/prove-independent-incoming-migration-and-post-move-oauth) |
| MI-05 | Publish and reconcile the exact PLC/identity operation; reserve the target repository key without importing PDS private keys. | Lost-reply, foreign-head, replay, and stale-operation cases. | [TECH-680](https://linear.app/hypercerts/issue/TECH-680/complete-custody-aware-identity-operations) / [TECH-682](https://linear.app/hypercerts/issue/TECH-682/prove-independent-incoming-migration-and-post-move-oauth) |
| MI-06 | Create, import, verify, bind, activate, and observe the target in a safe order; interruptions have an explicit recovery state. | Restart, partial-import, target-conflict, and applied-but-lost-response journeys. | [TECH-682](https://linear.app/hypercerts/issue/TECH-682/prove-independent-incoming-migration-and-post-move-oauth) |
| MI-07 | After migration, discovery, login, OAuth, refresh, and direct PDS writes work at the new PDS; old credentials cannot write. | Independent-client post-move journey and retained-source checks. | [TECH-682](https://linear.app/hypercerts/issue/TECH-682/prove-independent-incoming-migration-and-post-move-oauth) / [TECH-690](https://linear.app/hypercerts/issue/TECH-690/prove-outward-migration-and-custody-release) |
| MI-08 | A user can depart through the public protocol without separate operator approval or email matching; offline/refusing-host exit requires independent authorized rotation authority and available data. | Public outward migration, return, recovery, and refusal cases. | [TECH-678](https://linear.app/hypercerts/issue/TECH-678/decide-custody-and-the-standard-tool-migration-contract) / [TECH-690](https://linear.app/hypercerts/issue/TECH-690/prove-outward-migration-and-custody-release) |
| MI-09 | Fleet placement, drain, retirement, existing ePDS conversion, and backup/restore remain separate operations with their own acceptance. | Named M4/M5 issue evidence; no inference from an inbound migration. | [TECH-687](https://linear.app/hypercerts/issue/TECH-687/add-a-durable-pds-registry-and-placement-eligibility) / [TECH-689](https://linear.app/hypercerts/issue/TECH-689/implement-drain-and-guarded-pds-retirement) / [TECH-692](https://linear.app/hypercerts/issue/TECH-692/exercise-backup-restore-and-signing-key-operations) / [TECH-697](https://linear.app/hypercerts/issue/TECH-697/move-an-existing-epds-deployment-to-entryway) |

## Approved custody and migration decisions — October 7, 2026

Evelyn approved the Rust Entryway approach as the design reference, with the following contract:

* Acceptance is compliance with AT Protocol account, DID/PLC and public XRPC contracts, independent of any selected migration tool/version. Record client/tool versions only when used to reproduce a test.
* Normal migration uses authenticated protocol requests, source PLC email confirmation, authorized signing and publication of the destination DID update. Source and destination emails may differ. Destination email verification establishes the destination login binding; it is not an email-match requirement or a new proprietary DID-ownership mechanism.
* PDS repository signing keys stay private on the PDS and are distinct from PLC rotation/recovery keys. Entryway uses its hot PLC key and an operator-held offline recovery key. Users may supply an optional recovery key during migration or any other authorized PLC operation.
* Following the Rust genesis model, the optional user recovery key precedes the operator offline key, which precedes the Entryway hot key. Existing PDS PLC rotation authority is preserved during adoption under valid PLC key limits; the repository key does not automatically become a PLC rotation key. There is no mandatory total of three keys.
* A valid normal departure can replace former-host authority with destination credentials through the standard PLC flow, without a separate operator approval. Independent departure when the old operator is unavailable/refuses depends on independently held authorized rotation authority and available data. The operator's offline key alone does not grant independence from that operator.
* A whole PDS joining Entryway imports established DID/email associations and updates its authority configuration; it is separate from each user migrating to a new PDS. Preserve [TECH-699](https://linear.app/hypercerts/issue/TECH-699/decide-how-email-identities-relate-to-multiple-accounts)'s multiple-DID email policy.

This is an approved design direction, not a claim of completed migration, key lifecycle or interoperability. M2 implements binding/identity/incoming migration; M4 qualifies outward migration; M5 qualifies key recovery and existing-PDS conversion. Retention/deletion timing and operational procedures remain explicit follow-on work, not a newly chosen policy.

## Imported identity associations

The approved [TECH-699 policy](<https://linear.app/hypercerts/issue/TECH-699>) allows one email to be associated with multiple distinct DIDs when an existing PDS joins Entryway and imports its identity information. Preserve those associations without merging accounts or rejecting an association solely for sharing an email. Subsequent sign-in authenticates the email first, then requires a DID choice when several accounts are associated, and completes the flow for the selected account.

[TECH-697](<https://linear.app/hypercerts/issue/TECH-697>) owns joining/conversion acceptance, with [TECH-679](https://linear.app/hypercerts/issue/TECH-679/preserve-atomic-account-binding-across-database-backends) for atomic bindings and [TECH-683](https://linear.app/hypercerts/issue/TECH-683/complete-epds-consent-and-fresh-login-behaviour) for login. This association import remains distinct from the public account-transfer journey: MI-02 still requires proof of incoming DID authority separately from destination email verification. This decision supplies requirements, not evidence that the importer or chooser is implemented.

## Evidence rules

Record the specification/lexicon references, PDS versions, public endpoints, credential type at each step, protocol authority proof, source/target key holders, command sequence, exact exit, and skipped cases. Record any client/tool version used for reproducibility; selecting a tool is not an acceptance gate. Test evidence must never contain credentials, recovery keys, tokens, or private configuration.

A fixture-only transfer is useful characterization, not acceptance of public migration or independent exit.

Related matrices

* [M1 acceptance matrix](<https://linear.app/hypercerts/document/m1-acceptance-matrix-shared-authority-and-deployment-foundation-196f21e01e71>) — M1 shared authority and deployment foundation
* [ePDS behavior parity matrix](<https://linear.app/hypercerts/document/epds-behavior-parity-matrix-590f5ec6e71b>) — M3 behavior parity
* [PDS, XRPC, and OAuth contract matrix](<https://linear.app/hypercerts/document/pds-xrpc-and-oauth-contract-matrix-7822009bb5e2>) — M5 protocol contracts

These links provide navigation; the matrix remains an M2/M4 migration-and-custody document.