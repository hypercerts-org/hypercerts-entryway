/**
 * The consent screen's permission rows: what each requested scope lets the
 * application do, in the words, order and attention levels of the reference PDS
 * OAuth UI.
 *
 * Ported from the reference PDS OAuth UI (bluesky-social/atproto, revision
 * fec4a5d4f60410f4b753ae7cd4692db1239c1056): `components/utils/
 * scope-description.tsx`, `components/consent-form.tsx` (the optional email
 * grant), `lib/permission-level.ts` and `lib/space-access.ts`. Dual
 * MIT/Apache-2.0 license, Copyright (c) 2022-2026 Bluesky Social PBC, and
 * Contributors.
 *
 * Pure display rules: a scope string and the consent context the provider
 * resolved go in, display data comes out. No HTTP or SQL. The reference shows
 * only the scopes its rows describe; here every scope no row describes, in its
 * words or in a table it shows, is also returned as `uncovered`, so the page
 * never drops one silently.
 */
import {
  AccountPermission,
  BlobPermission,
  IdentityPermission,
  IncludeScope,
  RepoPermission,
  RpcPermission,
  ScopePermissionsTransition,
  SpacePermission,
  listSpacePermissions,
  type AudParam,
  type CollectionParam,
  type LexiconPermissionSet,
  type LxmParam,
  type SpaceAuthorityParam,
  type SpaceCollectionParam,
  type SpaceKeyParam,
  type SpaceManageOp,
  type SpaceTypeParam,
} from "@atproto/oauth-scopes";

/**
 * How much a permission needs the user's attention, on one scale shared by
 * every row of the consent screen. Access at `danger` must be acknowledged
 * before authorizing.
 */
export type PermissionLevel = "default" | "caution" | "danger";

export interface ClientTrust {
  clientTrusted: boolean;
  clientFirstParty: boolean;
}

/** One span of a sentence. */
export interface InlinePart {
  readonly text: string;
  readonly bold?: boolean;
  /** An identifier in the muted monospace the reference uses for raw values. */
  readonly code?: boolean;
  /** The reference's `text-destructive`, for a handle that failed verification. */
  readonly danger?: boolean;
  /** Dimmed, as the reference's `opacity-50`. */
  readonly faded?: boolean;
  /** The value a hover shows, such as the DID behind a handle. */
  readonly title?: string;
}
export type Inline = readonly InlinePart[];

const part = (value: string, extra: Partial<InlinePart> = {}): InlinePart => ({
  text: value,
  ...extra,
});
const text = (value: string, extra?: Partial<InlinePart>): Inline => [
  part(value, extra),
];
const bold = (value: string): InlinePart => part(value, { bold: true });
const code = (value: string): InlinePart => part(value, { code: true });
const isInline = (part: Inline | InlinePart | undefined): part is Inline =>
  Array.isArray(part);
/** Joins spans into one sentence, leaving out what is absent. */
const sentence = (
  ...items: readonly (Inline | InlinePart | undefined)[]
): Inline =>
  items.flatMap((item) => {
    if (item === undefined) return [];
    return isInline(item) ? [...item] : [item];
  });

/** A table cell: text, a check mark, or nothing. `span` widens it. */
export type PermissionCell =
  | { readonly kind: "text"; readonly text: Inline; readonly span?: number }
  | { readonly kind: "check" }
  | { readonly kind: "blank" };

export interface PermissionTable {
  readonly head: readonly (Inline | undefined)[];
  readonly rows: readonly (readonly PermissionCell[])[];
}

/** The access a space grant allows, as the reference's badges word it. */
export type SpaceAccessBadge =
  "read" | "read-own" | "write" | "manage" | "none";

/** One space of a summary, with its access. */
export interface SpaceSummaryLine {
  readonly label: Inline;
  readonly badges: readonly SpaceAccessBadge[];
}

/** One space's access in full, as the reference's details list it. */
export interface SpaceDetailLine {
  readonly label: Inline;
  /** Shown for a named authority whose DID the line does not already name. */
  readonly authorityDid?: string;
  readonly manage: readonly Inline[];
  readonly readOwnOnly?: boolean;
  readonly note?: "read-only" | "none";
  readonly writes?: PermissionTable;
}

export type PermissionIcon =
  | "email"
  | "identity"
  | "account"
  | "bluesky"
  | "chat"
  | "atom"
  | "moderation"
  | "repository"
  | "authenticate"
  | "spaces"
  | "other";

export interface PermissionRow {
  readonly icon: PermissionIcon;
  readonly title: Inline;
  readonly description?: Inline;
  readonly level: PermissionLevel;
  /** Why the level is raised. Shown only above `default`. */
  readonly warning?: Inline;
  /** The explanation the details popover opens with. */
  readonly detail?: Inline;
  readonly tables?: readonly PermissionTable[];
  /** Space access, one line per space. */
  readonly summary?: readonly SpaceSummaryLine[];
  /** Space access in full. */
  readonly spaces?: readonly SpaceDetailLine[];
  /** The DID of a named space authority, shown with the details. */
  readonly authorityDid?: string;
  /** The switch that turns the email permission off, when the request allows it. */
  readonly emailSwitch?: { readonly name: string; readonly label: string };
}

/** A space type's lexicon declaration, as the provider resolved it. */
export interface SpaceDeclaration {
  readonly title?: string;
  readonly collections: readonly string[];
}

/** Permission sets keyed by NSID, as the provider resolved them. */
export type PermissionSets = Readonly<
  Record<string, LexiconPermissionSet | undefined>
>;
export type SpaceDeclarations = Readonly<
  Record<string, SpaceDeclaration | undefined>
>;
/** Verified handles keyed by space-authority DID. */
export type SpaceHandles = Readonly<Record<string, string | undefined>>;

export interface ConsentContext {
  readonly spaces?: SpaceDeclarations;
  /**
   * Verified handles keyed by space-authority DID. An authority missing from
   * it failed verification.
   */
  readonly spaceHandles?: SpaceHandles;
  /** The DID of the account the scope is (or would be) granted for. */
  readonly userDid?: string;
  readonly permissionSets?: PermissionSets;
}

