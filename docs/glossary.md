# Entryway terminology and protocol references

This glossary defines shared terms used across Entryway documentation and lists the ATProto specifications and guides that govern external contracts.

## Terms

The following table defines the core concepts, protocol terms, and registry operations used in this repository, sorted alphabetically.

| Term | Meaning in this project |
| --- | --- |
| Account | An Entryway-managed ATProto identity, keyed by its DID. |
| AiaB | Atmosphere in a Box; the isolated local ATProto test environment. |
| Atomic transaction | Related database changes that either all succeed or all fail. |
| Better Auth | Library supplying email proof and browser authentication. It is not the ATProto authorization server. |
| Browser session | Login state used by Entryway's browser pages, separate from client OAuth authorization. |
| Candidate | A staged successor revision of an associated host that serves nothing until promoted. |
| CID | Content identifier used to identify a particular encoded record or blob. |
| Contract | Agreed inputs, outputs, errors, and permission rules for an interface. |
| CSP | Content Security Policy; browser rules that restrict which scripts and content may run. |
| CSRF | Cross-Site Request Forgery; request checks protect account actions from unwanted browser requests. |
| Custody | Who can use a key or authorize an identity change, transfer, or recovery. |
| Cutover | The point when the account identity starts referring to the destination PDS. |
| Device membership | Association between a remembered device and an account DID. |
| DID | Stable decentralized identifier. Changing hosts does not create a new account identity. |
| Domain | A part of the system with one business responsibility, such as Accounts or Identity. |
| DPoP | Demonstrating Proof of Possession. The client signs requests to prove it holds the key associated with its token. |
| Drain | Stopping new placements on a host (`lifecycle drain`) while keeping existing accounts in place; an active drain run (`drain-start`) separately moves accounts off the host to a chosen destination. |
| Entryway | Account authority and OAuth authorization server for multiple PDS instances. |
| ePDS parity | Matching the agreed email OTP login behavior and account experience without carrying over PDS overrides. |
| Grant | Permissions approved for an OAuth client and account. |
| Handle | Human-readable account name that resolves to a DID. |
| Journal and checkpoint | Durable operation history and recorded progress used to resume or reconcile an operation. |
| Lexicon | Schema defining an ATProto method, record, or related data structure. |
| OTP | One-time email code used to prove control of an email address. |
| PAR | Pushed Authorization Request; submits authorization parameters before browser authorization. |
| PDS | Personal Data Server. Hosts repositories, blobs, and repository signing keys. |
| PDS fleet | Domain that manages host registration, placement, transfers, draining, and retirement. |
| PKCE | Proof Key for Code Exchange. A secret created by the client protects the authorization code from use by another client. |
| Placement | The committed hosting PDS for an account, with any pending transfer tracked separately. |
| PLC | Identity directory used for `did:plc` documents and their signed operation history. |
| Port and adapter | A port defines an interface required by a domain. An adapter connects that interface to a database, network service, or library. |
| Promote | Make a checked candidate the host's serving revision. |
| Public and confidential client | An app that cannot keep a client credential secret (public), or an app that can, usually on a server (confidential). |
| Reconciliation | Compare recorded intent with observed external state and finish or safely stop an operation. |
| Repository key | PDS-held private key that signs repository commits; distinct from PLC authority. |
| Retire | Remove a host from service after all retirement checks pass. |
| Revision | A saved version of a registry host's configuration and credentials. |
| Rotation key | Key authorized to sign PLC identity operations, subject to the directory's rules. |
| Source proof | Evidence that the caller controls the DID being moved from another PDS. |
| Test service | Local service that creates or controls test accounts. A successful test with private APIs does not establish compatibility with public migration tools. |
| XRPC | ATProto HTTP API method convention, with contracts defined by lexicons. |

## Protocol documentation

Specifications define protocol requirements; guides explain implementation approaches and may evolve. Record the PDS and client versions in validation reports for reproducibility.

The following table lists the ATProto specifications and implementation guides referenced across Entryway documentation.

| Reference | Purpose |
| --- | --- |
| [OAuth specification](https://atproto.com/specs/oauth) | Protocol requirements for client authorization and tokens. |
| [XRPC specification](https://atproto.com/specs/xrpc) | HTTP methods, errors, and service authentication. |
| [Account hosting specification](https://atproto.com/specs/account) | Account status, hosting, and migration requirements. |
| [Account migration guide](https://atproto.com/guides/account-migration) | Transfer steps and existing tools; these detailed mechanisms are guidance and may evolve. |
| [DID specification](https://atproto.com/specs/did) | Account identity, public keys, and the current PDS address. |
| [Account recovery guide](https://atproto.com/guides/account-recovery) | Rotation keys and recovery when a host is unavailable. |
| [Repository specification](https://atproto.com/specs/repository) | Signed data and repository commits. |
| [OAuth client implementation guide](https://docs.bsky.app/docs/advanced-guides/oauth-client) | Independent client discovery, authorization, and identity checks. |
