// The D-1 step table and differences table of the TECH-690 B0 driver, and the
// OAuth scope sets it asks for. Pure data and renderers; no I/O. Every step is
// traced to MOOver's `packages/moover/lib/migrator.ts` (or `blobTransfer.ts`)
// at the pinned revision, read with
//   git -C ~/git/atprotocol/pds-moover show 6272819:<path>
// Nothing from MOOver is copied into this repository.

export const MOOVER_REVISION = "6272819";

export const DEACTIVATE_SCOPE = "account:status?action=manage";
export const SPACES_SCOPE = "space:*?authority=*&action=read_self";

// MOOver's MIGRATION_SCOPE, token for token (web-ui/src/lib/oauth/scopes.ts:35-43).
export const MIGRATION_SCOPE = [
  "atproto",
  "account:email",
  "rpc:com.atproto.server.createAccount?aud=*",
  "rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app#bsky_appview",
  "identity:*",
  DEACTIVATE_SCOPE,
  SPACES_SCOPE,
].join(" ");

// What a session must have been granted for the move to work: MIGRATION_SCOPE
// minus the two scopes MOOver only asks for (scopes.ts:~47-52).
export const MIGRATION_REQUIRED_SCOPE = scopeTokens(MIGRATION_SCOPE)
  .filter((token) => token !== DEACTIVATE_SCOPE && token !== SPACES_SCOPE)
  .join(" ");

// O+ (decision D-1 condition 4): a separate, wider grant for the probes that
// need record, blob and repository-management authority. O's tokens plus
// `repo:*`, `blob:*/*` and `account:repo?action=manage` (importRepo needs the
// last; plan 013 F2). It is always labelled O+, never O.
export const O_PLUS_SCOPE = `${MIGRATION_SCOPE} repo:* blob:*/* account:repo?action=manage`;

export function scopeTokens(scope) {
  return typeof scope === "string" ? scope.split(" ").filter(Boolean) : [];
}

const canonical = (token) => {
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
};

/**
 * Whether `granted` contains every token of `required`. A server may answer
 * with a percent-encoded fragment; tokens are compared decoded, and only
 * whole tokens count.
 */
export function grantCoversScope(granted, required) {
  const have = new Set(scopeTokens(granted).map(canonical));
  const need = scopeTokens(required);
  return need.length > 0 && need.every((token) => have.has(canonical(token)));
}

export const STEP_ORIGINS = Object.freeze([
  "managed-pds",
  "entryway",
  "destination-pds",
  "mailbox",
]);

const MIGRATOR = "packages/moover/lib/migrator.ts";
const BLOBS = "packages/moover/lib/blobTransfer.ts";
const step = (id, file, lines, call, origin, credential, issuer, phase) =>
  Object.freeze({
    id,
    moover: Object.freeze({ file, lines }),
    call,
    origin,
    credential,
    issuer,
    phase,
  });

