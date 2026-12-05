import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const record = JSON.parse(read("tests/atmosphere/pds-release.json"));
const pin = read("tests/atmosphere/PIN").trim();

// The record is validated against data committed here. The repository is
// self-contained, so the comparison with the pinned AiaB checkout's
// compose/pds.yaml image is left to live preparation (see docs/testing.md).
test("release record names the pinned AiaB revision", () => {
  assert.match(pin, /^[0-9a-f]{40}$/);
  assert.equal(record.aiabRevision, pin);
  assert.ok(
    read("tests/atmosphere/PROVENANCE.md").includes(`\`${pin}\``),
    "PROVENANCE.md names the pinned revision",
  );
});

test("release record image is a digest-pinned reference", () => {
  assert.match(
    record.image,
    /^ghcr\.io\/bluesky-social\/pds:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
  );
  assert.match(record.atprotoPdsVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(record.imageEnv.PDS_SPACES_MIGRATION_JITTER_WINDOW_MS, "0");
});

test(
  "package.json @atproto/pds matches the release record",
  { todo: "npm bump lands in TECH-994b" },
  () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.dependencies["@atproto/pds"], record.atprotoPdsVersion);
  },
);
