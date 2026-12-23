import assert from "node:assert/strict";
import test from "node:test";
import {
  RpcPermission,
  RepoPermission,
  BlobPermission,
  ScopePermissionsTransition,
} from "@atproto/oauth-scopes";
import {
  SPACE_ACCESS_LEVELS,
  buildSpaceAccessRows,
  canUnsetEmail,
  describePermissions,
  hasDangerousPermissions,
  highestSpaceAccessLevel,
  includedRowTables,
  withoutAccountEmailScopes,
} from "../../../dist/src/features/oauth-authorization/permissions.js";
import {
  describeClient,
  httpsUrl,
  signInClient,
} from "../../../dist/src/features/oauth-authorization/client-name.js";

const untrusted = { clientTrusted: false, clientFirstParty: false };
const flat = (inline) => inline.map((part) => part.text).join("");
const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const rows = (scope, context = {}, trust = untrusted) =>
  describePermissions(scope, context, trust).rows;
test("a space grant whose declaration is missing is never shown as read-only", () => {
  // The provider adds the declared collections to the token, so this grant can
  // write even though the scope names no collection.
  const scope = "atproto space:com.example.room";
  const [undeclared] = rows(scope, { userDid: did });
  assert.deepEqual(undeclared.summary[0].badges, ["read", "write"]);
  assert.equal(undeclared.spaces[0].note, undefined);
  assert.equal(
    flat(undeclared.spaces[0].writes.rows[0][0].text),
    "Any collection",
  );
  // A declaration without collections, a read-only grant, and a grant over
  // every type (which can declare none) write nothing.
  const declared = { spaces: { "com.example.room": { collections: [] } } };
  for (const [value, context] of [
    [scope, declared],
    [`${scope}?action=read`, {}],
    ["atproto space:*?authority=self", {}],
  ]) {
    const [row] = rows(value, context);
    assert.deepEqual(row.summary[0].badges, ["read"], value);
    assert.equal(row.spaces[0].note, "read-only", value);
  }
});

test("a typical request's four scopes produce the reference's rows, in order and wording", () => {
  const described = rows(
    "atproto transition:generic identity:handle account:email",
  );
  assert.deepEqual(
    described.map((row) => [
      row.icon,
      flat(row.title),
      flat(row.description ?? []),
    ]),
    [
      ["email", "Email", "Read your account's email address"],
      ["identity", "Identity", "Change your @handle"],
      [
        "bluesky",
        "Bluesky",
        "Manage your profile, posts, likes and follows as well as read your private preferences",
      ],
      [
        "repository",
        "Repository",
        "Create, update, and delete any public data linked to your account",
      ],
      [
        "authenticate",
        "Authenticate",
        "Perform authenticated actions towards any service on your behalf",
      ],
    ],
  );
  assert.equal(described[1].description[1].bold, true, "@handle is bold");
  assert.equal(described[1].description[0].text, "Change your ");
  assert.ok(described.every((row) => row.level === "default"));
});

test("sign-in alone asks for nothing but the account, and an empty scope for nothing", () => {
  assert.deepEqual(rows("atproto"), []);
  assert.deepEqual(rows(""), []);
  assert.deepEqual(rows(undefined), []);
});

test("full identity control is dangerous unless the provider's own trusted app asks", () => {
  assert.equal(
    hasDangerousPermissions("atproto identity:handle", untrusted),
    false,
  );
  assert.equal(hasDangerousPermissions("atproto identity:*", untrusted), true);
  assert.equal(
    hasDangerousPermissions("atproto identity:*", {
      clientTrusted: true,
      clientFirstParty: false,
    }),
    true,
  );
  assert.equal(
    hasDangerousPermissions("atproto identity:*", {
      clientTrusted: true,
      clientFirstParty: true,
    }),
    false,
  );
  const [identity] = rows("atproto identity:*", {}, untrusted);
  assert.equal(identity.level, "danger");
  assert.equal(
    flat(identity.warning),
    "Could permanently break or steal your account",
  );
  assert.match(
    flat(identity.detail),
    /^The application is asking for full control/,
  );
  // The same levels the rows show decide the acknowledgment.
  const [handle] = rows("atproto identity:handle");
  assert.equal(handle.level, "default");
  assert.equal(handle.detail, undefined);
});

