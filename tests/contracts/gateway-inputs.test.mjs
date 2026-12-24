import assert from "node:assert/strict";
import { test } from "node:test";
import { GATEWAY_METHODS } from "../../dist/src/http/admin-gateway-commands.js";
import { inputOf, isExactInput } from "../../dist/src/http/gateway-inputs.js";
import {
  loadProtocolLexicons,
  readLexiconDocuments,
} from "../support/lexicons.mjs";

const UPDATE = "com.atproto.admin.updateSubjectStatus";
const STATUS = "com.atproto.admin.getSubjectStatus";
const REPO = "com.atproto.admin.defs#repoRef";
const BLOB = "com.atproto.admin.defs#repoBlobRef";
const RECORD = "com.atproto.repo.strongRef";

/** The fields of the lexicons that have no effect at Entryway, always. */
const WITHOUT_EFFECT = [
  `${UPDATE}/subject/${BLOB}/recordUri`,
  `${UPDATE}/deactivated/ref`,
  "com.atproto.admin.sendEmail/comment",
];

/** Every field with its place, and a list marked as one. */
function pathsOf(shape, path) {
  if (shape === "value") return [path];
  if (shape === "list") return [`${path}[]`];
  return Object.entries(shape.byType ?? shape).flatMap(([name, inner]) =>
    pathsOf(inner, `${path}/${name}`),
  );
}

/** Without the wrapper that holds a rule beside the fields. */
const plain = (shape) => {
  if (typeof shape === "string") return shape;
  const entries = Object.entries(shape.byType ?? shape.fields);
  const inner = Object.fromEntries(
    entries.map(([name, value]) => [name, plain(value)]),
  );
  return shape.byType ? { byType: inner } : inner;
};

test("a grant can send every field of the lexicons that has an effect", async () => {
  const protocol = await loadProtocolLexicons();
  const own = new Map(
    readLexiconDocuments().map(({ document }) => [document.id, document]),
  );
  const lexiconShape = (nsid) => {
    const document = own.get(nsid);
    if (!document) return protocol.inputShapeOf(nsid);
    const { properties } = document.defs.main.input.schema;
    return Object.fromEntries(
      Object.entries(properties).map(([name, { type }]) => {
        assert.equal(type, "string");
        return [name, "value"];
      }),
    );
  };
  const known = GATEWAY_METHODS.flatMap(([nsid]) =>
    pathsOf(plain(inputOf(nsid)), nsid),
  );
  const defined = GATEWAY_METHODS.flatMap(([nsid]) =>
    pathsOf(lexiconShape(nsid), nsid),
  );
  assert.deepEqual([...known, ...WITHOUT_EFFECT].sort(), defined.sort());
});

test("an input is exact when the method acts on all of it", () => {
  const did = "did:plc:one";
  const uri = "at://did:plc:one/app.bsky.feed.post/a";
  const repo = { $type: REPO, did };
  const record = { $type: RECORD, uri, cid: "c" };
  const takedown = { applied: true, ref: "case" };
  const infos = "com.atproto.admin.getAccountInfos";
  for (const [nsid, input] of [
    [UPDATE, { subject: repo, takedown, deactivated: { applied: false } }],
    [UPDATE, { subject: repo, takedown: { applied: false } }],
    [UPDATE, { subject: record, takedown }],
    [UPDATE, { subject: { $type: BLOB, did, cid: "c" }, takedown }],
    // The method answers what is missing.
    [UPDATE, {}],
    [STATUS, { did, blob: "c" }],
    [STATUS, { uri }],
    [infos, { dids: did }],
    [infos, { dids: [did, did] }],
  ])
    assert.equal(isExactInput(nsid, input), true, JSON.stringify(input));
  for (const [nsid, input] of [
    [UPDATE, { subject: repo, did }],
    [UPDATE, { subject: { ...repo, uri } }],
    [UPDATE, { subject: { ...record, did } }],
    [UPDATE, { subject: { did } }],
    [UPDATE, { subject: { ...repo, $type: "constructor" } }],
    [UPDATE, { subject: did }],
    [UPDATE, { subject: repo, takedown: { ...takedown, at: 1 } }],
    [UPDATE, { subject: repo, takedown: { applied: false, ref: "case" } }],
    [STATUS, { uri, did }],
    [STATUS, { uri, blob: "c" }],
    [infos, { dids: [{ did }] }],
    ["com.atproto.admin.getAccountInfo", { did: [did] }],
    ["com.atproto.admin.getAccountInfo", { did, constructor: did }],
    ["com.atproto.admin.getAccountInfo", undefined],
    ["com.atproto.sync.getRepo", { did, cid: "c" }],
  ])
    assert.equal(isExactInput(nsid, input), false, JSON.stringify(input));
});
