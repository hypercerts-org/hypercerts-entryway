import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { forkRevision, routes } from "./outgoing-moover-gate.mjs";
import {
  directoryOrigin,
  forkSurface,
  originRoles,
  provenanceSources,
  spacesModes,
} from "./outgoing-moover-fork-surface.mjs";

const linePattern = /^\d+(-\d+)?(,\d+(-\d+)?)*$/;

function assertProvenance(entries, where) {
  assert.ok(
    Array.isArray(entries) && entries.length > 0,
    `${where} has provenance`,
  );
  for (const entry of entries) {
    assert.deepEqual(
      Object.keys(entry).sort(),
      ["file", "line", "source"],
      `${where} provenance keys`,
    );
    assert.ok(provenanceSources.includes(entry.source), `${where} source`);
    assert.ok(
      typeof entry.file === "string" && entry.file.length > 0,
      `${where} file`,
    );
    assert.match(String(entry.line), linePattern, `${where} line`);
    if (entry.source === "fork")
      assert.match(
        entry.file,
        /^(web-ui|packages\/moover)\//,
        `${where} fork file`,
      );
  }
}

// Every object that states a rule, selector, text or risk, found anywhere in
// the table, must carry provenance. The walk is structural so that a new
// entry cannot be added without it.
const ruleKeys = [
  "selector",
  "role",
  "text",
  "risk",
  "pathname",
  "package",
  "method",
];
function collectRules(node, path, found) {
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      collectRules(child, `${path}[${index}]`, found),
    );
    return found;
  }
  if (node && typeof node === "object") {
    if (ruleKeys.some((key) => key in node)) found.push([path, node]);
    for (const [key, child] of Object.entries(node))
      if (!key.toLowerCase().endsWith("provenance"))
        collectRules(child, `${path}.${key}`, found);
  }
  return found;
}

// A rule-bearing primitive (a path, prefix, selector, method, origin, role or
// text) may only live in an object that carries provenance. A bare string
// beside the objects, such as a path prefix, would admit a request with none.
const ruleBearingKey = /path|prefix|selector|method|origin|role|text/i;
function collectBareRules(node, path, found) {
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      collectBareRules(child, `${path}[${index}]`, found),
    );
    return found;
  }
  if (node && typeof node === "object") {
    const carriesProvenance = Array.isArray(node.provenance);
    for (const [key, child] of Object.entries(node)) {
      if (key.toLowerCase().endsWith("provenance")) continue;
      const primitive = (value) => value === null || typeof value !== "object";
      const bare =
        primitive(child) || (Array.isArray(child) && child.every(primitive));
      if (bare && ruleBearingKey.test(key) && !carriesProvenance)
        found.push(`${path}.${key}`);
      collectBareRules(child, `${path}.${key}`, found);
    }
  }
  return found;
}

test("the surface is bound to the gate's fork revision", () => {
  const source = readFileSync(
    new URL("./outgoing-moover-fork-surface.mjs", import.meta.url),
    "utf8",
  );
  // The surface keeps the revision it was derived at; it never reads the
  // gate's value, so the comparison below is between two separate sources.
  assert.ok(!/outgoing-moover-gate/.test(source));
  assert.equal(forkSurface.forkRevision, forkRevision);
  assert.match(forkSurface.forkRevision, /^[a-f0-9]{40}$/);
});

test("no rule-bearing primitive stands outside an object with provenance", () => {
  assert.deepEqual(
    Object.entries(forkSurface)
      .filter(([, value]) => value === null || typeof value !== "object")
      .map(([key]) => key),
    ["forkRevision"],
    "the only bare top-level value is the revision",
  );
  assert.deepEqual(collectBareRules(forkSurface, "forkSurface", []), []);
  // The walk itself rejects the shape it exists to refuse.
  assert.deepEqual(
    collectBareRules({ forkFormPostPathPrefix: "/moover" }, "probe", []),
    ["probe.forkFormPostPathPrefix"],
  );
});