export interface PermissionDescription {
  readonly rows: readonly PermissionRow[];
  /**
   * Requested scopes that no row describes, in words or in a table it shows.
   * Each is still listed, with its plain-words meaning, by the last row.
   */
  readonly uncovered: readonly string[];
}

/* Attention levels (the reference's `lib/permission-level.ts`). */

/**
 * Full control over the identity can permanently break or steal the account,
 * so it is dangerous unless the provider's own, trusted app asks for it.
 */
export function identityPermissionLevel(
  permissions: ScopePermissionsTransition,
  { clientTrusted, clientFirstParty }: ClientTrust,
): PermissionLevel {
  if (!permissions.allowsIdentity({ attr: "*" })) return "default";
  return clientTrusted && clientFirstParty ? "default" : "danger";
}

export function spacePermissionLevel(
  level: SpaceAccessLevel | null,
): PermissionLevel {
  if (level === "universal") return "danger";
  if (level === "broad") return "caution";
  return "default";
}

export interface PermissionLevels {
  readonly identity: PermissionLevel;
  /**
   * The spaces asked for directly. Space access a permission set carries
   * never counts: its publisher vouches for it.
   */
  readonly spaces: PermissionLevel;
}

export function permissionLevels(
  permissions: ScopePermissionsTransition,
  spaceRows: readonly SpaceAccessRow[],
  trust: ClientTrust,
): PermissionLevels {
  return {
    identity: identityPermissionLevel(permissions, trust),
    spaces: spacePermissionLevel(highestSpaceAccessLevel(spaceRows)),
  };
}

/**
 * Whether `scope` asks for any access the consent screen shows at `danger`.
 * Give it the context the rows are described with, so both rate the same rows.
 */
export function hasDangerousPermissions(
  scope: string,
  trust: ClientTrust,
  context?: SpaceAccessContext,
): boolean {
  const permissions = new ScopePermissionsTransition(scope);
  const spaceRows = buildSpaceAccessRows(
    listSpacePermissions(permissions.scopes),
    context,
  );
  const levels = permissionLevels(permissions, spaceRows, trust);
  return Object.values(levels).includes("danger");
}

/* Space access (the reference's `lib/space-access.ts`). */

/**
 * How alarming a space grant is, least to most:
 *
 * - `authority`: spaces of one named authority.
 * - `broad`: one space type under any authority, or the spaces the user owns
 *   (`self`).
 * - `universal`: every space on the network.
 */
export const SPACE_ACCESS_LEVELS = ["authority", "broad", "universal"] as const;
export type SpaceAccessLevel = (typeof SPACE_ACCESS_LEVELS)[number];

export interface SpaceAccessContext {
  readonly spaces?: SpaceDeclarations;
  readonly spaceHandles?: SpaceHandles;
  /**
   * The granting user's DID. `self` resolves to it at token issuance, so a
   * grant naming it is shown and rated as one on the user's own spaces.
   */
  readonly userDid?: string;
}

export interface SpaceWriteCell {
  create: boolean;
  update: boolean;
  delete: boolean;
}

/** The grants sharing one (type, authority, skey) tuple, merged. */
export interface SpaceAccessRow {
  readonly key: string;
  readonly level: SpaceAccessLevel;
  readonly type: SpaceTypeParam;
  readonly space?: SpaceDeclaration;
  readonly authority: SpaceAuthorityParam;
  // A DID authority's verified handle: `null` when it failed verification,
  // `undefined` when handles weren't looked up.
  readonly authorityHandle?: string | null;
  readonly skey: SpaceKeyParam;
  read: boolean;
  // `read_self` without `read`: only the user's own data in the space.
  readSelf: boolean;
  // The `manage` operations granted. Empty means none.
  readonly manage: Set<SpaceManageOp>;
  // Keyed by collection NSID or '*'. Empty means no write targets.
  readonly writes: Map<string, SpaceWriteCell>;
}

export function spaceAccessLevel({
  spaceType,
  authority,
}: Pick<SpacePermission, "spaceType" | "authority">): SpaceAccessLevel {
  if (authority === "*") return spaceType === "*" ? "universal" : "broad";
  if (authority === "self") return "broad";
  return "authority";
}

function ensureSpaceAccessRow(
  map: Map<string, SpaceAccessRow>,
  parsed: SpacePermission,
  space: SpaceDeclaration | undefined,
  authority: SpaceAuthorityParam,
  context: SpaceAccessContext,
): SpaceAccessRow {
  const key = `${parsed.spaceType}|${authority}|${parsed.skey}`;
  const existing = map.get(key);
  if (existing) return existing;
  const authorityHandle =
    authority !== "*" && authority !== "self" && context.spaceHandles
      ? (context.spaceHandles[authority] ?? null)
      : undefined;
  const row: SpaceAccessRow = {
    key,
    level: spaceAccessLevel({
      spaceType: parsed.spaceType,
      authority,
    }),
    type: parsed.spaceType,
    ...(space ? { space } : {}),
    authority,
    ...(authorityHandle !== undefined ? { authorityHandle } : {}),
    skey: parsed.skey,
    read: false,
    readSelf: false,
    manage: new Set(),
    writes: new Map(),
  };
  map.set(key, row);
  return row;
}

function recordSpaceWrites(
  row: SpaceAccessRow,
  parsed: SpacePermission,
  space: SpaceDeclaration | undefined,
): void {
  const hasCreate = parsed.action.includes("create");
  const hasUpdate = parsed.action.includes("update");
  const hasDelete = parsed.action.includes("delete");
  if (!hasCreate && !hasUpdate && !hasDelete) return;
  // A grant without collections writes to those its type declares, which the
  // provider looks up again for the token. Without that declaration here the
  // targets are unknown, so say "any" instead of read-only.
  const targets: readonly SpaceCollectionParam[] | undefined =
    parsed.collection ??
    (space || parsed.spaceType === "*" ? undefined : ["*"]);
  if (!targets) return;
  for (const coll of targets) {
    const cell: SpaceWriteCell = row.writes.get(coll) ?? {
      create: false,
      update: false,
      delete: false,
    };
    if (hasCreate) cell.create = true;
    if (hasUpdate) cell.update = true;
    if (hasDelete) cell.delete = true;
    row.writes.set(coll, cell);
  }
}

