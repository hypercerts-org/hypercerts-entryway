import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findVersionMentions,
  repositoryMentions,
  scannedFiles,
} from "../support/pds-version-scan.mjs";

// A statement about the pinned, managed or reference PDS must name the recorded
// @atproto/pds release (tests/atmosphere/pds-release.json) or none. This scans
// the repository's text files for another 0.x.y version that is about a PDS (see
// tests/support/pds-version-scan.mjs), so a bump of the record cannot leave
// prose, comments or flows describing the old release. A mention of another
// version is only legitimate when it is about something else (an older host, a
// staged build, a separately pinned image, a fixture); each such mention is
// listed below with its reason. A new unlisted mention fails, and so does a
// listed one that no longer exists. The scan walks the files on disk with a
// fixed skip list, so it runs unchanged in the container, which has no git.
const root = fileURLToPath(new URL("../../", import.meta.url));
const record = JSON.parse(
  readFileSync(`${root}tests/atmosphere/pds-release.json`, "utf8"),
);
const recorded = record.atprotoPdsVersion;
const imageTag = record.image.match(/pds:([^@]+)@/)[1];
const accepted = [recorded, imageTag];

// `file` is a repository path; `line` is a substring of the mentioning line (or
// omitted to cover every mention of `version` in the file); `reason` is why the
// mention is not a claim about the recorded release.
const KEM_FAKE =
  "the 0.5.x reserveKemKey fakes model a 0.5.x host's catch-all answer (decision 2026-12-05-tech992-reserve-kem-unsupported); 0.5.36 names the host they imitate, not the recorded release";

const kemFakeFiles = [
  "src/features/external-migration/incoming-xrpc.test.mjs",
  "tests/contracts/external-workflow.test.mjs",
  "tests/contracts/kem-signed-moves.test.mjs",
  "tests/contracts/migration.test.mjs",
  "tests/support/migration-fixture.mjs",
  "tests/support/account-fixture.mjs",
  "tests/support/helpers/incoming-arrival-fixture.mjs",
];

const allowed = [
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
    file: "tests/support/incoming-isolation.test.mjs",
    version: "0.0.0",
    reason:
      "stub: a deliberately drifted library version the launcher must refuse",
  },
  {
    file: "tests/support/pds-image-profile.test.mjs",
    version: "0.0.0",
    reason:
      "stub: a deliberately drifted library version the launcher must refuse",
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
    file: "src/features/account-settings/change-password-route.ts",
    version: "0.6.0",
    reason:
      "behaviour of a 0.6.0 PDS host, which Entryway still serves; not a claim about the recorded release",
  },
  {
    file: "src/features/external-migration/activate-arrival.ts",
    version: "0.6.0",
    reason:
      "behaviour of a 0.6.0 PDS host, which Entryway still serves; not a claim about the recorded release",
  },
  {
    file: "src/features/external-migration/provision-arrival.ts",
    version: "0.6.0",
    reason:
      "behaviour of a 0.6.0 PDS host, which Entryway still serves; not a claim about the recorded release",
  },
  {
    file: "src/pds/xrpc-response.ts",
    version: "0.6.0",
    reason:
      "behaviour of a 0.6.0 PDS host, which Entryway still serves; not a claim about the recorded release",
  },
  {
    file: "tests/contracts/kem-signed-moves.test.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/contracts/public-return.test.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/support/account-fixture.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/support/helpers/incoming-arrival-fixture.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/support/migration-fixture.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/support/pds-reference-proof-fixture.mjs",
    version: "0.6.0",
    reason:
      "a fixture modelling a 0.6.0 PDS host's answer; not a claim about the recorded release",
  },
  {
    file: "tests/support/outgoing-moover-drivers.mjs",
    version: "0.6.0",
    reason:
      "the outward MOOver preflight's managed-platform answers were recorded against 0.6.0 and are not re-recorded for the recorded release",
  },
  {
    file: "tests/support/outgoing-moover-fork-surface.mjs",
    version: "0.6.0",
    reason:
      "the outward MOOver preflight's managed-platform answers were recorded against 0.6.0 and are not re-recorded for the recorded release",
  },
  {
    file: "tests/support/outgoing-moover-fork-surface.test.mjs",
    version: "0.6.0",
    reason:
      "the outward MOOver preflight's managed-platform answers were recorded against 0.6.0 and are not re-recorded for the recorded release",
  },
  {
    file: "tests/support/outgoing-moover-legs.test.mjs",
    version: "0.6.0",
    reason:
      "the outward MOOver preflight's managed-platform answers were recorded against 0.6.0 and are not re-recorded for the recorded release",
  },
  {
    file: "docs/reuse-assessment.md",
    version: "0.6.0",
    line: "as read at 0.6.0",
    reason:
      "an observation recorded on a 0.6.0 platform and not re-verified for the recorded release; the sentence says so",
  },
  {
    file: "docs/reuse-assessment.md",
    version: "0.6.0",
    line: "as recorded on 0.6.0",
    reason:
      "an observation recorded on a 0.6.0 platform and not re-verified for the recorded release; the sentence says so",
  },
  {
    file: "docs/reuse-assessment.md",
    version: "0.6.0",
    line: "In stock `@atproto/pds` 0.6.0",
    reason:
      "an observation recorded on a 0.6.0 platform and not re-verified for the recorded release; the sentence says so",
  },
  {
    file: "docs/testing.md",
    version: "0.6.0",
    line: "recorded on `0.6.0`",
    reason:
      "an observation recorded on a 0.6.0 platform and not re-verified for the recorded release; the sentence says so",
  },
  ...kemFakeFiles.map((file) => ({
    file,
    version: "0.5.36",
    reason: KEM_FAKE,
  })),
  {
    file: "tests/support/outgoing-moover-fork-surface.mjs",
    version: "0.4.12",
    reason:
      "provenance table: the @atproto-labs/handle-resolver version the fork's lockfile or this repository resolves, a different package from @atproto/pds",
  },
  {
    file: "tests/support/outgoing-moover-fork-surface.mjs",
    version: "0.5.10",
    reason:
      "provenance table: the @atproto/oauth-scopes version the fork's lockfile or this repository resolves, a different package from @atproto/pds",
  },
];