test("every rule, selector and risk carries provenance, and the table is frozen", () => {
  const rules = collectRules(forkSurface, "forkSurface", []);
  assert.ok(rules.length > 40, "the walk finds the whole table");
  for (const [path, node] of rules) {
    assertProvenance(node.provenance, path);
    if ("answerProvenance" in node)
      assertProvenance(node.answerProvenance, `${path}.answerProvenance`);
  }
  for (const { answer, method } of Object.values(
    forkSurface.readableXrpc,
  ).flat())
    assertProvenance(answer?.provenance ?? [], `answer of ${method}`);
  for (const [path, node] of collectRules(forkSurface, "forkSurface", []))
    assert.ok(Object.isFrozen(node), `${path} is frozen`);
  assert.throws(() => {
    forkSurface.spaces.perLoadWithSession.managedPost.maxPerLoad = 2;
  }, TypeError);
});

test("§2 Spaces admission is exact data", () => {
  const { managedPost, managedRead } = forkSurface.spaces.perLoadWithSession;
  const { targetPost } = forkSurface.spaces.perLoadPerDestinationUrl;
  assert.equal(forkSurface.spaces.unit, "fork-document-load-with-session");
  assert.deepEqual(
    Object.keys(forkSurface.spaces.perLoadPerDestinationUrl),
    ["targetPost"],
    "the destination probe is the only per-destination request",
  );

  assert.equal(managedPost.origin, "managed");
  assert.equal(managedPost.method, "POST");
  assert.equal(
    managedPost.pathname,
    "/xrpc/com.atproto.space.authorizeSpaceSync",
  );
  assert.equal(managedPost.body, "{}");
  assert.deepEqual(managedPost.answer, { status: 400 });
  assert.equal(managedPost.maxPerLoad, 1);

  assert.equal(managedRead.origin, "managed");
  assert.equal(managedRead.method, "GET");
  assert.equal(managedRead.pathname, "/xrpc/com.atproto.space.listSpaces");
  assert.equal(managedRead.query, "limit=1");
  assert.equal(managedRead.after, "managedPost");
  assert.deepEqual(managedRead.answer, { status: 200 });
  const { provenance: nonceProvenance, ...nonceChallenge } =
    managedRead.mayBePrecededBy;
  assert.deepEqual(nonceChallenge, {
    status: 401,
    error: "use_dpop_nonce",
    count: 1,
  });
  assertProvenance(nonceProvenance, "mayBePrecededBy");
  assert.equal(managedRead.maxLogicalReadsPerLoad, 1);

  const { managedList, targetPost: transferProbe } =
    forkSurface.spaces.perTransfer;
  assert.equal(managedList.origin, "managed");
  assert.equal(managedList.pathname, managedRead.pathname);
  assert.equal(managedList.query, "limit=100");
  assert.deepEqual(managedList.answer, { status: 200 });
  assert.equal(managedList.maxPerTransfer, 1);
  assert.equal(transferProbe.credentials, "destination-session");
  assert.equal(transferProbe.maxPerTransfer, 1);

  // Decision 2026-12-05 (supervisors): status and error name, never the
  // message; unauthenticated; once per destination URL.
  assert.equal(targetPost.origin, "target");
  assert.equal(targetPost.method, "POST");
  assert.equal(targetPost.pathname, managedPost.pathname);
  assert.equal(targetPost.body, "{}");
  assert.equal(targetPost.credentials, "none");
  assert.equal(targetPost.after, "destination-url-held");
  assert.deepEqual(targetPost.answer, {
    status: 400,
    error: "InvalidRequest",
  });
  assert.ok(!("message" in targetPost.answer));
  assert.equal(targetPost.maxPerDestinationUrl, 1);
  assert.equal(targetPost.expectedTotal, 1);

  for (const rule of [managedPost, managedRead, managedList, targetPost])
    assert.ok(
      Number.isInteger(rule.answer.status),
      "one exact status per rule, not a set",
    );
  assert.deepEqual(forkSurface.spaces.neverAdmitted, [
    "listSpaces with any other query (limit=0 included)",
    "a 2xx answer on either authorizeSpaceSync probe",
    "any other status than the one a rule names",
    "a second request of a kind in one load",
    "any Space method on another origin",
    "any other com.atproto.space.* or memberspace.* method",
    "a probe before the first fork document load",
  ]);
});