test("spaces across the network need the acknowledgment, one authority's spaces do not", () => {
  const network = "atproto space:*?authority=*&action=read";
  const own = "atproto space:*?authority=self&action=read";
  const authority = `atproto space:chat.example.room?authority=${did}&action=read`;
  assert.equal(hasDangerousPermissions(network, untrusted), true);
  assert.equal(hasDangerousPermissions(own, untrusted), false);
  assert.equal(hasDangerousPermissions(authority, untrusted), false);
  const [broad] = rows(network);
  assert.equal(broad.level, "danger");
  assert.equal(
    flat(broad.warning),
    "Every space and all of your personal data",
  );
  assert.equal(flat(broad.summary[0].label), "All spaces on the network");
  assert.deepEqual(broad.summary[0].badges, ["read"]);
  // The user's own spaces are one broad row at caution.
  const [mine] = rows(own, { userDid: did });
  assert.equal(mine.level, "caution");
  assert.equal(flat(mine.warning), "Spaces can hold personal data");
  assert.equal(flat(mine.summary[0].label), "All spaces you own");
});

test("space access rows merge by type, authority and key, and rate the broadest grant", () => {
  assert.deepEqual(buildSpaceAccessRows([]), []);
  const rowsBuilt = describePermissions(
    `atproto space:chat.example.room?authority=${did}&action=read space:chat.example.room?authority=did:plc:bbbbbbbbbbbbbbbbbbbbbbbb&action=read space:chat.example.forum?authority=*&action=read_self`,
    {
      spaces: { "chat.example.room": { title: "Chat Room", collections: [] } },
      spaceHandles: {
        [did]: "spaces.example.com",
      },
    },
    untrusted,
  ).rows;
  // A named authority gets its own row, named by its verified handle; the
  // unverified one reads handle.invalid; then the broad rows, most alarming first.
  assert.deepEqual(
    rowsBuilt.map((row) => flat(row.title)),
    ["Spaces on spaces.example.com", "Spaces on handle.invalid", "Spaces"],
  );
  assert.equal(rowsBuilt[0].authorityDid, did);
  assert.equal(flat(rowsBuilt[0].summary[0].label), "Chat Room spaces");
  assert.deepEqual(rowsBuilt[0].summary[0].badges, ["read"]);
  assert.equal(
    flat(rowsBuilt[2].summary[0].label),
    "All chat.example.forum spaces",
  );
  assert.deepEqual(rowsBuilt[2].summary[0].badges, ["read-own"]);
  assert.deepEqual(
    [...(rowsBuilt[2].spaces[0].writes?.rows ?? [])],
    [],
    "no writes, so no table",
  );
  assert.equal(rowsBuilt[2].spaces[0].note, undefined);
  assert.equal(rowsBuilt[2].level, "caution");
  // Levels order from one authority to the whole network.
  assert.deepEqual(SPACE_ACCESS_LEVELS, ["authority", "broad", "universal"]);
  assert.equal(
    highestSpaceAccessLevel([{ level: "authority" }, { level: "broad" }]),
    "broad",
  );
});

test("the email permission can be switched off only without transition scopes", () => {
  assert.equal(canUnsetEmail("atproto account:email"), true);
  assert.equal(
    canUnsetEmail("atproto transition:generic account:email"),
    false,
  );
  assert.equal(
    withoutAccountEmailScopes("atproto account:email identity:handle"),
    "atproto identity:handle",
  );
  assert.equal(
    withoutAccountEmailScopes(
      "atproto account:email?action=manage identity:handle",
    ),
    "atproto identity:handle",
  );
  assert.equal(
    withoutAccountEmailScopes("atproto transition:email identity:handle"),
    "atproto transition:email identity:handle",
  );
  // The row carries the switch only when the request allows it.
  assert.deepEqual(rows("atproto account:email")[0].emailSwitch, {
    name: "email",
    label: "Share email",
  });
  assert.equal(
    rows("atproto transition:generic account:email")[0].emailSwitch,
    undefined,
  );
  assert.equal(
    flat(rows("atproto account:email?action=manage")[0].description),
    "Read and update your account's email address",
  );
});

