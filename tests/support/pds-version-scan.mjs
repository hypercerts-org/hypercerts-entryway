import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

// Pure scanner behind tests/contracts/pds-version-mentions.test.mjs. It lives
// here so its matching rules can be tested on in-memory text, and so the
// repository walk needs neither git nor any file the container build drops.

// A 0.x.y version: bare, `v`-prefixed or after `pkg@`, at a word edge. It may be
// followed by a sentence-final full stop or a `-like` suffix, but not by another
// version part (`.1`) or a word character.
export const VERSION =
  /(?:(?<![\w.@/-])|(?<=\bv)|(?<=\w@))0\.\d+\.\d+(?!\w|\.\d)/g;

// The @atproto/pds library releases are 0.5.x and 0.6.x and the image tags are
// 0.4.x, so a version in those series is read as a PDS version wherever it
// appears. Any other version counts only when a PDS is named on its line or an
// adjacent one.
const PDS_SERIES = /^0\.[456]\./;
const PDS_WORD = /pds/i;

/**
 * Every 0.x.y mention in `text` that is about a PDS and is neither of the
 * `accepted` versions. Returns `{ version, text, number }` in line order.
 */
export function findVersionMentions(text, accepted) {
  const lines = text.split("\n");
  const found = [];
  lines.forEach((line, index) => {
    const nearPds = [lines[index - 1], line, lines[index + 1]].some((near) =>
      PDS_WORD.test(near ?? ""),
    );
    for (const [version] of line.matchAll(VERSION)) {
      if (accepted.includes(version)) continue;
      if (nearPds || PDS_SERIES.test(version))
        found.push({ version, text: line, number: index + 1 });
    }
  });
  return found;
}

// Directories and files that never reach the container's `COPY .` (listed in
// .dockerignore) or are local-only checkout state (listed in .gitignore); those
// two files are the source of truth. Names unanchored there (`node_modules/`,
// `**/dist`, ...) are skipped at any depth, so the result is the same in a
// developer checkout, CI and the container.
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "artifacts",
  "test-results",
  "playwright-report",
  "blob-report",
  "reports",
  "coverage",
  ".runtime",
  ".state",
  "state",
  ".worktrees",
  ".browser-profile",
]);
// Anchored at the repository root: .gitignore `/plans/` and .dockerignore
// `matrices/`. A tracked tests/plans/ or tests/matrices/ is scanned.
const ROOT_ONLY_DIRECTORIES = new Set(["plans", "matrices"]);
const SKIPPED_NAMES =
  /^(\.sandbox.*|\.env(\..*)?|.*-(token|secret)\.txt|package-lock\.json|pnpm-lock\.yaml|CHANGELOG\.md)$/;
// Pending changesets are release notes, consumed into CHANGELOG.md (skipped
// above) by the version pull request, so an allow-list entry naming one would
// go stale on every release.
const SKIPPED_PATHS =
  /^(\.changeset\/.*|docs\/linear-(issues|mapping)\.md|tests\/atmosphere\/examples\/.*)$/;
const TEXT_FILE = /\.(md|mjs|js|ts|svelte|py|sh|ya?ml|json|txt)$/;

/** Repository-relative text files to scan, in path order. */
export function scannedFiles(root) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          !SKIPPED_DIRECTORIES.has(entry.name) &&
          !(directory === root && ROOT_ONLY_DIRECTORIES.has(entry.name)) &&
          !SKIPPED_NAMES.test(entry.name)
        )
          walk(path);
        continue;
      }
      const file = relative(root, path).split(sep).join("/");
      if (
        entry.isFile() &&
        TEXT_FILE.test(entry.name) &&
        !SKIPPED_NAMES.test(entry.name) &&
        !SKIPPED_PATHS.test(file)
      )
        files.push(file);
    }
  };
  walk(root);
  return files.sort((a, b) => Number(a > b) - Number(a < b));
}

export function repositoryMentions(root, accepted, exempt) {
  return scannedFiles(root)
    .filter((file) => !exempt.includes(file))
    .flatMap((file) =>
      findVersionMentions(readFileSync(join(root, file), "utf8"), accepted).map(
        (mention) => ({ file, ...mention }),
      ),
    );
}
