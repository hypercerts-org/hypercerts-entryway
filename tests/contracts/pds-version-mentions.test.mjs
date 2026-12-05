import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// A statement about the pinned, managed or reference PDS must name the recorded
// @atproto/pds release (tests/atmosphere/pds-release.json) or none. This scans
// tracked text for another 0.x.y version on a line that mentions a PDS (or the
// line after one), so a bump of the record cannot leave prose, comments or flows
// describing the old release. A mention of another version is only legitimate
// when it is about something else (an older host, a staged build, a separately
// pinned image); each such mention is listed below with its reason. A new
// unlisted mention fails, and so does a listed one that no longer exists.
const root = new URL("../../", import.meta.url);
const record = JSON.parse(
  readFileSync(new URL("tests/atmosphere/pds-release.json", root), "utf8"),
);
const recorded = record.atprotoPdsVersion;
const imageTag = record.image.match(/pds:([^@]+)@/)[1];

// `file` is a repository path; `line` is a substring of the mentioning line (or
// omitted to cover every mention of `version` in the file); `reason` is why the
// mention is not a claim about the recorded release.
export const allowed = [
  {
    file: "tests/contracts/pds-release-drift.test.mjs",
    version: "0.5.36",
    reason: "fixture: a drifted package.json the drift check must reject",
  },
  {
    file: "tests/contracts/pds-release-drift.test.mjs",
    version: "0.5.69",
    reason: "fixture: a drifted library version the drift check must reject",
  },
  {
    file: "tests/contracts/pds-release-drift.test.mjs",
    version: "0.4.601",
    reason: "fixture: a bumped image tag the drift check must reject",
  },
  {
    file: "tests/support/incoming-isolation.test.mjs",
    version: "0.0.0",
    reason:
      "stub: a deliberately drifted image tag or library version the launcher must refuse",
  },
  {
    file: "docs/testing.md",
    version: "0.5.64",
    line: "staged `incoming-late-cutover` profile",
    reason:
      "provenance of the staged late-cutover build, which is not the recorded image",
  },
  {
    file: "tests/atmosphere/stacks/late-cutover-pds.yaml",
    version: "0.5.64",
    reason: "provenance of the staged late-cutover build",
  },
  {
    file: "docs/testing.md",
    version: "0.6.2",
    line: "From 0.6.2 on",
    reason: "bump checklist: a future release to inspect, not the recorded one",
  },
  {
    file: "docs/incoming-migration.md",
    version: "0.5.34",
    reason: "the separately pinned standalone qualification image",
  },
  {
    file: "docs/reuse-assessment.md",
    version: "0.5.34",
    reason: "the separately pinned standalone qualification image",
  },
  {
    file: ".changeset/oauth-account-refusals.md",
    version: "0.5.36",
    reason:
      "released-note history: refusals compared with a stock 0.5.36 PDS when written",
  },
  {
    file: ".changeset/case-insensitive-authorization-scheme.md",
    version: "0.5.36",
    reason:
      "released-note history: scheme matching compared with a stock 0.5.36 PDS when written",
  },
];

const skipped =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|CHANGELOG\.md|node_modules)(\/|$)|^tests\/(artifacts|atmosphere\/examples)\//;
const textFile = /\.(md|mjs|js|ts|svelte|py|sh|ya?ml|json|txt)$/;

function mentions() {
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file && textFile.test(file) && !skipped.test(file));
  const found = [];
  for (const file of files) {
    // package.json lists other packages' versions; this file holds the allow-list.
    if (
      file === "package.json" ||
      file === "tests/contracts/pds-version-mentions.test.mjs"
    )
      continue;
    const lines = readFileSync(new URL(file, root), "utf8").split("\n");
    lines.forEach((text, index) => {
      const about = /pds/i.test(text) || /pds/i.test(lines[index - 1] ?? "");
      if (!about) return;
      for (const [version] of text.matchAll(
        /(?<![\w.@/-])0\.\d+\.\d+(?![\w.])/g,
      )) {
        if (version === recorded || version === imageTag) continue;
        found.push({ file, version, text, number: index + 1 });
      }
    });
  }
  return found;
}

const covers = (entry, mention) =>
  entry.file === mention.file &&
  entry.version === mention.version &&
  (entry.line === undefined || mention.text.includes(entry.line));

test("a PDS statement names only the recorded release unless allow-listed", () => {
  const unlisted = mentions().filter(
    (mention) => !allowed.some((entry) => covers(entry, mention)),
  );
  assert.deepEqual(
    unlisted.map(
      (m) => `${m.file}:${m.number} names ${m.version}, not ${recorded}`,
    ),
    [],
    "restate for the recorded release, or add a reviewed allow-list entry with a reason",
  );
});

test("every allow-listed PDS version mention still exists and has a reason", () => {
  const found = mentions();
  for (const entry of allowed) {
    assert.ok(entry.reason.length > 20, `${entry.file}: reason`);
    assert.notEqual(entry.version, recorded, `${entry.file}: not a mismatch`);
  }
  const stale = allowed.filter(
    (entry) => !found.some((mention) => covers(entry, mention)),
  );
  assert.deepEqual(
    stale.map((entry) => `${entry.file} ${entry.version}`),
    [],
    "these entries match no mention any more; remove them",
  );
});