const appview = "aud=did:web:api.bsky.app%23bsky_appview";
const chatService = "aud=did:web:api.bsky.chat%23bsky_chat";
const icons = (scope, context = {}) =>
  describePermissions(scope, context, untrusted).rows.map((row) => row.icon);
const otherRow = (scope, context = {}) =>
  describePermissions(scope, context, untrusted).rows.find(
    (row) => row.icon === "other",
  );
const cellText = (table) =>
  table.rows.map((cells) =>
    cells.map((cell) => (cell.kind === "text" ? flat(cell.text) : cell.kind)),
  );

// What a row says about a scope, read from the rows alone: whether any table
// shown names the scope's method, collection or "Blob storage".
const namedInTables = (description, scope) => {
  const named =
    RpcPermission.fromString(scope)?.lxm[0] ??
    RepoPermission.fromString(scope)?.collection[0] ??
    (BlobPermission.fromString(scope) ? "Blob storage" : undefined);
  if (!named) return false;
  return description.rows.some((row) =>
    (row.tables ?? []).some((table) =>
      cellText(table).some((cells) => cells.includes(named)),
    ),
  );
};

test("a scope a shown row does not mention is listed under other permissions, not hidden by a similar icon", () => {
  // Only the Chat row's words mention chat; a Bluesky read method is not in it.
  const scope = `atproto rpc:chat.bsky.convo.getLog?${chatService} rpc:app.bsky.feed.getTimeline?${appview}`;
  const described = describePermissions(scope, {}, untrusted);
  assert.deepEqual(
    described.rows.map((row) => flat(row.title)),
    ["Chat", "Other permissions"],
  );
  assert.deepEqual(described.uncovered, [
    `rpc:app.bsky.feed.getTimeline?${appview}`,
  ]);
  const other = otherRow(scope);
  assert.deepEqual(cellText(other.tables[0]), [
    [
      `rpc:app.bsky.feed.getTimeline?${appview}`,
      "Call app.bsky.feed.getTimeline on did:web:api.bsky.app#bsky_appview.",
    ],
  ]);
  // A permission set's table lists the set's own blobs, not one asked for directly.
  const sets = {
    "app.example.feed": {
      type: "permission-set",
      title: "Example Feeds",
      detail: "Read and write feed generators",
      permissions: [
        { type: "permission", resource: "blob", accept: ["image/png"] },
      ],
    },
  };
  const withBlob = describePermissions(
    "atproto include:app.example.feed blob:*/*",
    { permissionSets: sets },
    untrusted,
  );
  assert.deepEqual(withBlob.uncovered, ["blob:*/*"]);
  assert.deepEqual(
    icons("atproto include:app.example.feed blob:*/*", {
      permissionSets: sets,
    }),
    ["atom", "other"],
  );
  assert.deepEqual(cellText(withBlob.rows.at(-1).tables[0]), [
    ["blob:*/*", "Upload media with types */*."],
  ]);
});

