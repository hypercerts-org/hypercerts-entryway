import assert from "node:assert/strict";
import { test } from "node:test";
import { retainedSourceSigningKey } from "../../dist/src/plc/retained-source-key.js";

const source = "https://source.example.test";
const other = "https://other.example.test";
const destination = "https://destination.example.test";
const managed = [source, other];

const op = (endpoint, key) => ({
  type: "plc_operation",
  rotationKeys: [],
  alsoKnownAs: [],
  verificationMethods: { atproto: key },
  services:
    endpoint === undefined
      ? {}
      : {
          atproto_pds: { type: "AtprotoPersonalDataServer", endpoint },
        },
  prev: null,
});
const observation = (entries, tombstone = false) => ({
  entries: entries.map(([operation, nullified = false], index) => ({
    cid: `cid-${index}`,
    operation,
    nullified,
  })),
  snapshot: { tombstone },
});

test("the former key is the last operation on the account's managed host once the head names an outside PDS", () => {
  const moved = observation([
    [op(source, "did:key:genesis")],
    [op(`${source}/`, "did:key:former")],
    [op(destination, "did:key:destination")],
  ]);
  assert.equal(
    retainedSourceSigningKey(moved, source, managed),
    "did:key:former",
  );
  // Later updates on the same destination keep the move's predecessor.
  assert.equal(
    retainedSourceSigningKey(
      observation([
        [op(source, "did:key:former")],
        [op(destination, "did:key:destination")],
        [op(`${destination}/`, "did:key:rotated")],
      ]),
      source,
      managed,
    ),
    "did:key:former",
  );
  // A destination re-spelled by host case or default port is the same one;
  // its path still has to match.
  const pathed = "https://destination.example.test/pds";
  assert.equal(
    retainedSourceSigningKey(
      observation([
        [op(source, "did:key:former")],
        [op(pathed, "did:key:destination")],
        [op("https://DESTINATION.example.test:443/pds", "did:key:rotated")],
      ]),
      source,
      managed,
    ),
    "did:key:former",
  );
  assert.equal(
    retainedSourceSigningKey(
      observation([
        [op(source, "did:key:former")],
        [op(`${pathed}/other`, "did:key:destination")],
        [op(pathed, "did:key:rotated")],
      ]),
      source,
      managed,
    ),
    null,
  );
  // A nullified operation on the managed host is not history.
  assert.equal(
    retainedSourceSigningKey(
      observation([
        [op(source, "did:key:genesis")],
        [op(source, "did:key:nullified"), true],
        [op(destination, "did:key:destination")],
      ]),
      source,
      managed,
    ),
    "did:key:genesis",
  );
});

test("no former key while the head is managed, names no PDS, is a tombstone, or the account never lived on the host", () => {
  for (const [label, input] of [
    [
      "head on the source host",
      observation([[op(destination, "did:key:a")], [op(source, "did:key:b")]]),
    ],
    [
      "head on another managed host",
      observation([[op(source, "did:key:a")], [op(other, "did:key:b")]]),
    ],
    [
      "head without a PDS service",
      observation([[op(source, "did:key:a")], [op(undefined, "did:key:b")]]),
    ],
    [
      "tombstoned log",
      observation(
        [[op(source, "did:key:a")], [op(destination, "did:key:b")]],
        true,
      ),
    ],
    [
      "never on the source host",
      observation([[op(other, "did:key:a")], [op(destination, "did:key:b")]]),
    ],
    [
      "another managed host between source and destination",
      observation([
        [op(source, "did:key:a")],
        [op(other, "did:key:b")],
        [op(destination, "did:key:c")],
      ]),
    ],
    [
      "an outside host between source and destination",
      observation([
        [op(source, "did:key:a")],
        [op("https://elsewhere.example.test", "did:key:b")],
        [op(destination, "did:key:c")],
      ]),
    ],
    [
      "only a nullified head away",
      observation([
        [op(source, "did:key:a")],
        [op(destination, "did:key:b"), true],
      ]),
    ],
  ])
    assert.equal(retainedSourceSigningKey(input, source, managed), null, label);
});
