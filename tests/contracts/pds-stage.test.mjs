import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// The staged incoming/return profile runs the recorded AiaB image plus exactly
// the committed port of atproto #5831 (tests/support/pds-stage). These checks
// keep the committed patch, its pins and the recorded image in agreement; the
// image itself is checked in live preparation (tests/atmosphere/stage_image.py).
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url));
const text = (path) => read(path).toString("utf8");
const record = JSON.parse(text("tests/atmosphere/pds-release.json"));
const stage = JSON.parse(text("tests/support/pds-stage/stage.json"));
const patch = read(`tests/support/pds-stage/${stage.patch.file}`);

test("stage.json targets the recorded @atproto/pds version", () => {
  assert.equal(stage.atprotoPdsVersion, record.atprotoPdsVersion);
  assert.match(stage.atprotoRevision, /^[0-9a-f]{40}$/);
  assert.match(stage.port.head, /^[0-9a-f]{40}$/);
  assert.match(stage.port.tree, /^[0-9a-f]{40}$/);
});

test("the committed patch is the one stage.json names", () => {
  assert.equal(
    createHash("sha256").update(patch).digest("hex"),
    stage.patch.sha256,
  );
});

test("the patch touches exactly the five reviewed files", () => {
  const paths = [
    ...patch.toString("utf8").matchAll(/^diff --git a\/(\S+) b\/\1$/gm),
  ]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(paths, [...stage.patch.files].sort());
  const runtime = paths.filter((path) => path.startsWith("packages/pds/src/"));
  assert.deepEqual(
    runtime.map((path) => path.replace("packages/pds/", "")).sort(),
    [...stage.sources].sort(),
  );
});

test("the overlay is the compiled form of the two patched runtime sources", () => {
  const compiled = stage.sources.flatMap((source) => {
    const target = source.replace(/^src\//, "dist/").replace(/\.ts$/, ".js");
    return [target, `${target}.map`];
  });
  assert.deepEqual(
    stage.overlay.map((entry) => entry.path).sort(),
    compiled.sort(),
  );
  for (const entry of stage.overlay)
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
});

test("the staged image is the recorded image plus one COPY, with nothing else", () => {
  const dockerfile = text("tests/support/pds-stage/Dockerfile");
  const stages = dockerfile.split(/^FROM /m).slice(1);
  assert.equal(stages.length, 2);
  assert.match(stages[0], /^\$\{BASE_IMAGE\} AS build\n/);
  const final = stages[1];
  assert.match(final, /^\$\{BASE_IMAGE\}\n/);
  const instructions = final
    .split("\n")
    .slice(1)
    .filter((line) => /^[A-Z]+ /.test(line))
    .map((line) => line.split(" ")[0]);
  assert.deepEqual(instructions, [
    "ARG",
    "ARG",
    "ARG",
    "ARG",
    "ARG",
    "LABEL",
    "COPY",
  ]);
  assert.match(
    final,
    /COPY --from=build \/out\/dist\/ \/app\/node_modules\/\.pnpm\/@atproto\+pds@\$\{ATPROTO_PDS_VERSION\}\//,
  );
});

test("the staged image template carries no pin of its own", () => {
  const template = text("tests/atmosphere/stacks/late-cutover-pds.yaml");
  assert.match(template, /^build: "@STAGED_BUILD@"$/m);
  assert.doesNotMatch(template, /https?:\/\/|[0-9a-f]{40}|sha256/);
  for (const script of [
    "tests/support/run-incoming-before-signed-submit.sh",
    "tests/atmosphere/install.py",
  ]) {
    assert.doesNotMatch(text(script), /9c31da3d/);
  }
});

test("provenance names the port and its pins", () => {
  const provenance = text("tests/atmosphere/PROVENANCE.md");
  for (const value of [
    stage.atprotoRevision,
    stage.port.head,
    stage.port.tree,
    stage.port.repository,
    stage.port.branch,
  ]) {
    assert.ok(provenance.includes(value), `PROVENANCE.md omits ${value}`);
  }
});

test("the image comparison and its labels pass their native tests", () => {
  const result = spawnSync(
    "python3",
    ["-B", "tests/atmosphere/stage_image_test.py"],
    {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