export function buildSpaceAccessRows(
  permissions: Iterable<SpacePermission>,
  context: SpaceAccessContext = {},
): SpaceAccessRow[] {
  const map = new Map<string, SpaceAccessRow>();

  for (const raw of permissions) {
    const space =
      raw.spaceType !== "*" ? context.spaces?.[raw.spaceType] : undefined;

    // Apply space declaration defaults before rendering.
    const parsed = space?.collections?.length
      ? raw.withDefaultCollections(
          space.collections as readonly SpaceCollectionParam[],
        )
      : raw;

    const authority: SpaceAuthorityParam =
      context.userDid != null && parsed.authority === context.userDid
        ? "self"
        : parsed.authority;

    const row = ensureSpaceAccessRow(map, parsed, space, authority, context);
    if (parsed.action.includes("read")) row.read = true;
    if (parsed.action.includes("read_self")) row.readSelf = true;
    for (const op of parsed.manage ?? []) row.manage.add(op);
    recordSpaceWrites(row, parsed, space);
  }

  return Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
}

export function highestSpaceAccessLevel(
  rows: readonly SpaceAccessRow[],
): SpaceAccessLevel | null {
  let highest: SpaceAccessLevel | null = null;
  for (const { level } of rows) {
    if (
      highest == null ||
      SPACE_ACCESS_LEVELS.indexOf(level) > SPACE_ACCESS_LEVELS.indexOf(highest)
    )
      highest = level;
  }
  return highest;
}

/* The email permission as an optional grant (the reference's `consent-form.tsx`). */

function isAccountEmailScope(scope: string): boolean {
  const parsed = AccountPermission.fromString(scope);
  if (!parsed) return false;
  return parsed.matches({ attr: "email", action: "read" });
}

const isTransitionScope = (scope: string): boolean =>
  scope.startsWith("transition:");

/** Require the granular scope system to be able to unset the `account:email` scope. */
export const canUnsetEmail = (scope: string): boolean =>
  !scope.split(" ").some(isTransitionScope);

/** The scope without its email permissions. Anything else stays. */
export function withoutAccountEmailScopes(scope: string): string {
  return scope
    .split(" ")
    .filter((item) => !isAccountEmailScope(item))
    .join(" ");
}

/* Permission rows (the reference's `components/utils/scope-description.tsx`). */

const isBskyAppNsid = (nsid: string): boolean => nsid.startsWith("app.bsky.");
const isBskyChatNsid = (nsid: string): boolean => nsid.startsWith("chat.bsky.");
const isOfficialBlueskyAppviewServiceId = (aud: string): boolean =>
  aud === "did:web:bsky.app#bsky_appview";

function isBlueskySpecificNsid(nsid: string): boolean {
  return (
    nsid !== "*" &&
    (nsid === "com.atproto.moderation.createReport" ||
      isBskyAppNsid(nsid) ||
      isBskyChatNsid(nsid))
  );
}

function scopeEnablesChat(scope: string): boolean {
  if (scope === "transition:chat.bsky") return true;
  const rpc = RpcPermission.fromString(scope);
  if (!rpc) return false;
  // Official Bluesky chat is not hosted by the appview service
  if (isOfficialBlueskyAppviewServiceId(rpc.aud)) return false;
  return rpc.lxm.includes("*") || rpc.lxm.some(isBskyChatNsid);
}

/**
 * Whether the Chat row's words describe all of `scope`. One rpc scope can name
 * several methods; those outside chat are not in the row.
 */
function chatDescribes(scope: string): boolean {
  if (!scopeEnablesChat(scope)) return false;
  const rpc = RpcPermission.fromString(scope);
  return (
    !rpc || rpc.lxm.every((method) => method === "*" || isBskyChatNsid(method))
  );
}

function scopeEnablesBskyAppRepo(scope: string): boolean {
  if (scope === "transition:generic") return true;
  const repo = RepoPermission.fromString(scope);
  if (!repo) return false;
  return (
    repo.collection.includes("*") || repo.collection.some(isBlueskySpecificNsid)
  );
}

function scopeEnablesPrivateBskyAppMethods(scope: string): boolean {
  if (scope === "transition:generic") return true;
  const rpc = RpcPermission.fromString(scope);
  if (!rpc) return false;
  return (
    rpc.lxm.includes("app.bsky.actor.getPreferences") ||
    rpc.lxm.includes("app.bsky.graph.block") ||
    rpc.lxm.includes("app.bsky.graph.muteActor") ||
    rpc.lxm.includes("app.bsky.graph.muteActorList") ||
    rpc.lxm.includes("app.bsky.graph.muteThread") ||
    rpc.lxm.includes("app.bsky.graph.unmuteActor") ||
    rpc.lxm.includes("app.bsky.graph.unmuteActorList") ||
    rpc.lxm.includes("app.bsky.graph.unmuteThread") ||
    rpc.lxm.includes("app.bsky.graph.getMutes") ||
    rpc.lxm.includes("*")
  );
}

/**
 * True when every repo/rpc permission in the request targets Bluesky-specific
 * collections or methods (app.bsky.*, chat.bsky.*, com.atproto.moderation.
 * createReport), in which case the Bluesky and Chat rows cover them and the
 * generic per-collection details would be redundant.
 */
function hasOnlyBskyAppSpecificPermissions(
  permissions: ScopePermissionsTransition,
): boolean {
  if (permissions.allowsAccount({ attr: "repo", action: "manage" }))
    return false;

  let foundOne = false;

  for (const scope of permissions.scopes) {
    const rpc = RpcPermission.fromString(scope);
    if (rpc) {
      foundOne = true;
      if (isOfficialBlueskyAppviewServiceId(rpc.aud)) continue;
      if (rpc.lxm.every(isBlueskySpecificNsid)) continue;
      return false;
    }

    const repo = RepoPermission.fromString(scope);
    if (repo) {
      foundOne = true;
      if (repo.collection.every(isBlueskySpecificNsid)) continue;
      return false;
    }
  }

  return foundOne;
}

