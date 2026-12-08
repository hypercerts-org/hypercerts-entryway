import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The staged incoming/return profile runs the prebuilt, digest-pinned staged
// PDS image recorded in tests/atmosphere/pds-release.json (with the reviewed
// #5831 port baked in), skipping on-the-fly image builds and dual tarball exports.
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url));
const text = (path) => read(path).toString("utf8");
const record = JSON.parse(text("tests/atmosphere/pds-release.json"));

test("staged image is digest-pinned and distinct from the stock reference image", () => {
  assert.match(
    record.stagedImage,
    /^ghcr\.io\/ashex\/atproto-containers\/pds:[^@\s]+@sha256:[0-9a-f]{64}$/,
  );
  assert.notEqual(record.stagedImage, record.image);
});

test("the staged image template carries no pin of its own", () => {
  const template = text("tests/atmosphere/stacks/late-cutover-pds.yaml");
  assert.match(template, /^image: "@STAGED_IMAGE@"$/m);
  assert.doesNotMatch(template, /https?:\/\/|[0-9a-f]{40}|sha256/);
  for (const script of [
    "tests/support/run-incoming-before-signed-submit.sh",
    "tests/atmosphere/install.py",
  ]) {
    assert.doesNotMatch(text(script), /9c31da3d/);
  }
});

test("provenance names the prebuilt staged image reference", () => {
  const provenance = text("tests/atmosphere/PROVENANCE.md");
  assert.ok(
    provenance.includes(record.stagedImage),
    "PROVENANCE.md names the digest-pinned staged PDS image",
  );
});
