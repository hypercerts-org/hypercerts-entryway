import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const record = JSON.parse(read("tests/atmosphere/pds-release.json"));
const pin = read("tests/atmosphere/PIN").trim();

// The record is validated against data committed here. The repository is
// self-contained, so comparing the record with the pinned revision's
// compose/pds.yaml is manual today; TECH-994d (pending) adds it to live
// preparation (see docs/testing.md).
test("release record names the pinned AiaB revision", () => {
  assert.match(pin, /^[0-9a-f]{40}$/);
  assert.equal(record.aiabRevision, pin);
  const provenance = read("tests/atmosphere/PROVENANCE.md");
  assert.ok(
    provenance.includes(`\`${pin}\` (${record.aiabVersion})`),
    "PROVENANCE.md names the pinned revision and version",
  );
  const guide = read("docs/testing.md");
  assert.ok(guide.includes(`\`${pin}\``), "docs/testing.md names the pin");
});

test("release record image is a digest-pinned reference", () => {
  assert.match(
    record.image,
    /^ghcr\.io\/bluesky-social\/pds:[^@\s]+@sha256:[0-9a-f]{64}$/,
  );
  assert.match(record.atprotoPdsVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(record.imageEnv.PDS_SPACES_MIGRATION_JITTER_WINDOW_MS, "0");
});

test("package.json @atproto/pds matches the release record", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.dependencies["@atproto/pds"], record.atprotoPdsVersion);
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(
    lock.packages["node_modules/@atproto/pds"].version,
    record.atprotoPdsVersion,
  );
});