test("permission-set tables list blob upload access and allowed file types independently of repo scopes", () => {
  const blobOnly = includedRowTables(
    new ScopePermissionsTransition("atproto blob:video/mp4 blob:image/png"),
  );
  assert.equal(blobOnly.length, 1);
  assert.deepEqual(
    blobOnly[0].head.map((heading) => flat(heading)),
    ["Data", "Allowed file types"],
  );
  assert.deepEqual(cellText(blobOnly[0]), [
    ["Blob storage", "Upload files (image/png, video/mp4)"],
  ]);

  const mixed = includedRowTables(
    new ScopePermissionsTransition(
      "atproto repo:app.example.post?action=create blob:image/*",
    ),
  );
  assert.equal(mixed.length, 2);
  assert.deepEqual(cellText(mixed[0]), [
    ["app.example.post", "check", "blank", "blank"],
  ]);
  assert.deepEqual(cellText(mixed[1]), [
    ["Blob storage", "Upload files (image/*)"],
  ]);

  const wildcard = includedRowTables(
    new ScopePermissionsTransition("atproto blob:*/* blob:image/png"),
  );
  assert.deepEqual(cellText(wildcard[0]), [
    ["Blob storage", "Upload files (*/*)"],
  ]);
});

test("one scope naming a chat method and another method is not described by the Chat row alone", () => {
  const scope =
    "rpc?lxm=chat.bsky.convo.getLog&lxm=app.bsky.feed.getTimeline&aud=*";
  const { rows: shown, uncovered } = describePermissions(
    `atproto ${scope}`,
    {},
    untrusted,
  );
  assert.deepEqual(uncovered, [scope]);
  assert.deepEqual(
    shown.map((row) => row.icon),
    ["chat", "other"],
  );
});

test("a scope already in a shown table gets no second row", () => {
  assert.deepEqual(icons("atproto account:repo?action=manage"), ["repository"]);
  const scope = "atproto repo:app.bsky.feed.post blob:image/*";
  const described = describePermissions(scope, {}, untrusted);
  assert.deepEqual(
    described.rows.map((row) => row.icon),
    ["bluesky"],
  );
  assert.deepEqual(described.uncovered, []);
  assert.deepEqual(cellText(described.rows[0].tables[0]), [
    ["app.bsky.feed.post", "check", "check", "check"],
    ["Blob storage", "Upload files"],
  ]);
});

test("every requested scope is described by a row or listed, never both", () => {
  const sets = {
    "app.example.feed": {
      type: "permission-set",
      title: "Example Feeds",
      detail: "Read and write feed generators",
      permissions: [
        {
          type: "permission",
          resource: "rpc",
          aud: "*",
          lxm: ["app.example.feed.getFeedGenerator"],
        },
      ],
    },
  };
  const cases = [
    ["atproto account:email", []],
    ["atproto account:email?action=manage", []],
    ["atproto transition:email", []],
    ["atproto identity:handle", []],
    ["atproto identity:*", []],
    ["atproto identity:did", ["identity:did"]],
    ["atproto account:status?action=manage", []],
    ["atproto account:session", ["account:session"]],
    ["atproto transition:generic", []],
    ["atproto transition:generic blob:image/*", []],
    ["atproto blob:image/*", ["blob:image/*"]],
    ["atproto repo:app.bsky.feed.post?action=create blob:image/*", []],
    ["atproto repo:com.example.note?action=create", []],
    ["atproto repo:com.example.note?action=create blob:image/*", []],
    ["atproto repo:*?action=create", []],
    ["atproto rpc:com.example.write?aud=*", []],
    [`atproto rpc:app.bsky.actor.getPreferences?${appview}`, []],
    [`atproto rpc:chat.bsky.convo.sendMessage?${chatService}`, []],
    [
      `atproto rpc:app.bsky.feed.getTimeline?${appview}`,
      [`rpc:app.bsky.feed.getTimeline?${appview}`],
    ],
    ["atproto transition:chat.bsky", []],
    ["atproto space:chat.example.room?authority=*&action=read", []],
    ["atproto space:*?authority=*&action=read", []],
    ["atproto include:app.example.feed", ["include:app.example.feed"], {}],
    ["atproto include:app.example.feed", [], { permissionSets: sets }],
    [
      "atproto include:app.example.feed blob:*/*",
      ["blob:*/*"],
      { permissionSets: sets },
    ],
    [
      `atproto rpc:com.example.write?aud=* repo:com.example.note?action=create blob:image/* space:x.y.z?authority=*&action=read account:email identity:handle account:status?action=manage`,
      [],
      {},
    ],
    [
      `atproto rpc:chat.bsky.convo.getLog?${chatService} rpc:app.bsky.feed.getTimeline?${appview}`,
      [`rpc:app.bsky.feed.getTimeline?${appview}`],
    ],
  ];
  for (const [scope, uncovered, context = {}] of cases) {
    const described = describePermissions(scope, context, untrusted);
    assert.deepEqual(described.uncovered, uncovered, scope);
    const listed = otherRow(scope, context);
    if (uncovered.length) {
      assert.deepEqual(
        cellText(listed.tables[0]).map(([name]) => name),
        uncovered,
        scope,
      );
    } else {
      assert.equal(listed, undefined, scope);
    }
    for (const value of scope.split(" ").slice(1)) {
      if (namedInTables(described, value))
        assert.equal(described.uncovered.includes(value), false, scope);
    }
  }
});

