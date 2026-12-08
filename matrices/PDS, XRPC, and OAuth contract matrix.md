# PDS, XRPC, and OAuth contract matrix

# PDS, XRPC, and OAuth contract matrix

## Purpose

Define the protocol contracts Entryway must meet while preserving an unchanged reference PDS. This is an M5 acceptance document, not an M1 completion criterion.

## Boundary

* Reference PDS profile: @atproto/pds 0.5.36.
* Entryway is the account and authorization authority. Assigned PDSs own repositories, blobs, repository keys, and data writes.
* Entryway must use documented PDS hooks and XRPC contracts; it must not proxy ordinary application data writes or patch PDS behavior.

## Acceptance matrix

| ID | Required outcome | Evidence required | Owner |
| -- | -- | -- | -- |
| XR-01 | DID documents, protected-resource metadata, and issuer discovery identify the assigned PDS and Entryway correctly. | Discovery and direct-PDS read/write journeys. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-02 | PDS-to-Entryway configuration, service credentials, and callback credentials are complete, paired, and rejected safely when invalid. | Valid, missing, mismatched, and cross-PDS configuration tests. | [TECH-677](https://linear.app/hypercerts/issue/TECH-677/establish-the-database-and-shared-operation-foundation) / [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-03 | Access, refresh, and delegated service credentials validate issuer, audience, proof, scope, time, replay, and account status. | Positive, malformed, replay, wrong-audience, and revoked-account cases. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-04 | Direct and forwarded XRPC methods preserve pinned Lexicon request, response, credential, error, and side-effect contracts. | Per-method schema and negative tests; route presence is insufficient. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-05 | PDS-local repository, blob, sync, identity-resolution, and OAuth-resource operations remain PDS-owned and work through the supported authorization path. | Repository, blob, sync, handle, and account-status journeys. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-06 | Provisioning, identity changes, lifecycle callbacks, and PLC operations are durable, scoped to the assigned account/PDS, and reconcile uncertain responses safely. | Crash, retry, lost-response, cross-PDS, and stale-operation tests. | [TECH-680](https://linear.app/hypercerts/issue/TECH-680/complete-custody-aware-identity-operations) / [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) |
| XR-07 | OAuth clients meet discovery, PAR, PKCE, DPoP, scope, redirect, CORS, nonce, replay, and lifecycle requirements. | Public and confidential client journeys plus hostile-input tests. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) / [TECH-684](https://linear.app/hypercerts/issue/TECH-684/expose-device-browser-session-and-grant-lifecycle-apis) |
| XR-08 | Moderation, outage, key rotation, proxy trust, diagnostics, and rate controls have explicit behavior and evidence. | Applied-state, outage, rotation, trusted-proxy, and safe-observability tests. | [TECH-691](https://linear.app/hypercerts/issue/TECH-691/close-the-complete-xrpc-and-oauth-contract-matrix) / [TECH-692](https://linear.app/hypercerts/issue/TECH-692/exercise-backup-restore-and-signing-key-operations) / [TECH-693](https://linear.app/hypercerts/issue/TECH-693/complete-readiness-failover-diagnostics-and-abuse-controls) |

## Non-negotiable rules

* A request body never establishes the acting DID.
* PDS credentials and callbacks cannot cross PDS assignment boundaries.
* DPoP proof is bound to the actual public resource request.
* Unknown scope references and malformed credentials fail closed.
* A passing wrapper or focused route test does not close the complete protocol matrix.

## Approved migration credential boundary

Apply [TECH-678](<https://linear.app/hypercerts/issue/TECH-678>): use public AT Protocol account/DID/PLC authorization; no particular migration tool/version selection. Verify endpoint-specific credentials, PLC confirmation purpose/expiry/replay, authorized signature and publication. Source and destination emails may differ; destination email proof supplies login binding and cannot replace required protocol authorization.

PDS repository signing, Entryway hot PLC signing, operator offline recovery and optional user recovery keys are distinct roles. Support user-key addition during migration or other authorized PLC operations and valid destination authority replacement during departure, without separate operator approval. Preserve unchanged reference PDS behavior; Rust-only adoption/session extensions are not part of this contract. [TECH-680](https://linear.app/hypercerts/issue/TECH-680/complete-custody-aware-identity-operations)/681/690/691 own implementation and conformance; [TECH-692](https://linear.app/hypercerts/issue/TECH-692/exercise-backup-restore-and-signing-key-operations) owns operational key recovery. See the [migration/custody matrix](<https://linear.app/hypercerts/document/migration-and-custody-matrix-b0c0d263da7c>).

## Approved operator and onboarding boundary

[TECH-698](<https://linear.app/hypercerts/issue/TECH-698>) requires PDS configuration supplied by the Entryway operator to be applied before effective association. Tooling verifies the PDS identity, protected-resource issuer configuration and callback authorization; invalid/missing pairing stays unassociated and ineligible. Apply only supported unchanged-reference-PDS hooks; Rust's separate add/check and adoption staging are reference processes, not proof of an enforced gate.

Replicas share one issuer/authority. Other organizations can deploy isolated Entryways, with no federation, shared login/custody or automatic cross-Entryway failover. Public protocol discovery and account migration remain supported requirements. Whole-authority outage interrupts Entryway-dependent operations; independently validated PDS-local requests may continue within credential validity and endpoint-specific limits, to be qualified in [TECH-693](https://linear.app/hypercerts/issue/TECH-693/complete-readiness-failover-diagnostics-and-abuse-controls).

[TECH-547](https://linear.app/hypercerts/issue/TECH-547/lightweight-email-did-mapping-service) is superseded documentation only. Its external email router and mapping synchronization are not part of this matrix or a deferred delivery requirement.

## Deferred material

Full backup/restore, signing-key procedures, operational fault qualification, and ePDS deployment conversion are owned by their M5 issues. Migration custody and public-tool interoperability are maintained separately.

Related matrices

* [M1 acceptance matrix](<https://linear.app/hypercerts/document/m1-acceptance-matrix-shared-authority-and-deployment-foundation-196f21e01e71>) — M1 shared authority and deployment foundation
* [ePDS behavior parity matrix](<https://linear.app/hypercerts/document/epds-behavior-parity-matrix-590f5ec6e71b>) — M3 behavior parity
* [Migration and custody matrix](<https://linear.app/hypercerts/document/migration-and-custody-matrix-b0c0d263da7c>) — M2/M4 migration and custody

These links provide navigation; the matrix remains an M5 protocol-contract document.