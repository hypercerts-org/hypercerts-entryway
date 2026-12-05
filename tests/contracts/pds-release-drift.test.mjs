import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.equal(typeof committed.image, "string");
  assert.doesNotThrow(() =>
    assertRecordMatchesCompose(committed, compose(committed.image)),
  );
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

test("the staged pds1 must run the staged image, not the recorded one", () => {
  const staged = `sha256:${"e".repeat(64)}`;
  assertContainerUsesImage(record, {
    name: "pds1",
    containerImage: staged,
    imageId: staged,
    staged: true,
  });
  for (const containerImage of [digest, `sha256:${"c".repeat(64)}`, ""]) {
    assert.throws(
      () =>
        assertContainerUsesImage(record, {
          name: "pds1",
          containerImage,
          imageId: staged,
          staged: true,
        }),
      /pds1 runs image .*not the staged image/,
    );
  }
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

// The CLI is what tests/local.sh and prepare.sh call: a skipped check would look
// like a pass, so it must run from any path and exit non-zero on drift or misuse.
const cliSource = new URL("../atmosphere/pds-release.mjs", import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "pds-release-cli-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const spaced = join(scratch, "a b%c");
mkdirSync(spaced);
copyFileSync(cliSource, join(spaced, "pds-release.mjs"));
const linked = join(scratch, "linked.mjs");
symlinkSync(join(spaced, "pds-release.mjs"), linked);
const recordPath = join(scratch, "record.json");
writeFileSync(recordPath, JSON.stringify(record));
const goodPackage = join(scratch, "good.json");
writeFileSync(
  goodPackage,
  JSON.stringify({ dependencies: { "@atproto/pds": "0.6.0" } }),
);
const driftedPackage = join(scratch, "drifted.json");
writeFileSync(
  driftedPackage,
  JSON.stringify({ dependencies: { "@atproto/pds": "0.5.36" } }),
);

const entryPoints = {
  "the repository path": cliSource.pathname,
  "a path with a space and a percent sign": join(spaced, "pds-release.mjs"),
  "a symlink": linked,
};

for (const [label, script] of Object.entries(entryPoints)) {
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  test(`CLI via ${label} accepts a matching image version`, () => {
    assert.equal(run("image-version", recordPath, goodPackage).status, 0);
  });

  test(`CLI via ${label} exits non-zero on version drift`, () => {
    const result = run("image-version", recordPath, driftedPackage);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /carries @atproto\/pds 0\.5\.36/);
  });

  test(`CLI via ${label} exits non-zero when containers disagree`, () => {
    const result = run(
      "same-version",
      recordPath,
      `pds1=${goodPackage}`,
      `pds2=${driftedPackage}`,
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /disagree/);
  });

  test(`CLI via ${label} exits non-zero when a container runs another image`, () => {
    const result = run("container", recordPath, "pds1", "sha256:other", "id");
    assert.notEqual(result.status, 0);
  });

  test(`CLI via ${label} exits non-zero on the wrong invocation`, () => {
    assert.notEqual(run().status, 0);
    assert.notEqual(run("unknown-command", recordPath).status, 0);
    assert.notEqual(run("image-version", recordPath).status, 0);
    assert.notEqual(run("same-version", recordPath).status, 0);
    assert.notEqual(
      run("record-vs-pin", join(scratch, "missing.json")).status,
      0,
    );
  });
}