test("data tables, space types and services match the reference", () => {
  const repository = describePermissions(
    "atproto repo:com.example.note?action=create blob:image/*",
    {},
    untrusted,
  ).rows[0];
  assert.deepEqual(
    repository.tables[0].head.map((heading) => flat(heading)),
    ["Data", "Create", "Update", "Delete"],
  );
  const spaces = describePermissions(
    `atproto space:chat.example.room?authority=${did}&collection=chat.example.message&action=create&action=update`,
    // No declaration: the type is shown bold, as the reference does.
    { spaceHandles: { [did]: "spaces.example.com" } },
    untrusted,
  ).rows[0];
  assert.equal(spaces.spaces[0].writes.head[0][0].text, "Data");
  assert.equal(spaces.spaces[0].label[0].text, "chat.example.room");
  assert.equal(spaces.spaces[0].label[0].bold, true);
  const methods = describePermissions(
    `atproto rpc:app.bsky.actor.getPreferences?${appview}`,
    {},
    untrusted,
  ).rows[0].tables[0];
  assert.equal(methods.rows[0][1].text[0].text, "Bluesky App services");
  assert.equal(
    methods.rows[0][1].text[0].title,
    "did:web:api.bsky.app#bsky_appview",
  );
  const service = describePermissions(
    "atproto rpc:com.example.write?aud=did:web:example.com%23svc",
    {},
    untrusted,
  ).rows.find((row) => row.icon === "authenticate").tables[0];
  assert.equal(
    flat(service.rows[0][1].text),
    "A service controlled by example.com",
  );
  assert.equal(service.rows[0][1].text[1].title, "did:web:example.com#svc");
});

test("every scope no row covers is still listed, never dropped", () => {
  const described = describePermissions(
    "atproto blob:image/* unknown:scope include:app.example.feed",
    {},
    untrusted,
  );
  assert.deepEqual(described.uncovered, [
    "blob:image/*",
    "unknown:scope",
    "include:app.example.feed",
  ]);
  const other = described.rows.at(-1);
  assert.equal(flat(other.title), "Other permissions");
  assert.deepEqual(
    other.tables[0].rows.map(([scope, meaning]) => [
      flat(scope.text),
      flat(meaning.text),
    ]),
    [
      ["blob:image/*", "Upload media with types image/*."],
      ["unknown:scope", "A permission this screen does not recognize."],
      [
        "include:app.example.feed",
        "A permission this screen does not recognize.",
      ],
    ],
  );
  // A permission set the provider resolved gets the reference's own row.
  const permissionSets = {
    "app.example.feed": {
      type: "permission-set",
      title: "Example Feeds",
      detail: "Read and write feed generators",
      permissions: [
        {
          type: "permission",
          resource: "rpc",
          aud: "*",
          lxm: ["app.example.feed.getFeedGenerator"],
        },
      ],
    },
  };
  const withSet = describePermissions(
    "atproto include:app.example.feed",
    { permissionSets },
    untrusted,
  );
  assert.deepEqual(withSet.uncovered, []);
  const [set] = withSet.rows;
  assert.deepEqual(
    [set.icon, flat(set.title), flat(set.description), flat(set.detail)],
    [
      "atom",
      "Example Feeds",
      "Read and write feed generators",
      "The application requests the permissions necessary to perform the following actions on your behalf:",
    ],
  );
  assert.equal(
    flat(set.tables[0].rows[0][0].text),
    "app.example.feed.getFeedGenerator",
  );
  // Known scopes are covered by their rows.
  assert.deepEqual(
    describePermissions(
      "atproto rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app%23bsky_appview repo:app.bsky.feed.post?action=create",
      {},
      untrusted,
    ).uncovered,
    [],
  );
});

