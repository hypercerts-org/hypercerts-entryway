// The pinned fork's request and UI surface as recorded against the managed
// @atproto/pds 0.6.0 platform, as data. What the managed PDS answers about
// Spaces was re-recorded for the release in tests/atmosphere/pds-release.json.
// The A0' recorder, legs and drivers read their rules and selectors from
// here; none of them may hard-code a selector, a tolerated foreign request or
// a Spaces rule of their own.
//
// Every entry carries `provenance`: where the rule was read. `source` names
// the tree the file belongs to:
//   fork            the MOOver fork at `forkRevision` (paths relative to its
//                   root)
//   pds             @atproto/pds@0.6.0 by tag, the release the answers were
//                   recorded against (the recorded image now runs a later one)
//   pds-recorded    @atproto/pds@0.7.1 by tag, the release that image runs
//                   (paths relative to the repository root)
//   oauth-client    @atproto/oauth-client@0.10.0, as the fork's lockfile
//                   resolves it (paths relative to the package)
//   oauth-resolver  @atproto/oauth-resolver@0.0.6, likewise
//   handle-resolver @atproto-labs/handle-resolver@0.4.12, likewise
//   oauth-provider  @atproto/oauth-provider@0.30.1, the issuer's provider
//                   package as this repository resolves it
//   oauth-scopes    @atproto/oauth-scopes@0.6.0, likewise
//   entryway        this repository, line numbers checked against the sign-in
//                   screen rebuild on top of 34cdfdf4
// `line` is a line number or an inclusive range written "start-end".
// Re-derive the whole table when `forkRevision` changes.

export const provenanceSources = Object.freeze([
  "fork",
  "pds",
  "pds-recorded",
  "oauth-client",
  "oauth-resolver",
  "handle-resolver",
  "oauth-provider",
  "oauth-scopes",
  "entryway",
]);

const at = (source, file, line) => ({ source, file, line });
const page = "web-ui/src/routes/moover/[[pds]]/+page.svelte";
const forkAt = (file, line) => at("fork", file, line);
const pageAt = (line) => forkAt(page, line);
const pdsAt = (file, line) =>
  at("pds", `packages/pds/src/api/com/atproto/${file}`, line);
const pdsRecordedSpaceAt = (file, line) =>
  at("pds-recorded", `packages/pds/src/api/com/atproto/space/${file}`, line);
const spaceTransferRule = (
  origin,
  method,
  name,
  credentials,
  forkLines,
  pdsLines,
) => ({
  origin,
  method,
  pathname: `/xrpc/com.atproto.space.${name}`,
  credentials,
  answer: { status: 200 },
  provenance: [forkAt("packages/moover/lib/spaces.ts", forkLines)],
  answerProvenance: [pdsRecordedSpaceAt(`${name}.ts`, pdsLines)],
});
// listSpaces answers an OAuth session only when its token carries the
// matching `space:` permission, and lists only the caller's own Spaces.
const listSpacesAnswer = [
  at(
    "pds-recorded",
    "packages/pds/src/api/com/atproto/space/listSpaces.ts",
    "19-55",
  ),
  at("pds-recorded", "packages/pds/src/auth-verifier.ts", "671-687"),
  at(
    "pds-recorded",
    "packages/oauth/oauth-scopes/src/scope-permissions.ts",
    "118-122",
  ),
];

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// Origin roles. The recorder resolves each role to a concrete origin from the
// runtime: `managed` from the fixture's DID document (never a constant),
// `target` is the move target (stock pds3), `issuer` is Entryway, `fork` is
// the fork's own origin, `plc` is the sandbox PLC directory, `directory` is
// the fork's PDS-directory host (not a sandbox origin).
export const originRoles = Object.freeze([
  "fork",
  "issuer",
  "managed",
  "target",
  "plc",
  "directory",
]);

export const directoryOrigin = "https://xrpc.invalid";

export const spacesModes = Object.freeze(["no-spaces", "with-spaces"]);

