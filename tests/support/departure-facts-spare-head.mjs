// Head rule of the harness-only spare (decision 2026-12-06-b0-spare-head-rule
// §3.1-3.2). One function, one fixed code per refusal. The may-differ list is
// read from the allocation head with `git show`, never from the spare head, so
// a repair cannot widen its own allowance. Nothing here changes state.
//
// Contributors: a refusal carries a code and, for the path rule only, the
// offending tracked paths. No other value is ever printed.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";

export const LIST_PATH = "tests/support/spare-may-differ.json";
const HEX40 = /^[0-9a-f]{40}$/;

export class SpareHeadError extends Error {
  constructor(code, paths = []) {
    super(code);
    this.code = code;
    this.paths = paths;
  }
}
const refuse = (code, paths) => {
  throw new SpareHeadError(code, paths);
};

/** Code-unit order, the same on every locale (never `localeCompare`). */
export const byCodeUnit = (a, b) => Number(a > b) - Number(a < b);

/** A refused private read: carries no path and no file content. */
export class PrivateReadError extends Error {
  constructor(absent) {
    super("private read refused");
    this.absent = absent;
  }
}

/**
 * Bytes of a private regular file (owned by this user, mode 0600), validated
 * and read on one opened descriptor. A final symlink is never followed and
 * O_NONBLOCK makes a FIFO open return at once so that `fstat` refuses it.
 * `absent` is true only when nothing exists there (ENOENT/ENOTDIR).
 */
export function readPrivateBytes(path) {
  let descriptor;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    throw new PrivateReadError(
      error?.code === "ENOENT" || error?.code === "ENOTDIR",
    );
  }
  try {
    const info = fstatSync(descriptor);
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      (info.mode & 0o777) !== 0o600
    )
      throw new PrivateReadError(false);
    return readFileSync(descriptor);
  } catch (error) {
    throw error instanceof PrivateReadError
      ? error
      : new PrivateReadError(false);
  } finally {
    closeSync(descriptor);
  }
}

/** JSON of a private regular file; a parse failure is a refused read too. */
export function readPrivateJson(path) {
  const bytes = readPrivateBytes(path);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new PrivateReadError(false);
  }
}