const CHECK: PermissionCell = { kind: "check" };
const BLANK: PermissionCell = { kind: "blank" };
const cell = (content: Inline, span?: number): PermissionCell => ({
  kind: "text",
  text: content,
  ...(span ? { span } : {}),
});
const mark = (allowed: boolean): PermissionCell => (allowed ? CHECK : BLANK);
const defined = <T>(value: T | undefined): value is T => value !== undefined;

/** A method, or "Any method". */
const lxm = (value: LxmParam): Inline =>
  value === "*" ? text("Any method") : [code(value)];

/** A collection, or "Any collection". */
const collection = (value: CollectionParam): Inline =>
  value === "*" ? text("Any collection") : [code(value)];

/** A service, by the name the reference gives it. */
function aud(value: AudParam): Inline {
  // A friendly name keeps the full audience for a hover.
  const title = { title: value };
  if (value.startsWith("did:web:api.bsky.app#"))
    return [part("Bluesky App services", title)];
  if (value.startsWith("did:web:api.bsky.chat#"))
    return [part("Bluesky Chat services", title)];
  if (value.startsWith("did:web:") && value.includes("#"))
    return [
      part("A service controlled by "),
      part(value.slice(8, value.indexOf("#")), { bold: true, ...title }),
    ];
  if (value === "*") return text("Any service");
  return [part(value, { code: true, ...title })];
}

/** What the data tables of a request list, so a row can report it. */
interface TabledScopes {
  readonly rpc: readonly string[];
  readonly repo: readonly string[];
  readonly blob: readonly string[];
}

function rpcMethodsTable(
  permissions: ScopePermissionsTransition,
): PermissionTable | undefined {
  const map = new Map<AudParam, Set<LxmParam>>();

  for (const scope of permissions.scopes) {
    const parsed = RpcPermission.fromString(scope);
    if (!parsed) continue;

    let set = map.get(parsed.aud);
    if (!set) {
      set = new Set();
      map.set(parsed.aud, set);
    }
    for (const value of parsed.lxm) set.add(value);
  }

  const entries = Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([audience, lxms]): [AudParam, readonly LxmParam[]] => [
      audience,
      lxms.has("*")
        ? ["*"]
        : Array.from(lxms).sort((a, b) => a.localeCompare(b)),
    ]);

  if (!entries.length) return undefined;
  return {
    head: [text("Call"), text("Towards")],
    rows: entries.flatMap(([audience, lxms]) =>
      lxms.map((value, index) => [
        cell(lxm(value)),
        index === 0 ? cell(aud(audience)) : BLANK,
      ]),
    ),
  };
}

function mergeRepoCollectionActions(
  map: Map<CollectionParam, SpaceWriteCell>,
  parsed: RepoPermission,
): void {
  for (const coll of parsed.collection) {
    const actions = map.get(coll);
    if (actions) {
      for (const action of parsed.action) actions[action] = true;
    } else {
      map.set(coll, {
        create: parsed.action.includes("create"),
        update: parsed.action.includes("update"),
        delete: parsed.action.includes("delete"),
      });
    }
  }
}

function blobAcceptTypes(permissions: ScopePermissionsTransition): string[] {
  if (permissions.hasTransitionGeneric) return ["*/*"];
  const accepts = new Set<string>();
  for (const scope of permissions.scopes) {
    const parsed = BlobPermission.fromString(scope);
    if (!parsed) continue;
    for (const mime of parsed.accept) accepts.add(mime);
  }
  if (accepts.has("*/*")) return ["*/*"];
  return Array.from(accepts).sort((a, b) => a.localeCompare(b));
}

function blobTable(
  permissions: ScopePermissionsTransition,
): PermissionTable | undefined {
  const accepts = blobAcceptTypes(permissions);
  if (!accepts.length) return undefined;
  return {
    head: [text("Data"), text("Allowed file types")],
    rows: [
      [
        cell(text("Blob storage")),
        cell(text(`Upload files (${accepts.join(", ")})`)),
      ],
    ],
  };
}