// The fork revision this table was derived at. It is deliberately not taken
// from the gate: a bump of the gate pin must fail the surface test until the
// table is re-derived and this literal is updated with it.
const derivedForkRevision = "6272819b01f64516d4eded9dbe6cfeda69bb1171";

export const forkSurface = deepFreeze({
  forkRevision: derivedForkRevision,
  managedPds: {
    package: "@atproto/pds",
    version: "0.7.1",
    // The issuer filters a requested scope to the values its scope package
    // recognises. That package knows the Space permission, so the scope the
    // fork asks for reaches the access token once the user approves it, and
    // the managed PDS answers listSpaces (branch B, 200). `assertSpace` still
    // refuses a token without it. Observed on the sandbox.
    issuerDropsSpaceScope: false,
    provenance: [
      at("oauth-provider", "dist/request/request-manager.js", "104-108"),
      at("oauth-scopes", "dist/atproto-oauth-scope.js", "35"),
      forkAt("web-ui/src/lib/oauth/scopes.ts", "33-43"),
    ],
  },

  // The fork page hard-codes three third-party requests that no environment
  // variable controls. The sandbox browser has no route out: each is an
  // attempt that can never be answered, tolerated only while response-less.
  toleratedForeign: [
    {
      method: "GET",
      origin: "https://storage.ko-fi.com",
      pathname: "/cdn/kofi1.png",
      provenance: [
        forkAt("web-ui/src/lib/components/Footer.svelte", 7),
        forkAt("web-ui/src/routes/+layout.svelte", 23),
      ],
    },
    {
      method: "GET",
      origin: "https://github.com",
      pathname: "/sponsors/fatfingers23/button",
      provenance: [
        forkAt("web-ui/src/lib/components/Footer.svelte", 10),
        forkAt("web-ui/src/routes/+layout.svelte", 23),
      ],
    },
    {
      // Sent 250 ms after input on the sign-in handle field.
      method: "GET",
      origin: "https://typeahead.waow.tech",
      pathname: "/xrpc/app.bsky.actor.searchActorsTypeahead",
      provenance: [
        forkAt(
          "web-ui/src/lib/components/ui/HandleTypeaheadField.svelte",
          "41,77,113",
        ),
        forkAt("web-ui/src/lib/components/AccountStep.svelte", 138),
      ],
    },
  ],

  // The fork's PDS-directory client calls `https://${PUBLIC_XRPC_BASE}`. The
  // base stack sets PUBLIC_XRPC_BASE to xrpc.invalid, so these reads go to a
  // non-resolving origin: tolerated as exact GETs, only while response-less.
  // The landing page's `com.pdsmoover.backup.describeServer` read
  // (web-ui/src/routes/+page.ts:8) belongs to `/`, which no stage loads.
  directory: {
    origin: directoryOrigin,
    method: "GET",
    methods: [
      "com.pdsmoover.pds.getPds",
      "com.pdsmoover.pds.listPds",
      "com.pdsmoover.pds.searchPds",
    ],
    provenance: [
      forkAt("web-ui/src/lib/xrpc.ts", "10,13"),
      forkAt("web-ui/src/lib/pdsDirectory.ts", "167,192,210"),
      forkAt(
        "web-ui/src/lib/components/PdsSearchSelect.svelte",
        "92,96,132-141",
      ),
      pageAt("156"),
    ],
  },

  // Writes to the issuer's own routes that the hosted sign-in issues, and
  // nothing else. A write is admitted by method and path on the issuer
  // origin only. The pin sends no POST from the fork origin (the step-3 form
  // is intercepted: AccountStep.svelte:67-68, +page.svelte:641-642
  // preventDefault; +page.server.ts has no actions), so none is admitted. A
  // hosted run that observes one reports a live finding to the supervisors;
  // an implementer never admits it.
  issuerWrites: [
    {
      method: "POST",
      pathname: "/oauth/par",
      provenance: [
        at("oauth-client", "dist/oauth-client.js", "106-108"),
        at("oauth-provider", "dist/request/request-manager.js", "104-108"),
      ],
    },
    {
      method: "POST",
      pathname: "/auth/email",
      provenance: [
        at("entryway", "src/features/email-login/routes.mjs", 375),
        at("entryway", "src/features/email-login/EmailForm.svelte", 28),
      ],
    },
    {
      method: "POST",
      pathname: "/auth/verify",
      provenance: [
        at("entryway", "src/features/email-login/routes.mjs", 425),
        at("entryway", "src/features/email-login/CodeForm.svelte", 41),
      ],
    },
    {
      method: "POST",
      pathname: "/auth/consent",
      provenance: [
        at(
          "entryway",
          "src/features/oauth-authorization/authorization-routes.mjs",
          701,
        ),
        at("entryway", "src/features/oauth-authorization/Consent.svelte", 212),
      ],
    },
    {
      method: "POST",
      pathname: "/oauth/token",
      provenance: [
        at("oauth-client", "dist/oauth-server-agent.js", "42-51"),
        // Natural refresh: the same endpoint with grant_type=refresh_token.
        at("oauth-client", "dist/oauth-server-agent.js", "76-100"),
      ],
    },
    {
      // Sent by exchangeCode when the token response's subject fails issuer
      // verification, and by the client when it replaces an existing session.
      method: "POST",
      pathname: "/oauth/revoke",
      provenance: [
        at("oauth-client", "dist/oauth-server-agent.js", "34-41"),
        at("oauth-client", "dist/oauth-client.js", "187-190"),
      ],
    },
  ],

  // Non-XRPC reads on sandbox origins that the sign-in issues. They write
  // nothing and are classified as ordinary reads, not as XRPC reads.
  metadataReads: [
    {
      origin: "issuer",
      method: "GET",
      pathname: "/.well-known/oauth-authorization-server",
      provenance: [
        at(
          "oauth-resolver",
          "dist/oauth-authorization-server-metadata-resolver.js",
          22,
        ),
      ],
    },
    {
      origin: "managed",
      method: "GET",
      pathname: "/.well-known/oauth-protected-resource",
      provenance: [
        at(
          "oauth-resolver",
          "dist/oauth-protected-resource-metadata-resolver.js",
          25,
        ),
      ],
    },
  ],

  // XRPC reads per origin role. Anything outside this map fails closed. The
  // Space methods are not listed: they are admitted only through `spaces`.
  readableXrpc: {
    managed: [
      {
        method: "com.atproto.server.getSession",
        // Twice per load with a session: loadHandle, then getOldAccountInfo.
        provenance: [
          forkAt("web-ui/src/lib/oauth/session.svelte.ts", "57-60"),
          forkAt("packages/moover/lib/migrator.ts", "366-368"),
        ],
        answer: {
          status: 200,
          provenance: [pdsAt("server/getSession.ts", "15-21")],
        },
      },
      {
        method: "com.atproto.server.describeServer",
        // Asked through the session, so it reaches the hosting PDS.
        provenance: [forkAt("packages/moover/lib/migrator.ts", "384-388")],
        answer: {
          status: 200,
          provenance: [pdsAt("server/describeServer.ts", "8-29")],
        },
      },
    ],
    target: [
      {
        method: "com.atproto.server.describeServer",
        // Unauthenticated, 400 ms after the typed URL settles.
        provenance: [pageAt("150-165")],
        answer: {
          status: 200,
          provenance: [pdsAt("server/describeServer.ts", "8-29")],
        },
      },
      {
        method: "com.atproto.repo.describeRepo",
        // Unauthenticated, once on entering the create-account step.
        provenance: [
          forkAt("packages/moover/lib/migrator.ts", "146-149"),
          pageAt("977-1001"),
          pageAt("1017-1023"),
        ],
        answer: {
          status: 400,
          error: "RepoNotFound",
          provenance: [
            pdsAt("repo/describeRepo.ts", "11-14"),
            pdsAt("sync/util.ts", "15-19"),
          ],
        },
      },
    ],
    issuer: [
      {
        method: "com.atproto.identity.resolveHandle",
        // The fork's handle resolver is the XRPC resolver on
        // PUBLIC_HANDLE_RESOLVER_URL, which is the issuer origin here.
        provenance: [
          forkAt("web-ui/src/lib/oauth/client.ts", "35,41"),
          forkAt("web-ui/src/lib/oauth/handleResolverOrigin.ts", "4-6"),
          at("handle-resolver", "dist/xrpc-handle-resolver.js", "13-16"),
        ],
        answer: {
          status: 200,
          provenance: [
            at(
              "entryway",
              "src/features/handle-change/xrpc-routes.mjs",
              "4-15",
            ),
          ],
        },
      },
    ],
  },

  // The fork's DID resolver reads `GET <plc>/<encodeURIComponent(did)>` during
  // authorize() and again in verifyIssuer(), so at least two reads. This is
  // the only PLC path admitted.
  plcDocumentPath: {
    method: "GET",
    pathOf: (did) => `/${encodeURIComponent(did)}`,
    minimumReads: 2,
    provenance: [
      forkAt("web-ui/src/lib/oauth/client.ts", 40),
      at("oauth-client", "dist/oauth-server-agent.js", "57,118"),
    ],
    // The audit-log path `/<did>/log/audit` is not admitted: the pinned UI
    // fetches it only from the signing submit and the restore page, neither
    // of which A0' reaches.
    auditLogPathAdmitted: false,
    auditLogProvenance: [forkAt("packages/moover/lib/plc-ops.ts", 133)],
  },

  // §2 of plan 012: what the managed sign-in and the wizard send about
  // Spaces, per fork document load with a session. The unit is a main-frame
  // navigation request to the fork origin that finds a session: the OAuth
  // callback document, then each reload. A SvelteKit `goto` opens no load.
  // The fork caches the probe only in its in-memory Migrator, which a reload
  // discards.
  spaces: {
    unit: "fork-document-load-with-session",
    // What the sign-in must have been granted for the managed PDS to answer
    // the reads below.
    grantedScope: {
      value: "space:*?authority=*&action=read_self",
      provenance: [forkAt("web-ui/src/lib/oauth/scopes.ts", "33")],
    },
    perLoadWithSession: {
      managedPost: {
        origin: "managed",
        method: "POST",
        pathname: "/xrpc/com.atproto.space.authorizeSpaceSync",
        // Read at request time. Sent by the authenticated session client.
        body: "{}",
        answer: { status: 400 },
        maxPerLoad: 1,
        provenance: [
          forkAt("packages/moover/lib/spaces.ts", "101-111"),
          forkAt("packages/moover/lib/migrator.ts", "403-407"),
          pageAt("421"),
        ],
        answerProvenance: [
          at("pds", "packages/xrpc-server/src/server.ts", "468-477"),
          at("pds", "packages/xrpc-server/src/util.ts", "345-355"),
          at("pds", "lexicons/com/atproto/space/authorizeSpaceSync.json", 12),
          pdsAt("space/authorizeSpaceSync.ts", "20-33"),
        ],
      },
      managedRead: {
        origin: "managed",
        method: "GET",
        pathname: "/xrpc/com.atproto.space.listSpaces",
        // The whole query string, exactly.
        query: "limit=1",
        // Only after this load's managedPost was answered.
        after: "managedPost",
        answer: { status: 200 },
        // One 401 `use_dpop_nonce` challenge of the same request may precede
        // the answer; it is the same logical read.
        mayBePrecededBy: {
          status: 401,
          error: "use_dpop_nonce",
          count: 1,
          provenance: [
            at("pds", "packages/pds/src/auth-verifier.ts", "628-663"),
          ],
        },
        maxLogicalReadsPerLoad: 1,
        provenance: [
          forkAt("packages/moover/lib/spaces.ts", "260-274"),
          forkAt("packages/moover/lib/migrator.ts", "403-407"),
          pageAt("421"),
        ],
        answerProvenance: listSpacesAnswer,
      },
    },
    // What migrate() sends about Spaces after the account exists on the
    // destination: it asks the destination again, then lists the account's
    // Spaces. The fixture has none, so nothing follows.
    perTransfer: {
      managedList: {
        origin: "managed",
        method: "GET",
        pathname: "/xrpc/com.atproto.space.listSpaces",
        // The whole query string, exactly: one page, no cursor.
        query: "limit=100",
        answer: { status: 200 },
        maxPerTransfer: 1,
        provenance: [
          forkAt("packages/moover/lib/spaces.ts", "493-496"),
          forkAt("packages/moover/lib/migrator.ts", "761-779"),
        ],
        answerProvenance: listSpacesAnswer,
      },
      // The same request as `targetPost` below, with other credentials: the
      // destination session the fork opened with the new account's password,
      // a bearer token the managed PDS was never sent.
      targetPost: {
        origin: "target",
        method: "POST",
        pathname: "/xrpc/com.atproto.space.authorizeSpaceSync",
        credentials: "destination-session",
        maxPerTransfer: 1,
        provenance: [
          forkAt("packages/moover/lib/migrator.ts", "769"),
          forkAt("packages/moover/lib/migrator.ts", "487-498"),
        ],
      },
    },
    // Derived Space transfer operations admitted only in "with-spaces" mode.
    withSpacesTransfer: {
      targetUnauthPost: {
        origin: "target",
        method: "POST",
        pathname: "/xrpc/com.atproto.space.authorizeSpaceSync",
        body: "{}",
        credentials: "none",
        answer: { status: 400, error: "InvalidRequest" },
        maxPerTransfer: 1,
        provenance: [
          forkAt("packages/moover/lib/migrator.ts", "566-572"),
          forkAt("packages/moover/lib/spaces.ts", "101-111"),
        ],
        answerProvenance: [
          at("pds", "lexicons/com/atproto/space/authorizeSpaceSync.json", 12),
          pdsAt("space/authorizeSpaceSync.ts", "30-34"),
        ],
      },
      managedExportMeta: spaceTransferRule(
        "managed",
        "GET",
        "exportSpaceMeta",
        "source-session",
        "361-365",
        "9-31",
      ),
      targetImportMeta: spaceTransferRule(
        "target",
        "POST",
        "importSpaceMeta",
        "destination-session",
        "366-368",
        "12-42",
      ),
      managedGetRepo: spaceTransferRule(
        "managed",
        "GET",
        "getRepo",
        "source-session",
        "384-387",
        "24-102",
      ),
      targetImportRepo: spaceTransferRule(
        "target",
        "POST",
        "importRepo",
        "destination-session",
        "388-390",
        "13-82",
      ),
      managedListBlobs: spaceTransferRule(
        "managed",
        "GET",
        "listBlobs",
        "source-session",
        "418-423",
        "8-36",
      ),
      managedGetBlob: spaceTransferRule(
        "managed",
        "GET",
        "getBlob",
        "source-session",
        "427-429",
        "10-55",
      ),
    },
    perLoadPerDestinationUrl: {
      // The wizard's one request to the chosen destination, decided by
      // plan 012 U-1 (supervisors, 2026-12-05): admitted exactly, matched on
      // status and error name, never on the message. D-CR-2 (2026-12-07)
      // extends outward departure to admit the A0' Spaces probes plus what
      // `perTransfer` lists inside migrate(), while the no-fallback control
      // variant stays fail-closed.
      targetPost: {
        origin: "target",
        method: "POST",
        pathname: "/xrpc/com.atproto.space.authorizeSpaceSync",
        body: "{}",
        // Neither an Authorization header nor a DPoP header.
        credentials: "none",
        // Only after the wizard holds a destination URL in this load.
        after: "destination-url-held",
        answer: { status: 400, error: "InvalidRequest" },
        maxPerDestinationUrl: 1,
        // Pressing "Continue without Spaces" does not stop it; only the
        // `oldPdsSpaces` guard and an unchanged URL do.
        expectedTotal: 1,
        // The URL the probe is sent to is `https://${did of the target
        // describeServer without did:web:}` once the server lookup settles,
        // and the typed origin before. A second URL spelling would be a
        // second probe; it fails closed (unobserved on the sandbox target).
        provenance: [
          pageAt("561-582"),
          pageAt("362-365"),
          forkAt("packages/moover/lib/spaces.ts", "101-111"),
        ],
        answerProvenance: [
          at("pds", "packages/xrpc-server/src/server.ts", "468-477"),
          at("pds", "packages/xrpc-server/src/util.ts", "345-355"),
          at("pds", "lexicons/com/atproto/space/authorizeSpaceSync.json", 12),
          pdsAt("space/authorizeSpaceSync.ts", "30-34"),
        ],
      },
    },
    neverAdmitted: [
      "listSpaces with any other query (limit=0 included)",
      "a 2xx answer on either authorizeSpaceSync probe",
      "any other status than the one a rule names",
      "a second request of a kind in one load",
      "any Space method on another origin",
      "any other com.atproto.space.* or memberspace.* method",
      "a probe before the first fork document load",
    ],
  },

  // The UI contract. Selectors, names and texts exactly as the pinned pages
  // render them. Drivers import these; they never spell a literal.
  ui: {
    signIn: {
      handleField: {
        selector: "#sign-in-handle",
        provenance: [
          forkAt("web-ui/src/lib/components/AccountStep.svelte", 138),
        ],
      },
      submit: {
        selector: "main form:has(#sign-in-handle) #sign-in:enabled",
        provenance: [
          forkAt("web-ui/src/lib/components/AccountStep.svelte", "138-144"),
        ],
      },
    },
    issuer: {
      emailForm: {
        selector: 'form[action="/auth/email"]:has(input#email)',
        provenance: [
          at("entryway", "src/features/email-login/EmailForm.svelte", "28-47"),
        ],
      },
      emailLabel: {
        text: "Email",
        provenance: [
          at("entryway", "src/features/email-login/EmailForm.svelte", 37),
        ],
      },
      sendCode: {
        role: "button",
        name: "Continue",
        provenance: [
          at("entryway", "src/features/email-login/EmailForm.svelte", "61-63"),
        ],
      },
      signInCode: {
        // The field the shared helper enterSignInCode finds by this label.
        text: "Sign-in code",
        provenance: [
          at("entryway", "src/features/email-login/CodeForm.svelte", 46),
          at("entryway", "src/features/email-login/CodeForm.svelte", 61),
        ],
      },
      codeForm: {
        selector: 'form[action="/auth/verify"]',
        provenance: [
          at("entryway", "src/features/email-login/CodeForm.svelte", 41),
        ],
      },
      verifyCode: {
        role: "button",
        name: "Verify",
        provenance: [
          at("entryway", "src/features/email-login/CodeForm.svelte", "89-91"),
        ],
      },
      consentForm: {
        selector: 'form[action="/auth/consent"]',
        provenance: [
          at(
            "entryway",
            "src/features/oauth-authorization/Consent.svelte",
            212,
          ),
        ],
      },
      consentDid: {
        selector: 'input[name="did"]',
        provenance: [
          at(
            "entryway",
            "src/features/oauth-authorization/Consent.svelte",
            215,
          ),
        ],
      },
      // The fork is not a trusted client, so consent never names it; it
      // prints the client ID in full as the application's address.
      clientAddress: {
        selector: ".consent-address code",
        provenance: [
          at(
            "entryway",
            "src/features/oauth-authorization/Consent.svelte",
            231,
          ),
        ],
      },
      // Required because the fork asks for full control of the identity.
      acknowledge: {
        selector: 'input[name="acknowledge"]',
        provenance: [
          at(
            "entryway",
            "src/features/oauth-authorization/Consent.svelte",
            363,
          ),
        ],
      },
      allowAccess: {
        role: "button",
        name: "Authorize",
        provenance: [
          at(
            "entryway",
            "src/features/oauth-authorization/Consent.svelte",
            "390-398",
          ),
        ],
      },
    },
    wizard: {
      accountChip: {
        selector: 'button[aria-controls="account-menu"]',
        // The visible text is `@<handle>`.
        provenance: [
          forkAt("web-ui/src/lib/components/AccountChip.svelte", 63),
        ],
      },
      currentAccountHeading: {
        role: "heading",
        name: "Your current account",
        provenance: [pageAt(1286)],
      },
      spacesNotice: {
        selector: "#spaces-no-access",
        // Rendered on step 1 only when the Spaces probe reads `no-access`
        // (a sign-in that did not grant the Space scope).
        provenance: [pageAt("1296-1322")],
      },
      continueWithoutSpaces: {
        selector: "#continue-without-spaces",
        provenance: [pageAt("1317-1320"), pageAt("362-365")],
      },
      step1Next: {
        selector: "#step-1-next:enabled",
        provenance: [pageAt("1331")],
      },
      serverHeading: {
        role: "heading",
        name: "Choose your new server",
        provenance: [pageAt(1340)],
      },
      newPds: {
        selector: "#new-pds",
        // Detached once the typed host has resolved (pdsOverride set), which
        // is what the driver waits for before pressing Next.
        provenance: [pageAt("150-165"), pageAt("1369")],
      },
      step2Next: {
        selector: "#step-2-next",
        provenance: [pageAt("1388")],
      },
      createAccountHeading: {
        role: "heading",
        namePattern: "^Create your new account",
        provenance: [pageAt("1412")],
      },
      newEmail: { selector: "#new-email", provenance: [pageAt("1445")] },
      newHandle: { selector: "#new-handle", provenance: [pageAt("1453")] },
      newPassword: { selector: "#new-password", provenance: [pageAt("1483")] },
      confirmNewPassword: {
        selector: "#confirm-new-password",
        provenance: [pageAt("1486")],
      },
      step3Next: { selector: "#step-3-next", provenance: [pageAt("1514")] },
      reviewForm: { selector: "#moover-form", provenance: [pageAt("1561")] },
      reviewHeading: {
        role: "heading",
        name: "Sign the papers",
        provenance: [pageAt("1563")],
      },
      confirmation: { selector: "#confirmation", provenance: [pageAt("1639")] },
      // Not rendered for the fixture (see reviewStepSpacesWarning).
      spacesLeftBehind: {
        selector: "#spaces-left-behind",
        provenance: [pageAt("1602")],
      },
      moveSubmit: {
        role: "button",
        namePrefix: "MOOve to ",
        // `MOOve to ${destination hostname}`
        provenance: [pageAt("1661-1663")],
      },
    },
    // Post-transfer signing panel (`form:has(#plc-token)`), used by the
    // departure journey to remove `operatorOffline` before signing so
    // cooperative departure qualifies for B1/B2 settlement.
    signing: {
      advancedTab: {
        role: "tab",
        name: "Advanced",
        provenance: [
          forkAt(
            "web-ui/src/routes/moover/[[pds]]/SignThePapers.svelte",
            "82-84",
          ),
        ],
      },
      rotationKeyRows: {
        selector: "ol > li",
        provenance: [
          forkAt("web-ui/src/routes/moover/[[pds]]/SignThePapers.svelte", 340),
          forkAt(
            "web-ui/src/lib/components/RotationKeyEditor.svelte",
            "90-137",
          ),
        ],
      },
      rotationKeyCode: {
        selector: "code",
        provenance: [
          forkAt(
            "web-ui/src/lib/components/RotationKeyEditor.svelte",
            "90-137",
          ),
        ],
      },
      removeRotationKey: {
        role: "button",
        name: "Remove",
        provenance: [
          forkAt(
            "web-ui/src/lib/components/RotationKeyEditor.svelte",
            "90-137",
          ),
        ],
      },
      undoRotationKey: {
        role: "button",
        name: "Undo",
        provenance: [
          forkAt(
            "web-ui/src/lib/components/RotationKeyEditor.svelte",
            "90-137",
          ),
        ],
      },
    },
    // Controls that no A0' driver may press, ever.
    neverPress: [
      {
        // Starts a second OAuth authorization (owner decision: continue,
        // never re-sign-in).
        selector: "#spaces-sign-in-again",
        provenance: [pageAt("1312"), pageAt("351-358")],
      },
      {
        // The move's signing submit: the one control past which the fork
        // requests a PLC signature, publishes an operation or deactivates.
        role: "button",
        namePrefix: "MOOve to ",
        provenance: [pageAt("1661-1663"), pageAt("641-726")],
      },
    ],
    // The review step renders #spaces-left-behind only when a Space would
    // stay on the old PDS (showSpacesWarning = spacesAtRisk && !spacesMove).
    // The managed PDS answers that the fixture has no Spaces, so there is
    // nothing to warn about and the move submit asks for no extra consent.
    reviewStepSpacesWarning: {
      rendered: false,
      provenance: [pageAt("599-613"), pageAt("668-671")],
    },
  },

  // Facts the A2 suite, not A0', must re-derive. Each is a risk the preflight
  // does not exercise (plan 012 §1.3).
  a2Risks: [
    {
      id: "migrate-destination-probe",
      risk: "migrate() asks the destination about Spaces again with the new account's session; an account that has Spaces, or whose Spaces cannot be read, adds an unauthenticated probe before the account exists",
      provenance: [
        forkAt("packages/moover/lib/migrator.ts", "566-572"),
        forkAt("packages/moover/lib/migrator.ts", "769"),
      ],
    },
    {
      id: "migrator-production-defaults",
      risk: "the migrator's production defaults for slingshot, DoH and the public API are not the sandbox's",
      provenance: [forkAt("packages/moover/lib/config.ts", "17-20")],
    },
    {
      id: "spaces-phase",
      risk: "departure with Spaces data and the tool's Spaces phase (TECH-995 step 7) are not exercised",
      provenance: [
        forkAt("packages/moover/lib/spaces.ts", "277-290"),
        forkAt("packages/moover/lib/migrator.ts", "769"),
      ],
    },
    {
      id: "spaces-warning-checkbox",
      risk: "the move submit requires #accept-spaces-left-behind while the warning shows; the fixture has no Spaces, so the move with that warning is not exercised",
      provenance: [pageAt("668-671"), pageAt("1632")],
    },
    {
      id: "departure-spaces-admission",
      risk: "the departure opts into separate Spaces judgment at sign-in and pre-transfer (zeroMoveLeg with spacesJudgedByRun: true, judged by evaluateSpacesAdmission / spacesLeg), admitting the managed Spaces probe, the pre-transfer wizard destination probe, and, bounded inside the transfer window [transferStartSeq, transferEndSeq), at most one refused destination probe with the new account's session and one list of the account's Spaces (see migrate-destination-probe); the no-fallback control run keeps zeroMoveLeg without spacesJudgedByRun and fails closed on any Spaces request",
      provenance: [
        forkAt("packages/moover/lib/spaces.ts", "101-111"),
        forkAt("packages/moover/lib/spaces.ts", "260-274"),
        forkAt("packages/moover/lib/migrator.ts", "403-407"),
        pageAt("421"),
        pageAt("566-580"),
      ],
    },
    {
      id: "handle-blur-lookup",
      risk: "blurring #new-handle before the server lookup settles sends unlisted DoH or well-known handle lookups",
      provenance: [pageAt("1067-1078"), pageAt("1458")],
    },
    {
      id: "destination-url-spelling",
      risk: "the destination probe URL is rebuilt from the target's did:web; a port or case difference sends a second probe to another URL",
      provenance: [pageAt("97"), pageAt("236-240"), pageAt("561")],
    },
    {
      id: "move-steps",
      risk: "no signing, PLC write, activation or deactivation is exercised",
      provenance: [pageAt("641-726")],
    },
  ],
});