// MOOver's call order for the departure, as the driver replays it. `phase` says
// where the driver sends the step: in the build (accounts A, B, W, F4ii, F4iii),
// in the cutover (A and B in the build, W, F4ii and F4iii in leg X) or as a
// matrix cell.
export const STEP_TABLE = Object.freeze([
  step(
    "describe-destination",
    MIGRATOR,
    "559",
    "com.atproto.server.describeServer",
    "destination-pds",
    "none",
    "-",
    "build",
  ),
  step(
    "destination-exists",
    MIGRATOR,
    "146-160",
    "com.atproto.repo.describeRepo",
    "destination-pds",
    "none",
    "-",
    "build",
  ),
  step(
    "service-auth",
    MIGRATOR,
    "600-604",
    "com.atproto.server.getServiceAuth",
    "managed-pds",
    "O",
    "entryway (OAuth), minted by the managed PDS",
    "build",
  ),
  step(
    "create-account",
    MIGRATOR,
    "606-626",
    "com.atproto.server.createAccount",
    "destination-pds",
    "service-auth",
    "managed PDS signing key",
    "build",
  ),
  step(
    "login-destination",
    MIGRATOR,
    "481-496",
    "com.atproto.server.createSession",
    "destination-pds",
    "none",
    "pds3 (password)",
    "build",
  ),
  step(
    "export-source-repo",
    MIGRATOR,
    "236-239",
    "com.atproto.sync.getRepo",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "build",
  ),
  step(
    "import-repo",
    MIGRATOR,
    "240-243",
    "com.atproto.repo.importRepo",
    "destination-pds",
    "pds3-session",
    "pds3",
    "build",
  ),
  step(
    "list-blobs",
    MIGRATOR,
    "683-687",
    "com.atproto.sync.listBlobs",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "build",
  ),
  step(
    "get-blob",
    BLOBS,
    "166",
    "com.atproto.sync.getBlob",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "build",
  ),
  step(
    "upload-blob",
    BLOBS,
    "187-190",
    "com.atproto.repo.uploadBlob",
    "destination-pds",
    "pds3-session",
    "pds3",
    "build",
  ),
  step(
    "missing-blobs",
    MIGRATOR,
    "711-713",
    "com.atproto.repo.listMissingBlobs",
    "destination-pds",
    "pds3-session",
    "pds3",
    "build",
  ),
  step(
    "account-status",
    MIGRATOR,
    "714",
    "com.atproto.server.checkAccountStatus",
    "destination-pds",
    "pds3-session",
    "pds3",
    "build",
  ),
  step(
    "request-plc-signature",
    MIGRATOR,
    "826",
    "com.atproto.identity.requestPlcOperationSignature",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "cutover",
  ),
  step(
    "plc-token",
    MIGRATOR,
    "954",
    "mailpit",
    "mailbox",
    "none",
    "the account's own mailbox",
    "cutover",
  ),
  step(
    "recommended-credentials",
    MIGRATOR,
    "961-963",
    "com.atproto.identity.getRecommendedDidCredentials",
    "destination-pds",
    "pds3-session",
    "pds3",
    "cutover",
  ),
  step(
    "sign-plc",
    MIGRATOR,
    "972-975",
    "com.atproto.identity.signPlcOperation",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "cutover",
  ),
  step(
    "submit-plc",
    MIGRATOR,
    "977-979",
    "com.atproto.identity.submitPlcOperation",
    "destination-pds",
    "pds3-session",
    "pds3",
    "cutover",
  ),
  step(
    "activate-destination",
    MIGRATOR,
    "982",
    "com.atproto.server.activateAccount",
    "destination-pds",
    "pds3-session",
    "pds3",
    "cutover",
  ),
  step(
    "deactivate-source",
    MIGRATOR,
    "1058",
    "com.atproto.server.deactivateAccount",
    "managed-pds",
    "O",
    "entryway (OAuth)",
    "cell F4-ii",
  ),
]);

const difference = (id, text) => Object.freeze({ id, text });