// `*` matches within one path segment, a trailing `/**` matches everything below.
function matches(entry, path) {
  if (entry.endsWith("/**")) return path.startsWith(entry.slice(0, -2));
  const pattern = entry
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${pattern}$`).test(path);
}

function readList(git, allocationHead) {
  let text;
  try {
    text = git("show", `${allocationHead}:${LIST_PATH}`);
  } catch {
    return refuse("SPARE_LIST");
  }
  let entries;
  try {
    entries = JSON.parse(text).entries;
  } catch {
    return refuse("SPARE_LIST");
  }
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((entry) => typeof entry === "string" && entry !== "")
  )
    refuse("SPARE_LIST");
  return {
    entries,
    digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
  };
}

/**
 * @param {(...args: string[]) => string} git runs git in the controlling worktree
 * @param {{allocationHead: string, suppliedHead: string}} input
 * @returns {{head: string, changed: string[], listDigest: string}}
 */
export function checkSpareHead(git, { allocationHead, suppliedHead }) {
  if (!HEX40.test(String(allocationHead)) || !HEX40.test(String(suppliedHead)))
    refuse("SPARE_HEAD_FORMAT");
  let head;
  try {
    head = git("rev-parse", "HEAD").trim();
  } catch {
    return refuse("SPARE_HEAD_MISMATCH");
  }
  if (head !== suppliedHead) refuse("SPARE_HEAD_MISMATCH");
  try {
    git("merge-base", "--is-ancestor", allocationHead, head);
  } catch {
    refuse("SPARE_NOT_DESCENDANT");
  }
  // Tracked changes and untracked files anywhere; ignored files where the
  // harness lives, which neither the diff nor a plain status would show.
  if (
    git("status", "--porcelain", "--untracked-files=all").trim() !== "" ||
    git(
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
      "--",
      "tests/support/",
    ).trim() !== ""
  )
    refuse("SPARE_TREE_DIRTY");
  const list = readList(git, allocationHead);
  const changed = git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    allocationHead,
    head,
  )
    .split("\0")
    .filter(Boolean)
    .sort(byCodeUnit);
  const offending = changed.filter(
    (path) => !list.entries.some((entry) => matches(entry, path)),
  );
  if (offending.length > 0) refuse("SPARE_PATH_BOUND", offending);
  return { head, changed, listDigest: list.digest };
}

/** Checks again immediately before `spare.json` is written (nothing moved since admission). */
export function confirmSpareHead(git, input, admitted) {
  const again = checkSpareHead(git, input);
  if (
    again.head !== admitted.head ||
    again.listDigest !== admitted.listDigest ||
    JSON.stringify(again.changed) !== JSON.stringify(admitted.changed)
  )
    refuse("SPARE_MOVED");
  return again;
}

/** The receipt statement the spare's identity file carries (decision §3.5). */
export const SPARE_RECEIPT_STATEMENT =
  "this receipt is from the harness-only spare; the same bundle was restored a second time; the spare head differs from the build's head only in the listed harness files; the build was not repeated.";

export const SPARE_RECORD_KEYS = [
  "admittedAt",
  "allocationHead",
  "changed",
  "mode",
  "rootCause",
  "sealDigest",
  "spareHead",
];
export const SPARE_CAPTURE_RECORD_KEYS = [
  "admittedAt",
  "allocationHead",
  "changed",
  "mode",
  "preCaptureDigest",
  "rootCause",
  "spareHead",
];
// The seal a capture-completing spare writes (decision 2026-12-06-b0-capture-
// spare §3.6): the eight keys of a main seal plus four.
export const SPARE_SEAL_KEYS = [
  "allocationHead",
  "buildSummary",
  "capture",
  "captureHead",
  "facts",
  "index",
  "manifest",
  "preCapture",
  "preDeparture",
  "rowsBuild",
  "sidecar",
  "spareRecord",
];
export const SPARE_CAPTURE_STATEMENT =
  "this receipt is from the harness-only spare; the main attempt's capture did not complete; the spare captured the stopped project, whose containers had not been started since the build's services were stopped, and then restored it; the spare head differs from the build's head only in the listed harness files; the build was not repeated.";
const ROOT_CAUSE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const isRootCauseToken = (value) =>
  typeof value === "string" && ROOT_CAUSE.test(value);

const digestOfBytes = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const digestOfFile = (path) => digestOfBytes(readPrivateBytes(path));

/** The parsed spare.json of a held run, or null when there is none or it is not JSON. */
export function readSpareRecord(ownerDirectory) {
  try {
    return JSON.parse(readFileSync(join(ownerDirectory, "spare.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * State of seal.json against a capture-mode spare record: `absent`, `valid`
 * (a private completed-by-spare seal naming this record, anchor and head) or
 * `invalid` (anything else, including a main-attempt seal).
 */
export function captureSealState(ownerDirectory, record) {
  let seal;
  try {
    seal = readPrivateJson(join(ownerDirectory, "seal.json"));
  } catch (error) {
    return error instanceof PrivateReadError && error.absent
      ? "absent"
      : "invalid";
  }
  try {
    return seal !== null &&
      typeof seal === "object" &&
      Object.keys(seal).sort(byCodeUnit).join() === SPARE_SEAL_KEYS.join() &&
      seal.capture === "completed-by-spare" &&
      seal.allocationHead === record.allocationHead &&
      seal.captureHead === record.spareHead &&
      seal.preCapture === record.preCaptureDigest &&
      seal.spareRecord === digestOfFile(join(ownerDirectory, "spare.json"))
      ? "valid"
      : "invalid";
  } catch {
    return "invalid";
  }
}

/**
 * True only when `spare.json` in the owner directory is a valid, private,
 * once-written record for this allocation and every condition of the head rule
 * still holds at the current HEAD. Any deviation, including a read error, is false.
 * Restore mode needs the main seal; capture mode needs a matching anchor and
 * either no seal yet or the spare-made seal.
 */
export function spareHeadAdmitted(git, ownerDirectory, allocationHead) {
  try {
    const record = readPrivateJson(join(ownerDirectory, "spare.json"));
    if (
      record === null ||
      typeof record !== "object" ||
      record.allocationHead !== allocationHead ||
      !isRootCauseToken(record.rootCause) ||
      typeof record.admittedAt !== "string" ||
      !Array.isArray(record.changed)
    )
      return false;
    const keys = Object.keys(record).sort(byCodeUnit).join();
    if (record.mode === "restore") {
      if (keys !== SPARE_RECORD_KEYS.join()) return false;
      // One read: the mode check and the digest are of the same bytes.
      if (record.sealDigest !== digestOfFile(join(ownerDirectory, "seal.json")))
        return false;
    } else if (record.mode === "capture") {
      if (keys !== SPARE_CAPTURE_RECORD_KEYS.join()) return false;
      const anchor = join(ownerDirectory, "pre-capture.json");
      if (
        record.preCaptureDigest !== digestOfFile(anchor) ||
        captureSealState(ownerDirectory, record) === "invalid"
      )
        return false;
    } else return false;
    const checked = checkSpareHead(git, {
      allocationHead,
      suppliedHead: record.spareHead,
    });
    return JSON.stringify(checked.changed) === JSON.stringify(record.changed);
  } catch {
    return false;
  }
}