const exempt = [
  // package.json lists other packages' versions; this file holds the allow-list.
  "package.json",
  "tests/contracts/pds-version-mentions.test.mjs",
];
const mentions = () => repositoryMentions(root, accepted, exempt);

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

test("the scanner reads a version at a sentence end, with a v prefix and as pds@version", () => {
  const scan = (text) =>
    findVersionMentions(text, [recorded]).map((m) => m.version);
  assert.deepEqual(scan("The pinned PDS is 0.5.36."), ["0.5.36"]);
  assert.deepEqual(scan("The pinned PDS is 0.5.36. Next sentence."), [
    "0.5.36",
  ]);
  assert.deepEqual(scan("the pinned pds is v0.5.36"), ["0.5.36"]);
  assert.deepEqual(scan("installed pds@0.5.36 here"), ["0.5.36"]);
  assert.deepEqual(scan("`@atproto/pds@0.5.36`"), ["0.5.36"]);
  assert.deepEqual(scan("A 0.5.36-like destination answers 400"), ["0.5.36"]);
  assert.deepEqual(scan("the 0.5.36 catch-all 400"), ["0.5.36"]);
});

test("the scanner ignores the recorded release and versions that are not about a PDS", () => {
  const scan = (text) =>
    findVersionMentions(text, [recorded]).map((m) => m.version);
  assert.deepEqual(scan(`The PDS is ${recorded}.`), []);
  assert.deepEqual(scan("The pinned PDS is 0.5.36.1"), []);
  assert.deepEqual(scan("The pinned PDS is 10.5.36"), []);
  assert.deepEqual(scan("tag v0.2.9 of the other tool"), []);
  assert.deepEqual(scan("a PDS\n\nplans 0.2.9"), []);
  assert.deepEqual(scan("a PDS\nplans 0.2.9"), ["0.2.9"]);
});

test("the walk skips root-only ignored directories at the root but scans them deeper", () => {
  const tree = mkdtempSync(join(tmpdir(), "pds-scan-"));
  try {
    const stale = "The pinned PDS is 0.5.36.\n";
    for (const dir of ["plans", "tests/plans", "matrices", "tests/matrices"]) {
      mkdirSync(join(tree, dir), { recursive: true });
      writeFileSync(join(tree, dir, "note.md"), stale);
    }
    mkdirSync(join(tree, "docs/node_modules"), { recursive: true });
    writeFileSync(join(tree, "docs/node_modules/note.md"), stale);
    assert.deepEqual(scannedFiles(tree), [
      "tests/matrices/note.md",
      "tests/plans/note.md",
    ]);
    assert.deepEqual(
      repositoryMentions(tree, [recorded], []).map((m) => m.file),
      ["tests/matrices/note.md", "tests/plans/note.md"],
    );
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
