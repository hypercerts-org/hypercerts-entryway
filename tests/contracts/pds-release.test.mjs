import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const record = JSON.parse(read("tests/atmosphere/pds-release.json"));
const aiab = JSON.parse(read("tests/atmosphere/aiab-release.json"));
const pin = read("tests/atmosphere/PIN").trim();

// The record is validated here against data committed in this repository. Live
// preparation compares it with the pinned AiaB binary's compose/pds.yaml and
// the pulled PDS images (tests/atmosphere/pds-release.mjs; see docs/testing.md).
test("release record names the pinned AiaB revision and CLI release", () => {
  assert.match(pin, /^[0-9a-f]{40}$/);
  assert.equal(record.aiabRevision, pin);
  assert.equal(aiab.revision, pin);
  assert.equal(aiab.version, record.aiabVersion);
  for (const platform of [
    "linux_amd64",
    "linux_arm64",
    "darwin_amd64",
    "darwin_arm64",
  ]) {
    assert.match(aiab.checksums[platform]?.sha256 ?? "", /^[0-9a-f]{64}$/);
    assert.ok(aiab.checksums[platform]?.asset?.includes(aiab.version));
  }
  const provenance = read("tests/atmosphere/PROVENANCE.md");
  assert.ok(
    provenance.includes(`\`${pin}\` (${record.aiabVersion})`),
    "PROVENANCE.md names the pinned revision and version",
  );
  const guide = read("docs/testing.md");
  assert.ok(guide.includes(`\`${pin}\``), "docs/testing.md names the pin");
});

test("release record stock and staged images are digest-pinned references", () => {
  assert.match(
    record.image,
    /^ghcr\.io\/bluesky-social\/pds:[^@\s]+@sha256:[0-9a-f]{64}$/,
  );
  assert.match(
    record.stagedImage,
    /^ghcr\.io\/ashex\/atproto-containers\/pds:[^@\s]+@sha256:[0-9a-f]{64}$/,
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