test("narrow Bluesky requests are described precisely and broad ones in one line", () => {
  const narrow = rows("atproto repo:app.bsky.feed.post?action=create");
  assert.equal(
    flat(narrow[0].description),
    "Access specific parts of your Bluesky account",
  );
  assert.match(
    flat(narrow[0].detail),
    /following actions on your Bluesky account/,
  );
  const [collection, create, update, remove] = narrow[0].tables.at(-1).rows[0];
  assert.equal(flat(collection.text), "app.bsky.feed.post");
  assert.deepEqual(
    [create, update, remove].map((cell) => cell.kind),
    ["check", "blank", "blank"],
  );
  const methods = rows(
    "atproto rpc:com.example.write?aud=* rpc:app.bsky.actor.getPreferences?aud=did:web:api.bsky.app%23bsky_appview",
  );
  assert.equal(
    flat(methods.at(-1).description),
    "Perform actions on your behalf",
  );
  assert.deepEqual(
    methods
      .at(-1)
      .tables[0].rows.map((cells) =>
        cells.map((cell) =>
          cell.kind === "text" ? flat(cell.text) : cell.kind,
        ),
      ),
    [
      ["com.example.write", "Any service"],
      ["app.bsky.actor.getPreferences", "Bluesky App services"],
    ],
  );
});

test("an application is named by its declared name only when trusted", () => {
  const id = "https://certified.app/.well-known/oauth-client-metadata.json";
  assert.deepEqual(
    describeClient({ clientId: id, name: "Evil", trusted: false }),
    [{ text: "An application" }],
  );
  assert.deepEqual(
    describeClient({ clientId: id, name: "Certified", trusted: true }),
    [{ text: "Certified" }],
  );
  // A trusted client without a usable name is as anonymous as any other.
  assert.deepEqual(describeClient({ clientId: id, name: " ", trusted: true }), [
    { text: "An application" },
  ]);
  // A loopback client runs on the person's own device.
  assert.deepEqual(
    describeClient({
      clientId: "http://localhost?scope=atproto",
      trusted: false,
    }),
    [{ text: "An application on your device" }],
  );
  assert.deepEqual(describeClient({ clientId: "client-id", trusted: false }), [
    { text: "An application" },
  ]);
  // The sign-in subtitle: the name when trusted, otherwise the host.
  assert.equal(
    signInClient({ clientId: id, name: "Evil", trusted: false }),
    "certified.app",
  );
  assert.equal(
    signInClient({ clientId: id, name: "Certified", trusted: true }),
    "Certified",
  );
  assert.equal(
    signInClient({ clientId: "http://127.0.0.1:8080/cb", trusted: false }),
    "an application on your device",
  );
  assert.equal(
    signInClient({ clientId: "client-id", trusted: false }),
    "client-id",
  );
  // Only an absolute https URL without credentials becomes a link.
  assert.equal(
    httpsUrl("https://client.example/tos"),
    "https://client.example/tos",
  );
  assert.equal(httpsUrl("http://client.example/tos"), undefined);
  assert.equal(httpsUrl("https://user:pass@client.example/tos"), undefined);
  assert.equal(httpsUrl("javascript:alert(1)"), undefined);
  assert.equal(httpsUrl(42), undefined);
});
