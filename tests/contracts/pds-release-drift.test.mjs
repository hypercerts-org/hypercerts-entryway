import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertContainerUsesImage,
  assertImageVersionMatchesRecord,
  assertRecordMatchesCompose,
  assertSameLibraryVersion,
  libraryVersionFromPackage,
  parseComposeImage,
} from "../atmosphere/pds-release.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const image = `ghcr.io/bluesky-social/pds:0.4.600@${digest}`;
const record = { image, atprotoPdsVersion: "0.6.0" };
const compose = (reference) => `# header
services:
  plc:
    image: example/plc:1
  pds:
    image: ${reference}
    init: true
  pds-space:
    image: example/spaces:1
volumes:
  pds-data: {}
`;

test("parseComposeImage reads the pds service, quoted or not", () => {
  assert.equal(parseComposeImage(compose(image)), image);
  assert.equal(parseComposeImage(compose(`"${image}"`)), image);
  assert.equal(parseComposeImage(compose(`'${image}' # pinned`)), image);
  assert.equal(parseComposeImage(compose(image), "plc"), "example/plc:1");
  assert.throws(() => parseComposeImage(compose(image), "missing"));
  assert.throws(() => parseComposeImage("services:\n  pds:\n    init: true\n"));
});

test("the record must equal the pinned compose image", () => {
  assertRecordMatchesCompose(record, compose(image));
  const bumped = `ghcr.io/bluesky-social/pds:0.4.601@sha256:${"b".repeat(64)}`;
  assert.throws(
    () => assertRecordMatchesCompose(record, compose(bumped)),
    /differs/,
  );
  assert.throws(
    () =>
      assertRecordMatchesCompose(
        { ...record, image: "ghcr.io/bluesky-social/pds:0.4.600" },
        compose("ghcr.io/bluesky-social/pds:0.4.600"),
      ),
    /digest-pinned/,
  );
});

test("the committed record parses against a compose file naming it", () => {
  const committed = JSON.parse(
    readFileSync(
      new URL("../atmosphere/pds-release.json", import.meta.url),
      "utf8",
    ),
  );
  assertRecordMatchesCompose(committed, compose(committed.image));
});

test("the image package.json must pin the recorded library version", () => {
  const pkg = (version) =>
    JSON.stringify({ dependencies: { "@atproto/pds": version } });
  assert.equal(libraryVersionFromPackage(pkg("0.6.0")), "0.6.0");
  assertImageVersionMatchesRecord(record, pkg("0.6.0"));
  assert.throws(
    () => assertImageVersionMatchesRecord(record, pkg("0.5.69")),
    /0\.5\.69/,
  );
  assert.throws(() => libraryVersionFromPackage(pkg("^0.6.0")));
  assert.throws(() => libraryVersionFromPackage("{}"));
});

test("a container must resolve to the recorded image", () => {
  const id = `sha256:${"c".repeat(64)}`;
  assertContainerUsesImage(record, {
    name: "pds1",
    containerImage: id,
    imageId: id,
  });
  assertContainerUsesImage(record, {
    name: "pds1",
    containerImage: digest,
    imageId: id,
  });
  assert.throws(
    () =>
      assertContainerUsesImage(record, {
        name: "pds2",
        containerImage: `sha256:${"d".repeat(64)}`,
        imageId: id,
      }),
    /pds2/,
  );
  assert.throws(() =>
    assertContainerUsesImage(record, {
      name: "pds2",
      containerImage: "",
      imageId: "",
    }),
  );
});

test("every PDS must report the same library version", () => {
  assert.equal(
    assertSameLibraryVersion({ pds1: "0.6.0", pds2: "0.6.0", pds3: "0.6.0" }),
    "0.6.0",
  );
  assert.throws(
    () =>
      assertSameLibraryVersion({
        pds1: "0.6.0",
        pds2: "0.6.0",
        pds3: "0.5.69",
      }),
    /pds3=0\.5\.69/,
  );
  assert.throws(() => assertSameLibraryVersion({ pds1: "0.6.0" }));
});