test("the Spaces answers belong to the recorded PDS release, and their permission check is cited", () => {
  const recorded = JSON.parse(
    readFileSync(
      new URL("../atmosphere/pds-release.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(forkSurface.managedPds.version, recorded.atprotoPdsVersion);
  const read = forkSurface.spaces.perLoadWithSession.managedRead;
  const files = read.answerProvenance.map((entry) => entry.file);
  for (const needed of [
    "packages/pds/src/api/com/atproto/space/listSpaces.ts",
    "packages/pds/src/auth-verifier.ts",
    "packages/oauth/oauth-scopes/src/scope-permissions.ts",
  ])
    assert.ok(files.includes(needed), `${needed} is cited for the answer`);
  assert.equal(forkSurface.managedPds.issuerDropsSpaceScope, false);
  for (const rule of [
    forkSurface.spaces.perLoadWithSession.managedPost,
    forkSurface.spaces.perLoadPerDestinationUrl.targetPost,
  ])
    assert.ok(
      rule.answerProvenance.some(
        (entry) =>
          entry.file === "lexicons/com/atproto/space/authorizeSpaceSync.json",
      ),
      "the 400 is cited to the lexicon's required fields",
    );
});

test("tolerated foreign requests are the exact fork-hard-coded list and never a sandbox origin", () => {
  assert.deepEqual(
    forkSurface.toleratedForeign.map(
      ({ method, origin, pathname }) => `${method} ${origin}${pathname}`,
    ),
    [
      "GET https://storage.ko-fi.com/cdn/kofi1.png",
      "GET https://github.com/sponsors/fatfingers23/button",
      "GET https://typeahead.waow.tech/xrpc/app.bsky.actor.searchActorsTypeahead",
    ],
  );
  const sandbox = new Set([
    routes.sourceUrl,
    routes.entrywayUrl,
    routes.plcUrl,
    routes.mailpitUrl,
    ...routes.destinationUrls,
  ]);
  for (const { origin } of forkSurface.toleratedForeign) {
    assert.match(origin, /^https:\/\/[a-z.-]+$/);
    assert.ok(!sandbox.has(origin));
  }
  assert.equal(directoryOrigin, "https://xrpc.invalid");
  assert.equal(forkSurface.directory.origin, directoryOrigin);
  assert.equal(forkSurface.directory.method, "GET");
  assert.deepEqual(forkSurface.directory.methods, [
    "com.pdsmoover.pds.getPds",
    "com.pdsmoover.pds.listPds",
    "com.pdsmoover.pds.searchPds",
  ]);
});

test("issuer writes and metadata reads are exact", () => {
  assert.deepEqual(
    forkSurface.issuerWrites.map(
      ({ method, pathname }) => `${method} ${pathname}`,
    ),
    [
      "POST /oauth/par",
      "POST /auth/email",
      "POST /auth/verify",
      "POST /auth/consent",
      "POST /oauth/token",
      "POST /oauth/revoke",
    ],
  );
  assert.ok(
    !("forkFormPostPathPrefix" in forkSurface),
    "the pin sends no fork-origin POST, so none is admitted",
  );
  assert.deepEqual(
    forkSurface.metadataReads.map(
      ({ origin, pathname }) => `${origin} ${pathname}`,
    ),
    [
      "issuer /.well-known/oauth-authorization-server",
      "managed /.well-known/oauth-protected-resource",
    ],
  );
});

test("readable XRPC is per role, names no Space method, and every origin is a known role", () => {
  assert.deepEqual(Object.keys(forkSurface.readableXrpc).sort(), [
    "issuer",
    "managed",
    "target",
  ]);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(forkSurface.readableXrpc).map(([role, list]) => [
        role,
        list.map((entry) => entry.method),
      ]),
    ),
    {
      managed: [
        "com.atproto.server.getSession",
        "com.atproto.server.describeServer",
      ],
      target: [
        "com.atproto.server.describeServer",
        "com.atproto.repo.describeRepo",
      ],
      issuer: ["com.atproto.identity.resolveHandle"],
    },
  );
  for (const role of Object.keys(forkSurface.readableXrpc))
    assert.ok(originRoles.includes(role));
  for (const method of Object.values(forkSurface.readableXrpc)
    .flat()
    .map((entry) => entry.method))
    assert.doesNotMatch(method, /^(com\.atproto\.space|memberspace)\./);
  const spaceRoles = [
    forkSurface.spaces.perLoadWithSession.managedPost.origin,
    forkSurface.spaces.perLoadWithSession.managedRead.origin,
    forkSurface.spaces.perLoadPerDestinationUrl.targetPost.origin,
  ];
  for (const role of spaceRoles) assert.ok(originRoles.includes(role));
  for (const { origin } of forkSurface.metadataReads)
    assert.ok(originRoles.includes(origin));
});

test("the PLC document path is the encoded fixture DID, and the audit log is not admitted", () => {
  const did = "did:plc:abcdefghijklmnopqrstuvwx";
  assert.equal(
    forkSurface.plcDocumentPath.pathOf(did),
    `/${encodeURIComponent(did)}`,
  );
  assert.notEqual(forkSurface.plcDocumentPath.pathOf(did), `/${did}`);
  assert.equal(forkSurface.plcDocumentPath.method, "GET");
  assert.equal(forkSurface.plcDocumentPath.minimumReads, 2);
  assert.equal(forkSurface.plcDocumentPath.auditLogPathAdmitted, false);
});

test("the UI contract names the two controls that are never pressed, and no driver control is among them", () => {
  const { neverPress, wizard, issuer, signIn } = forkSurface.ui;
  assert.equal(neverPress.length, 2);
  assert.deepEqual(
    neverPress.map(
      (entry) => entry.selector ?? `${entry.role}:${entry.namePrefix}`,
    ),
    ["#spaces-sign-in-again", "button:MOOve to "],
  );
  // The "continue" control is the one the drivers press.
  assert.equal(
    wizard.continueWithoutSpaces.selector,
    "#continue-without-spaces",
  );
  const pressable = [
    signIn.submit.selector,
    wizard.continueWithoutSpaces.selector,
    wizard.step1Next.selector,
    wizard.step2Next.selector,
    wizard.step3Next.selector,
  ];
  assert.ok(!pressable.includes("#spaces-sign-in-again"));
  // The move submit is checked, never pressed: it is a button named by the
  // prefix, and no pressable selector reaches it.
  assert.equal(wizard.moveSubmit.namePrefix, neverPress[1].namePrefix);
  assert.equal(wizard.moveSubmit.role, neverPress[1].role);
  // Pressable wizard selectors are unique ids or the sign-in form selector.
  assert.equal(new Set(pressable).size, pressable.length);
  assert.deepEqual(
    [
      issuer.sendCode.name,
      issuer.verifyCode.name,
      issuer.allowAccess.name,
      wizard.reviewHeading.name,
    ],
    ["Continue", "Verify", "Authorize", "Sign the papers"],
  );
});

test("a2Risks name the plan's A2 hazards", () => {
  assert.deepEqual(
    forkSurface.a2Risks.map((risk) => risk.id),
    [
      "migrate-destination-probe",
      "migrator-production-defaults",
      "spaces-phase",
      "spaces-warning-checkbox",
      "departure-spaces-admission",
      "handle-blur-lookup",
      "destination-url-spelling",
      "move-steps",
    ],
  );
});

test("spacesModes and withSpacesTransfer rules are frozen and provenance-backed", () => {
  assert.deepEqual(spacesModes, ["no-spaces", "with-spaces"]);
  assert.ok(Object.isFrozen(spacesModes));
  const transfer = forkSurface.spaces.withSpacesTransfer;
  assert.deepEqual(
    Object.keys(transfer).sort((a, b) => Number(a > b) - Number(a < b)),
    [
      "managedExportMeta",
      "managedGetBlob",
      "managedGetRepo",
      "managedListBlobs",
      "targetImportMeta",
      "targetImportRepo",
      "targetUnauthPost",
    ],
  );
  assert.equal(transfer.targetUnauthPost.credentials, "none");
  assert.equal(transfer.managedExportMeta.origin, "managed");
  assert.equal(transfer.targetImportMeta.credentials, "destination-session");
  assert.equal(transfer.targetImportRepo.credentials, "destination-session");
  for (const [name, rule] of Object.entries(transfer)) {
    assert.ok(Object.isFrozen(rule), `${name} is frozen`);
    assertProvenance(rule.provenance, `withSpacesTransfer.${name}`);
    assertProvenance(
      rule.answerProvenance,
      `withSpacesTransfer.${name}.answerProvenance`,
    );
  }
});
