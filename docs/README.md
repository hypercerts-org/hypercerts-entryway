# Project design and operational documentation

These documents describe Entryway's architecture, domain contracts, operations, implementation limits, and release workflow. The repository is self-contained: public design and source references do not require a sibling checkout. For repeatable verification plans, see the [test-plan index](../tests/plans/README.md).

The following table lists each repository document, its primary audience, and what it covers:

| Document | Audience | Contents |
| --- | --- | --- |
| [Architecture](architecture.md) | Contributors and architects | System overview, vertical feature ownership, three port boundaries, source layout, login sequence, and fleet lifecycle |
| [Terminology](glossary.md) | All readers | Shared vocabulary and AT Protocol references |
| [Data model and custody](data-custody.md) | Contributors and operators | DID-based account model, provider boundaries, key custody, transfer cases, and observed test migration order |
| [Shared operations](shared-operations.md) | Contributors and operators | Durable operation admissions, attempt fences, integrated account and PDS workflows, operator-verified recovery, and mail ordering |
| [Public incoming migration](incoming-migration.md) | Contributors and operators | Client-driven arrival, PLC handoff, early cutover, credentials, and recovery design |
| [Database configuration](database.md) | Operators and contributors | Drizzle adapters, backend and deployment selection, fresh schemas, transactions, and database profile checks |
| [PDS registry operations](pds-registry.md) | Operators | Staging, verifier policies, empty-stock association, authority activation, host health, incident notices, successor revisions, host draining and retirement, and keyring rotation |
| [Deployment](deployment.md) | Operators | Container image, environment variables, PostgreSQL setup, local Docker (single and multiple nodes) and Railway deployment, first run, and schema reset |
| [Backup, restore, signing keys, and rollback](backup-and-recovery.md) | Operators | Backup manifest, SQLite/PostgreSQL/multi-node restore into isolated storage, staged vs stock arrival reconciliation, signing-key rotation and recovery, and release rollback |
| [Deployment lifecycle](deployment-profiles.md) | Operators and contributors | Bounded readiness and draining, CORS ingress and multi-node balancing, SMTP configuration, and three-profile verification |
| [Testing](testing.md) | Contributors and operators | Local Atmosphere in a Box commands, repeatable flows, reference PDS bumps, and verification limits |
| [Implementation assessment](implementation-assessment.md) | Contributors and operators | Source-grounded database, coordination, resilience, and known limits |
| [Reuse assessment](reuse-assessment.md) | Contributors | Reusable code, required implementation, import lineage, and investigation findings |
| [Source mapping](source-map.json) | Contributors | Original imported modules, current locations, and ownership |
| [Source ownership](source-ownership.json) | Contributors | Inventory of preserved `.mjs` files and their feature owners |

For named Changesets and the Release workflow, see [Release Entryway](../RELEASING.md). Keep lasting design rationale in the preceding domain guides.

## Diagram conventions

Diagrams in this repository use Mermaid source embedded directly in Markdown rather than exported images or new Lexidraw scenes. Use a Markdown viewer with Mermaid support; renderer versions can change layout and spacing.

- **Orientation.** Process flowcharts run horizontally (`flowchart LR`) by default; use top-down (`flowchart TD`) when branching depth or back-edges make a horizontal layout too wide to read. Sequence diagrams retain their standard time axis.
- **Styling and color accessibility.** Diagrams use pastel fills, dark text, dark outlines, and labeled connectors. Blue marks clients or inputs, violet marks Entryway policy, green marks data or hosting, and peach marks external authority or decision-sensitive transitions. Text labels always carry the meaning so readers do not need to distinguish colors.
- **Semantics.** Diagrams show target responsibilities unless a heading explicitly labels current test behavior. Dashed adapter arrows indicate implementation of a port; other arrows are labeled with their interaction. The data diagram is a logical model and does not claim every entity has a separate normalized SQL table.

## Core design references

The following published Lexidraw diagrams capture the original design concepts; current test runs establish implemented behavior. For terminology and supporting AT Protocol documentation, see the [glossary](glossary.md).

- [Original architecture: Trust Territories](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mvrtfvnwu32i)
- [Original login flow: A Journey](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mvrthkln3t2i)
- [Better Auth integration](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mvrtiqigo32i)
- [Layered OAuth Provider: Cross-Section](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mvrtkdnr732i)
- [Original architecture, data model and custody](https://lexidraw.app/s/did%3Aplc%3Alrphxvv25aibthe7xoc2eeyy/3mwlv6d5ddp23)