// Every difference from the tool (decision D-1 condition 3), seeded with GLM's
// condition 4 of decision D-1/D-3.
export const DIFFERENCES = Object.freeze([
  difference(
    "oauth-client",
    `The OAuth client is the driver's own atproto loopback client (a public DPoP client created by \`@atproto/oauth-client-node\`), not MOOver's web client and not the synthetic client of the sandbox. The sandbox client declares \`atproto transition:generic transition:email identity:handle\` in its metadata and the provider refuses a scope the client has not declared (\`@atproto/oauth-provider\` \`client.js:221-230\`), so the driver declares exactly the scope it asks for: MIGRATION_SCOPE for O, and O+ for the wider grant.`,
  ),
  difference(
    "not-a-browser-ui",
    "The driver is not a browser UI. A browser signs the accounts up and answers the consent screen; every migration call is a plain XRPC request sent by a Node process in the test image.",
  ),
  difference(
    "no-moover-source",
    "No MOOver source is copied into the repository. The step table cites the pinned file and lines; the calls are re-implemented against the XRPC methods.",
  ),
  difference(
    "no-spaces-calls",
    "The tool makes Spaces calls (migrator.ts:403-408 `probeSpaces`, 566-575 the `SpacesLeftBehindError` guard, 761-805 `migrateSpaces`); the driver makes none. No Space exists in the sandbox, and TECH-690 closes without Spaces data.",
  ),
  difference(
    "no-app-view-preferences",
    "The tool copies App View preferences (migrator.ts:807-813, `getPreferences` then `putPreferences`); the driver does not.",
  ),
  difference(
    "spaces-scope-without-space-call",
    `The grant is requested as MOOver's MIGRATION_SCOPE, which contains the Spaces read scope \`${SPACES_SCOPE}\`, and no \`space.*\` call is issued. The only Space method in the matrix is the empty-list read \`com.atproto.space.listSpaces\` (F9 (c)). A provider that does not know the Spaces scope drops it from the grant; the receipt records whether it did.`,
  ),
  difference(
    "build-cells-before-first-step",
    "The F7 and F9 (c) build cells are not part of the tool's sequence. They are sent after the grants exist and before the first migration step of any account (decision D-2d).",
  ),
  difference(
    "restart-between-destination-activation-and-deactivation",
    "Between the build and the probes every service was stopped, the project's volumes were archived and restored, and the services were restarted. For A and B this fell between destination activation and source deactivation; for W, F4ii and F4iii between the destination import and the PLC signature request. A tool-driven departure has no such restart.",
  ),
  difference(
    "source-deactivation-path",
    "A and B are deactivated at their source through Entryway with a legacy credential (F4 (iv)), not through MOOver's `tryDeactivateOldAccount` (migrator.ts:1051-1065). MOOver's own shape, an OAuth `deactivateAccount` at the managed PDS after the cutover, is the F4 (ii) cell on its own account.",
  ),
  difference(
    "rotation-keys-forwarded-whole",
    "The tool takes the rotation-key list from the user's editor (`getRotationKeyContext`, migrator.ts:908-935) and forwards the destination's other credentials whole (961-969). The driver forwards pds3's recommended credentials whole, including its `rotationKeys`, and does not ask the old PDS which rotation key is its own.",
  ),
  difference(
    "plc-token-from-mailpit",
    "The PLC operation token is read from the sandbox Mailpit as the account owner's own mailbox; in the tool the user types it (migrator.ts:954).",
  ),
  difference(
    "dpop-proofs",
    "DPoP proofs for the driver's OAuth requests are signed by driver code with the grant's own key (node:crypto); the tool uses the OAuth client library for them. Access tokens and refresh grants come only from Entryway's token endpoint.",
  ),
  difference(
    "no-retry-no-diff-import",
    "The tool plans a diff import (migrator.ts:180-215), retries it with the whole repository, pins each session's requests to one origin and pauses on 429 for blobs. The driver imports the whole repository once, names the origin of every request and sends one request per matrix cell without a retry.",
  ),
  difference(
    "no-backup-signup",
    "The tool's optional backups sign-up after the move (migrator.ts:1080) is not performed.",
  ),
]);

const escapeCell = (value) => String(value).replaceAll("|", "\\|");

/** The step table as a Markdown table, with the pinned revision named. */
export function renderStepTable() {
  const header = [
    "step",
    "MOOver",
    "driver call",
    "origin",
    "credential",
    "issuer",
    "where",
  ];
  const rows = STEP_TABLE.map((s) => [
    s.id,
    `${s.moover.file}:${s.moover.lines}`,
    s.call,
    s.origin,
    s.credential,
    s.issuer,
    s.phase,
  ]);
  return [
    `Steps traced to MOOver \`${MOOVER_REVISION}\` (\`git -C ~/git/atprotocol/pds-moover show ${MOOVER_REVISION}:<path>\`).`,
    "",
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`),
    "",
  ].join("\n");
}

/** The differences from the tool, one bullet each. */
export function renderDifferences() {
  return DIFFERENCES.map((d) => `- **${d.id}**: ${d.text}`).join("\n") + "\n";
}