function repoTable(
  permissions: ScopePermissionsTransition,
  { includeBlob = true }: { includeBlob?: boolean } = {},
): { table: PermissionTable; blob: boolean } | undefined {
  const map = new Map<CollectionParam, SpaceWriteCell>();

  for (const scope of permissions.scopes) {
    const parsed = RepoPermission.fromString(scope);
    if (parsed) mergeRepoCollectionActions(map, parsed);
  }

  const hasBlobs = includeBlob && blobAcceptTypes(permissions).length > 0;

  if (!map.size) return undefined;

  const starActions = map.get("*");
  const entries = Array.from(map.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  return {
    blob: hasBlobs,
    table: {
      head: [text("Data"), text("Create"), text("Update"), text("Delete")],
      rows: [
        ...entries.map(([coll, actions]) => [
          cell(collection(coll)),
          mark(Boolean(starActions?.create || actions.create)),
          mark(Boolean(starActions?.update || actions.update)),
          mark(Boolean(starActions?.delete || actions.delete)),
        ]),
        ...(hasBlobs
          ? [[cell(text("Blob storage")), cell(text("Upload files"), 3)]]
          : []),
      ],
    },
  };
}

const parsesRpc = (value: string) => RpcPermission.fromString(value) != null;
const parsesRepo = (value: string) => RepoPermission.fromString(value) != null;
const parsesBlob = (value: string) => BlobPermission.fromString(value) != null;
const managesRepo = (value: string) => {
  const account = AccountPermission.fromString(value);
  return account?.attr === "repo" && account.action.includes("manage");
};

/**
 * The requested scopes the tables built from `permissions` list: every
 * method, every collection, and blob storage when its line is shown. Under
 * `transition:generic` the blob line stands for all blobs, which the broad
 * wording of the rows already describes.
 */
function tabledScopes(
  permissions: ScopePermissionsTransition,
  repo: ReturnType<typeof repoTable>,
): TabledScopes {
  const scopes = Array.from(permissions.scopes);
  return {
    rpc: scopes.filter(parsesRpc),
    repo: repo ? scopes.filter(parsesRepo) : [],
    blob:
      repo?.blob && !permissions.hasTransitionGeneric
        ? scopes.filter(parsesBlob)
        : [],
  };
}

/** The requested scopes a kind of permission covers. */
function scopesOfType(
  permissions: ScopePermissionsTransition,
  parses: (value: string) => boolean,
): string[] {
  return Array.from(permissions.scopes).filter(parses);
}

/** A row with the requested scopes it describes, in words or in its tables. */
interface Described {
  readonly row: PermissionRow;
  readonly scopes: readonly string[];
}
const described = (
  row: PermissionRow,
  scopes: readonly string[],
): Described => ({ row, scopes });
const concat = (a: readonly string[], b: readonly string[]) => [...a, ...b];

function writeTable(
  writes: ReadonlyMap<string, SpaceWriteCell>,
): PermissionTable {
  const entries = Array.from(writes.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const starWrites = writes.get("*");
  return {
    head: [text("Data"), text("Create"), text("Update"), text("Delete")],
    rows: entries.map(([coll, actions]) => [
      cell(collection(coll as CollectionParam)),
      mark(Boolean(starWrites?.create || actions.create)),
      mark(Boolean(starWrites?.update || actions.update)),
      mark(Boolean(starWrites?.delete || actions.delete)),
    ]),
  };
}

/** A space authority by its verified handle; an unverified one renders as `handle.invalid`. */
function spaceAuthority(
  did: string,
  handle: string | null | undefined,
): Inline {
  if (handle === undefined) return [code(did)];
  if (handle === null)
    return [part("handle.invalid", { danger: true, title: did })];
  return [part(handle, { bold: true, title: did })];
}

function spaceTypeLabel(
  type: string,
  space: SpaceDeclaration | undefined,
): Inline {
  return [bold(space?.title ?? type)];
}

/**
 * @param hideAuthority - The row's authority is already named around it (as
 * in a card titled after it), so only the space type is described.
 */
function spaceLabel(row: SpaceAccessRow, hideAuthority = false): Inline {
  const { type, space, authority, authorityHandle } = row;

  if (hideAuthority)
    return type === "*"
      ? text("All spaces")
      : sentence(spaceTypeLabel(type, space), text(" spaces"));

  if (authority === "self")
    return type === "*"
      ? text("All spaces you own")
      : sentence(spaceTypeLabel(type, space), text(" spaces you own"));

  if (authority === "*")
    return type === "*"
      ? text("All spaces on the network")
      : sentence(text("All "), spaceTypeLabel(type, space), text(" spaces"));

  return type === "*"
    ? sentence(
        text("All spaces on "),
        spaceAuthority(authority, authorityHandle),
      )
    : sentence(
        spaceTypeLabel(type, space),
        text(" spaces on "),
        spaceAuthority(authority, authorityHandle),
      );
}

function spaceBadges(row: SpaceAccessRow): readonly SpaceAccessBadge[] {
  const badges: SpaceAccessBadge[] = [];
  if (row.read) badges.push("read");
  else if (row.readSelf) badges.push("read-own");
  if (row.writes.size > 0) badges.push("write");
  if (row.manage.size > 0) badges.push("manage");
  if (!badges.length) badges.push("none");
  return badges;
}

// Beyond this many lines, the summary defers the rest to the details.
const SPACE_SUMMARY_MAX_LINES = 3;

/** One line per space, with its access as badges. */
function spaceSummary(
  rows: readonly SpaceAccessRow[],
  hideAuthority = false,
): SpaceSummaryLine[] {
  const shown =
    rows.length > SPACE_SUMMARY_MAX_LINES
      ? rows.slice(0, SPACE_SUMMARY_MAX_LINES - 1)
      : rows;
  const more = rows.length - shown.length;
  return [
    ...shown.map((row) => ({
      label: spaceLabel(row, hideAuthority),
      badges: spaceBadges(row),
    })),
    ...(more > 0 ? [{ label: text(`+${more} more`), badges: [] }] : []),
  ];
}

function spaceDetailNote(
  row: SpaceAccessRow,
): "read-only" | "none" | undefined {
  if (row.writes.size > 0 || row.manage.size > 0) return undefined;
  if (row.read) return "read-only";
  if (row.readSelf) return undefined;
  return "none";
}

function spaceManageLines(manage: ReadonlySet<string>): Inline[] {
  const lines: Inline[] = [];
  if (manage.has("create"))
    lines.push(sentence(bold("Create"), text(" spaces.")));
  if (manage.has("update"))
    lines.push(
      sentence(
        bold("Update"),
        text(" spaces: change their settings and members."),
      ),
    );
  if (manage.has("delete"))
    lines.push(sentence(bold("Delete"), text(" spaces.")));
  return lines;
}

function spaceDetails(
  rows: readonly SpaceAccessRow[],
  hideAuthority = false,
): SpaceDetailLine[] {
  return rows.map((row) => {
    const writes = row.writes;
    const note = spaceDetailNote(row);
    const showAuthority =
      !hideAuthority && row.authority !== "*" && row.authority !== "self";
    return {
      label: spaceLabel(row, hideAuthority),
      ...(showAuthority ? { authorityDid: row.authority } : {}),
      manage: spaceManageLines(row.manage),
      readOwnOnly: !row.read && row.readSelf,
      ...(note ? { note } : {}),
      ...(writes.size > 0 ? { writes: writeTable(writes) } : {}),
    };
  });
}

/**
 * Spaces of each named authority get a row of their own; every other space
 * shares one row, raised to `level`.
 */
function spaceRows(
  rows: readonly SpaceAccessRow[],
  level: PermissionLevel,
  scopes: readonly string[],
): Described[] {
  const authorities = new Map<string, SpaceAccessRow[]>();
  const broad: SpaceAccessRow[] = [];

  for (const row of rows) {
    if (row.level === "authority") {
      const list = authorities.get(row.authority);
      if (list) list.push(row);
      else authorities.set(row.authority, [row]);
    } else broad.push(row);
  }

  // The most alarming first, so a long list never hides it.
  broad.sort(
    (a, b) =>
      SPACE_ACCESS_LEVELS.indexOf(b.level) -
      SPACE_ACCESS_LEVELS.indexOf(a.level),
  );

  const explanation = text(
    "Spaces (such as group chats, forums, or shared albums) hold data that's only visible to their members. The application requests the following access:",
  );
  // Every space asked for is listed in the details of the first row.
  const [first, ...rest] = [
    ...Array.from(authorities, ([authority, authorityRows]): PermissionRow => ({
      icon: "spaces",
      title: sentence(
        text("Spaces on "),
        spaceAuthority(authority, authorityRows[0]?.authorityHandle),
      ),
      level: "default",
      detail: explanation,
      summary: spaceSummary(authorityRows, true),
      spaces: spaceDetails(authorityRows, true),
      authorityDid: authority,
    })),
    ...(broad.length > 0
      ? [
          {
            icon: "spaces",
            title: text("Spaces"),
            summary: spaceSummary(broad),
            level,
            warning:
              level === "danger"
                ? text("Every space and all of your personal data")
                : text("Spaces can hold personal data"),
            detail: explanation,
            spaces: spaceDetails(broad),
          } satisfies PermissionRow,
        ]
      : []),
  ];
  return first
    ? [described(first, scopes), ...rest.map((row) => described(row, []))]
    : [];
}

function emailRow(
  permissions: ScopePermissionsTransition,
  switchable: boolean,
): Described | undefined {
  const allowedAction = (["manage", "read"] as const).find((action) =>
    permissions.allowsAccount({ attr: "email", action }),
  );
  if (!allowedAction) return undefined;
  const row: PermissionRow = {
    icon: "email",
    title: text("Email"),
    description:
      allowedAction === "manage"
        ? text("Read and update your account's email address")
        : text("Read your account's email address"),
    level: "default",
    ...(switchable
      ? { emailSwitch: { name: "email", label: "Share email" } }
      : {}),
  };
  return described(row, [
    ...scopesOfType(permissions, isAccountEmailScope),
    ...scopesOfType(permissions, (value) => value === "transition:email"),
  ]);
}

function identityAttr(
  permissions: ScopePermissionsTransition,
): "*" | "handle" | null {
  if (permissions.allowsIdentity({ attr: "*" })) return "*";
  if (permissions.allowsIdentity({ attr: "handle" })) return "handle";
  return null;
}

function identityRow(
  permissions: ScopePermissionsTransition,
  level: PermissionLevel,
): Described | undefined {
  const attr = identityAttr(permissions);
  if (!attr) return undefined;
  const row: PermissionRow = {
    icon: "identity",
    title: text("Identity"),
    description:
      attr === "*"
        ? sentence(
            text("Manage your "),
            bold("full identity"),
            text(" including your "),
            bold("@handle"),
          )
        : sentence(text("Change your "), bold("@handle")),
    level,
    warning: text("Could permanently break or steal your account"),
    ...(attr === "*"
      ? {
          detail: sentence(
            text(
              "The application is asking for full control over your network identity, meaning that it could ",
            ),
            bold("permanently break"),
            text(", or even "),
            bold("steal"),
            text(
              ", your account. Only grant this permission to applications you really trust.",
            ),
          ),
        }
      : {}),
  };
  return described(
    row,
    scopesOfType(
      permissions,
      (value) => IdentityPermission.fromString(value) !== null,
    ),
  );
}

function accountRow(
  permissions: ScopePermissionsTransition,
): Described | undefined {
  // "account:email" is the email row; "account:repo?action=manage" is the repository row.
  if (!permissions.allowsAccount({ attr: "status", action: "manage" }))
    return undefined;
  return described(
    {
      icon: "account",
      title: text("Account"),
      description: text("Temporarily activate or deactivate your account"),
      level: "default",
    },
    scopesOfType(permissions, (value) => {
      const account = AccountPermission.fromString(value);
      return account?.attr === "status";
    }),
  );
}

/**
 * Whether the request grants broad write access to the account's repository
 * (any collection / "transition:generic"), as opposed to a handful of
 * specific app.bsky.* collections. Only broad access warrants the blanket
 * "profile, posts, likes and follows" wording; narrowly scoped requests must
 * not overstate what the application can do.
 *
 * The row describes the Bluesky collections and private methods its words
 * name and, when it shows tables, every scope they list.
 */
function blueskyDescription(
  hasBroadBskyAppRepo: boolean,
  hasBskyAppRepo: boolean,
  hasBskyAppRpc: boolean,
): Inline {
  if (hasBroadBskyAppRepo && hasBskyAppRpc)
    return text(
      "Manage your profile, posts, likes and follows as well as read your private preferences",
    );
  if (hasBroadBskyAppRepo)
    return text("Manage your profile, posts, likes and follows");
  if (hasBskyAppRepo && hasBskyAppRpc)
    return text(
      "Access specific parts of your Bluesky account and read your private preferences",
    );
  if (hasBskyAppRepo)
    return text("Access specific parts of your Bluesky account");
  return text("Read your private preferences");
}

function blueskyRow(
  permissions: ScopePermissionsTransition,
): Described | undefined {
  const hasBskyAppRepo = permissions.scopes.some(scopeEnablesBskyAppRepo);
  const hasBskyAppRpc = permissions.scopes.some(
    scopeEnablesPrivateBskyAppMethods,
  );
  const hasBroadBskyAppRepo =
    permissions.hasTransitionGeneric ||
    permissions.allowsRepo({ collection: "*", action: "create" }) ||
    permissions.allowsRepo({ collection: "*", action: "update" }) ||
    permissions.allowsRepo({ collection: "*", action: "delete" });
  // When the request only targets Bluesky-specific collections/methods, the
  // generic tables are suppressed; the accurate per-collection breakdown is
  // surfaced here instead.
  const showDetails =
    !hasBroadBskyAppRepo && hasOnlyBskyAppSpecificPermissions(permissions);

  if (!hasBskyAppRepo && !hasBskyAppRpc) return undefined;
  const methods = showDetails ? rpcMethodsTable(permissions) : undefined;
  const repo = showDetails ? repoTable(permissions) : undefined;
  const details = showDetails
    ? {
        detail: text(
          "The application requests the permissions necessary to perform the following actions on your Bluesky account:",
        ),
        tables: [methods, repo?.table].filter(defined),
      }
    : {};
  const row: PermissionRow = {
    icon: "bluesky",
    title: text("Bluesky"),
    description: blueskyDescription(
      hasBroadBskyAppRepo,
      hasBskyAppRepo,
      hasBskyAppRpc,
    ),
    level: "default",
    ...details,
  };
  const named = scopesOfType(
    permissions,
    (value) =>
      scopeEnablesBskyAppRepo(value) ||
      scopeEnablesPrivateBskyAppMethods(value),
  );
  const tabled = tabledScopes(permissions, repo);
  return described(
    row,
    showDetails
      ? concat(concat(named, tabled.rpc), concat(tabled.repo, tabled.blob))
      : named,
  );
}

function chatRow(
  permissions: ScopePermissionsTransition,
): Described | undefined {
  const enablesChat =
    permissions.hasTransitionChatBsky ||
    permissions.scopes.some(scopeEnablesChat);
  if (!enablesChat) return undefined;
  return described(
    {
      icon: "chat",
      title: text("Chat"),
      description: text("Read and send messages"),
      level: "default",
    },
    scopesOfType(permissions, chatDescribes),
  );
}

function includedIcon(nsid: string): PermissionIcon {
  if (isBskyAppNsid(nsid)) return "bluesky";
  if (isBskyChatNsid(nsid)) return "chat";
  if (nsid.startsWith("com.atproto.moderation.")) return "moderation";
  return "atom";
}

function includedDescription(
  nsid: string,
  permissionSet: LexiconPermissionSet | undefined,
): { description?: Inline } {
  if (permissionSet?.detail) return { description: text(permissionSet.detail) };
  if (permissionSet?.title) return { description: text(nsid) };
  return {};
}

/**
 * Tables shown in a permission-set card's details. Blob permissions are
 * rendered independently of repository collections so upload access and its
 * allowed file types are never dropped when a set grants no `repo:` scopes.
 */
export function includedRowTables(
  permissions: ScopePermissionsTransition,
): PermissionTable[] {
  const repo = repoTable(permissions, { includeBlob: false });
  return [
    rpcMethodsTable(permissions),
    repo?.table,
    blobTable(permissions),
  ].filter(defined);
}

function includedRows(
  includeScopes: readonly (readonly [IncludeScope, string])[],
  permissionSets: PermissionSets | undefined,
  spaceContext: SpaceAccessContext,
): Described[] {
  return includeScopes.map(([includeScope, requested]) => {
    const { nsid } = includeScope;
    const permissionSet = permissionSets?.[nsid];
    const permissions = permissionSet
      ? new ScopePermissionsTransition(includeScope.toScopes(permissionSet))
      : undefined;
    const row: PermissionRow = {
      icon: includedIcon(nsid),
      title: text(permissionSet?.title ?? nsid),
      // Do not use the "nsid" as the detail when it was already used as the title.
      ...includedDescription(nsid, permissionSet),
      level: "default",
      detail: text(
        "The application requests the permissions necessary to perform the following actions on your behalf:",
      ),
      tables: permissions ? includedRowTables(permissions) : [],
      ...(permissions
        ? {
            spaces: spaceDetails(
              buildSpaceAccessRows(
                listSpacePermissions(permissions.scopes),
                spaceContext,
              ),
            ),
          }
        : {}),
    };
    // Only a resolved set is described; otherwise it has no row of its own.
    return described(row, permissionSet ? [requested] : []);
  });
}

/**
 * Detailed repo and rpc permissions, unless the app only has app.bsky or
 * chat.bsky specific permissions, in which case the Bluesky and Chat rows
 * cover them. Space permissions are not covered by those rows, so they are
 * rendered by `spaceRows` regardless.
 */
function fineGrainedRows(permissions: ScopePermissionsTransition): Described[] {
  if (hasOnlyBskyAppSpecificPermissions(permissions)) return [];
  const rows: Described[] = [];
  const generic = permissions.hasTransitionGeneric;
  const repoScopes = scopesOfType(permissions, parsesRepo);
  const rpcScopes = scopesOfType(permissions, parsesRpc);
  const repo = repoTable(permissions);
  const methods = rpcMethodsTable(permissions);
  if (
    permissions.hasTransitionGeneric ||
    permissions.allowsAccount({ attr: "repo", action: "manage" }) ||
    (permissions.allowsRepo({ collection: "*", action: "create" }) &&
      permissions.allowsRepo({ collection: "*", action: "delete" }) &&
      permissions.allowsRepo({ collection: "*", action: "update" }))
  ) {
    rows.push(
      described(
        {
          icon: "repository",
          title: text("Repository"),
          description: text(
            "Create, update, and delete any public data linked to your account",
          ),
          level: "default",
        },
        // The broad wording covers blobs only under "transition:generic",
        // which never lists them.
        concat(
          concat(repoScopes, scopesOfType(permissions, managesRepo)),
          generic ? scopesOfType(permissions, parsesBlob) : [],
        ),
      ),
    );
  } else if (
    permissions.scopes.some((scope) => RepoPermission.fromString(scope) != null)
  ) {
    rows.push(
      described(
        {
          icon: "repository",
          title: text("Repository"),
          description: text("Publish changes"),
          level: "default",
          detail: text(
            "Your repository contains all the data publicly available on the AT Protocol network, such as Bluesky posts, likes, and follows. It also contains data created through other apps you've signed into using this account. The application requests the permissions necessary to publish the following changes to your repository:",
          ),
          tables: [repo?.table].filter(defined),
        },
        concat(
          tabledScopes(permissions, repo).repo,
          tabledScopes(permissions, repo).blob,
        ),
      ),
    );
  }

  if (generic) {
    rows.push(
      described(
        {
          icon: "authenticate",
          title: text("Authenticate"),
          description: sentence(
            text("Perform authenticated actions towards "),
            bold("any service"),
            text(" on your behalf"),
          ),
          level: "default",
        },
        concat(rpcScopes, ["transition:generic"]),
      ),
    );
  } else if (
    permissions.scopes.some((scope) => RpcPermission.fromString(scope) != null)
  ) {
    rows.push(
      described(
        {
          icon: "authenticate",
          title: text("Authenticate"),
          description: text("Perform actions on your behalf"),
          level: "default",
          detail: text(
            "The AT Protocol network uses an authentication mechanism that allows to uniquely identify users when communicating with external services. This is typically used to retrieve or update data linked to your account, such as chat messages, feeds or moderation content. The application requests the permissions necessary to perform the following authenticated actions on your behalf:",
          ),
          tables: [methods].filter(defined),
        },
        tabledScopes(permissions, repo).rpc,
      ),
    );
  }
  return rows;
}

/** A scope in plain words, for one that no row describes. */
export function describeScope(value: string): string {
  if (value === "atproto") return "Sign in with your AT Protocol account.";
  if (value === "transition:generic")
    return "Create, update, and delete any repository records, upload media, read and change preferences, and use most services except chat. This does not include account management.";
  if (value === "transition:email") return "Read your account email address.";
  if (value === "transition:chat.bsky")
    return "Call chat.bsky service methods.";
  const repo = RepoPermission.fromString(value);
  if (repo)
    return `Permitted record actions: ${repo.action.join(", ")} in ${repo.collection.join(", ")}.`;
  const rpc = RpcPermission.fromString(value);
  if (rpc) return `Call ${rpc.lxm.join(", ")} on ${rpc.aud}.`;
  const account = AccountPermission.fromString(value);
  if (account)
    return `${account.action.join(" and ")} account ${account.attr}.`;
  const identity = IdentityPermission.fromString(value);
  if (identity) return `Change identity ${identity.attr}.`;
  const blob = BlobPermission.fromString(value);
  if (blob) return `Upload media with types ${blob.accept.join(", ")}.`;
  const space = SpacePermission.fromString(value);
  if (space) {
    const type = space.spaceType === "*" ? "any type" : space.spaceType;
    const authority =
      space.authority === "*" ? "any authority" : space.authority;
    return `Permitted space actions: ${space.action.join(", ")} in spaces of ${type} from ${authority}.`;
  }
  return "A permission this screen does not recognize.";
}

/**
 * The rows of the consent screen for `scope`, in the reference's order:
 * Email, Identity, Account, Bluesky, Chat, permission sets, Repository,
 * Authenticate, Spaces, then any scope no row describes. Only `atproto` asks
 * for nothing but sign-in, so it alone shows no row.
 */
export function describePermissions(
  scope: string | undefined,
  context: ConsentContext,
  trust: ClientTrust,
): PermissionDescription {
  const requested = scope ?? "";
  // Each permission set once, with the scope that asked for it.
  const includeScopes: [IncludeScope, string][] = [];
  for (const value of requested.split(" ")) {
    const include = IncludeScope.fromString(value);
    if (include) includeScopes.push([include, value]);
  }
  const permissions = new ScopePermissionsTransition(requested);
  const spaceContext: SpaceAccessContext = {
    ...(context.spaces ? { spaces: context.spaces } : {}),
    ...(context.spaceHandles ? { spaceHandles: context.spaceHandles } : {}),
    ...(context.userDid ? { userDid: context.userDid } : {}),
  };
  // Only the spaces asked for directly. Those a permission set carries are
  // described by its own card and never warn, even when broad: the set can
  // only grant its own space types, and its publisher vouches for them.
  const directSpaces = buildSpaceAccessRows(
    listSpacePermissions(permissions.scopes),
    spaceContext,
  );
  // The same levels `hasDangerousPermissions` reads, so a row is never raised
  // to `danger` without the consent form asking for acknowledgment.
  const levels = permissionLevels(permissions, directSpaces, trust);

  if (permissions.scopes.size === 0) return { rows: [], uncovered: [] };
  if (permissions.scopes.size === 1 && permissions.scopes.has("atproto"))
    return { rows: [], uncovered: [] };

  const spaceScopes = Array.from(permissions.scopes).filter(
    (value) => SpacePermission.fromString(value) != null,
  );
  const describedRows = [
    emailRow(permissions, canUnsetEmail(requested)),
    identityRow(permissions, levels.identity),
    accountRow(permissions),
    blueskyRow(permissions),
    chatRow(permissions),
    ...includedRows(includeScopes, context.permissionSets, spaceContext),
    ...fineGrainedRows(permissions),
    ...spaceRows(directSpaces, levels.spaces, spaceScopes),
  ].filter(defined);
  const rows = describedRows.map((entry) => entry.row);

  // What the rows describe, by their own account of it: never an icon.
  const describedScopes = new Set(
    describedRows.flatMap((entry) => entry.scopes),
  );
  const uncovered = Array.from(new Set(requested.split(" "))).filter(
    (value) => value && value !== "atproto" && !describedScopes.has(value),
  );
  return {
    rows: uncovered.length
      ? [
          ...rows,
          {
            icon: "other",
            title: text("Other permissions"),
            description: text(
              "Permissions this screen cannot describe in plain words. Read them in the technical details before you authorize.",
            ),
            level: "default",
            tables: [
              {
                head: [text("Permission"), text("What it allows")],
                rows: uncovered.map((value) => [
                  cell([code(value)]),
                  cell(text(describeScope(value))),
                ]),
              },
            ],
          },
        ]
      : rows,
    uncovered,
  };
}
