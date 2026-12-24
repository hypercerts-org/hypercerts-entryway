# Implementation assessment

This assessment summarizes Entryway's implemented architectural foundations and records current functional, protocol, and operational limits.

## Implemented foundations

Entryway builds on three implemented core boundaries:

- **Database authority.** Asynchronous Drizzle operations, fresh SQLite and PostgreSQL schemas, and a shared physical transaction protect account claims, Better Auth identity, and revocation. Single-node deployments accept either backend; multi-node deployments require PostgreSQL. For details, see [Database configuration and contracts](database.md).
- **Shared operations.** Durable admissions, execution fences, mail claims, and operator-verified recovery coordinate account and host mutations. Uncertain external work retains admission until old-dispatch isolation, upstream completion, and operation-specific observation establish a safe continuation. For details, see [Shared account operation ownership and recovery](shared-operations.md).
- **Deployment lifecycle.** Database-aware readiness, bounded request and worker shutdown, and one- and two-process profile checks run behind one canonical issuer. Request balancing does not replicate PDS data. For details, see [Deployment lifecycle](deployment-profiles.md).

Repeatable regression gates are documented in [Testing Entryway](testing.md). Passing a local scenario verifies its tested behavior, not every release requirement or production configuration.

## Known limits

The following limits describe open defects, incomplete product coverage, and operational boundaries across the current codebase.

### Operator onboarding and host registry

The registry is the sole host source, and the onboarding order requires operator-supplied PDS configuration, PDS restart, live identity and outbound callback verification, and then effective association. Staging, checks, attestation, association, lifecycle transitions, successor revisions, host-reference decoding, retirement-blocker reporting, host drain orchestration, retention release, and credential rotation are implemented. For runbooks, see [PDS registry operations](pds-registry.md) and [Drain and retire a host](pds-registry.md#drain-and-retire-a-host).

Current registry limits:

- **Undecoded product tables.** Reference proof checks fail closed on undecoded product tables, such as incoming arrivals and external imports.
- **Existing-PDS conversion.** Whole-PDS conversion qualification remains unfinished.
- **Host identity reuse.** Entryway cannot detect a different backend placed behind the same URLs with the same DID and admin password.
- **Signup host selection.** The signup form offers no choice, but XRPC `createAccount` and the migration methods accept a caller-supplied `pdsId` for any eligible host; restricting it to trusted clients is not implemented.
- **Inbound callback verification.** Stock PDS endpoints do not generate an observed inbound callback during onboarding (`inbound: "unproven"`).
- **Isolated deployments.** Separate organizations run isolated Entryways without inter-Entryway federation or an email-discovery router, while preserving standard ATProto discovery and public migration compatibility.

### Shared-authority outages

Replicas share one canonical issuer and authority database. A full Entryway or authority-database outage disrupts login, token refresh, signup, and delegated account operations. Already-issued tokens permit only PDS-local operations that still pass required checks before expiry. For outage boundaries, see [Shared-authority outages](deployment-profiles.md#shared-authority-outages).

### Multiple accounts per email

Accounts can share a primary email after migration or import, and one verified Better Auth user can bind multiple DIDs. Access always requires an explicit per-account binding; matching an email never grants access. Ordinary email changes, backup recovery, and administrator repairs reject any email already claimed by another DID, while moving an account to an unused email leaves sibling accounts unchanged.

After OTP verification, a user bound to several accounts selects an account through a chooser that re-reads live bindings before continuing. Importing a PDS binds its accounts' confirmed emails to browser login (see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds)).

Email-level session revocation remains conservative for a shared user, while OAuth grants and account data stay DID-scoped. For full rules, see [Account identity and ownership](data-custody.md#account-identity-and-ownership).

### Moderation interoperability

The raw interoperability profile passes: Entryway serves `com.atproto.admin.updateSubjectStatus` and `getSubjectStatus` for accounts (see [Account takedown](data-custody.md#account-takedown)) and forwards those of [records and blobs](data-custody.md#takedown-of-a-record-or-a-blob) to the PDS.

### Credential lifetime defect

`src/pds/access-token.ts` and the managed migration signer in `src/features/pds-migration/move-between-pds.mjs` call `.setIssuedAt()` and `.setExpirationTime("60s")` separately. Crossing a second boundary between those calls can produce `exp - iat = 61`, violating the strict 60-second lifetime bound. Both claims must use a single time sample; this defect remains open.

### Migration and custody

Managed account moves record repeatable transfer history in `migration:history`, support retained-host return, and permit multiple completed workflows per DID in `migration_workflow`.

Remaining migration and custody limits:

- **Public migration qualification.** Independent third-party public migration tool qualification remains incomplete, and the external import helper still relies on private synthetic fixture APIs and assumed keys. Selecting a specific tool or version is not a gate; standard PLC authorization permits individual migration across different source and destination emails, while destination email proof establishes only login binding.
- **Whole-PDS joining.** Joining an existing stock PDS with its accounts and existing rotation keys is implemented; see [Onboard an existing stock PDS](pds-registry.md#onboard-an-existing-stock-pds) for its limits.
- **Key operations and backup scope.** Backup, isolated restore, `"trust"` successor key rotation, PLC rotation tooling, and rollback procedures are documented in [Backup, restore, signing keys, and rollback](backup-and-recovery.md). Stock PDS `0.4.7001` accepts a single JWT verification key (no zero-downtime JWT overlap), an operator offline key alone cannot guarantee exit from a refusing operator, and PLC control never restores unavailable repository or blob copies. For custody rules, see [Custody boundaries](data-custody.md#custody-boundaries).
- **Forward-only schema migrations.** Drizzle migrations advance forward only; rolling back across a schema migration requires restoring a pre-deploy database backup into isolated storage.

### Product and TypeScript coverage

Complete ePDS consent and freshness parity, full XRPC adapter coverage, and production email delivery across the XRPC surface remain unfinished. Preserved `.mjs` files remain outside strict TypeScript coverage.

### Production operations

Local checks do not qualify full disaster recovery, throughput limits, zero-downtime key overlap, or exhaustive fault and abuse handling. Operator recovery attestations are trusted assertions rather than machine proof, and SMTP delivery uncertainty can produce duplicate email. For recovery requirements, see [Supported operator recovery](shared-operations.md#supported-operator-recovery).

## Preserved protocol contracts

Existing password APIs, app-password APIs, and email proofs remain active protocol behavior. The reference PDS and upstream OAuth provider implementations remain unchanged.
