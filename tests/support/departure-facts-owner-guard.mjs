// Owner guard of the departure-facts group (plan 013a §4.7), on the pattern of
// incoming-owner-guard.mjs. Every lifecycle step re-checks the private owner
// manifest the launcher wrote before provisioning; any deviation stops the step
// with one fixed message and no value from the manifest, the token or the
// environment.
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { requireExecutable } from "./executable-path.mjs";
import {
  readPrivateJson,
  spareHeadAdmitted,
} from "./departure-facts-spare-head.mjs";

try {
  const [root, marker, project, checkout, context, state = "", mode = ""] =
    process.argv.slice(2);
  const token = process.env.DEPARTURE_FACTS_ALLOCATION_TOKEN ?? "";
  const gitBinary = requireExecutable(process.env.ENTRYWAY_GIT_BIN);
  const owner = dirname(marker);
  const runtime = dirname(owner);
  const controllerRoot = dirname(dirname(runtime));
  const runId = basename(owner);
  const expected =
    "hypercerts-entryway-" +
    createHash("sha256")
      .update(runId + "\n")
      .digest("hex")
      .slice(0, 32);
  function plain(path) {
    if (
      resolve(path) !== path ||
      realpathSync(path) !== path ||
      lstatSync(path).isSymbolicLink()
    )
      throw new Error("Guard check failed");
  }
  for (const path of [runtime, owner, checkout]) plain(path);
  const git = (...args) =>
    execFileSync(gitBinary, ["-C", controllerRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  if (
    !/^[0-9a-f]{64}$/.test(token) ||
    git("rev-parse", "--show-toplevel") !== controllerRoot ||
    root !== controllerRoot ||
    runtime !== join(controllerRoot, "tests/.runtime") ||
    !/^departure-facts-[A-Za-z0-9]{24}$/.test(runId) ||
    marker !== join(owner, "owner.json") ||
    checkout !== join(owner, "atmosphereinabox") ||
    project !== expected ||
    (lstatSync(owner).mode & 0o777) !== 0o700
  )
    throw new Error("Guard check failed");
  // One descriptor: never a symlink, a regular private file, read once.
  const data = readPrivateJson(marker);
  const recorded = Buffer.from(String(data.token), "utf8");
  const presented = Buffer.from(token, "utf8");
  if (
    recorded.length !== presented.length ||
    !timingSafeEqual(recorded, presented) ||
    data.runId !== runId ||
    data.project !== project ||
    data.checkout !== checkout ||
    data.context !== context ||
    data.bundle !== join(owner, "bundle") ||
    // The allocation head, or the one admitted spare head (spare.json valid
    // and the head rule still true); owner.json itself is never rewritten.
    // `admission` is passed only by the spare's own admission step, which
    // applies the head rule itself before spare.json exists.
    // departure-facts-spare.sh is the sole caller of `admission`.
    (mode !== "admission" &&
      data.worktreeHead !== git("rev-parse", "HEAD") &&
      !spareHeadAdmitted(git, owner, data.worktreeHead))
  )
    throw new Error("Guard check failed");
  try {
    lstatSync(data.bundle);
  } catch {
    // The bundle does not exist until the launcher creates it.
    data.bundle = "";
  }
  if (data.bundle) {
    plain(data.bundle);
    if ((lstatSync(data.bundle).mode & 0o777) !== 0o700)
      throw new Error("Guard check failed");
  }
  if (state) {
    for (const path of [
      join(checkout, "state"),
      join(checkout, "state/manifest.json"),
      join(checkout, "compose.yaml"),
    ])
      plain(path);
    if (
      JSON.parse(readFileSync(join(checkout, "state/manifest.json"), "utf8"))
        .project !== project
    )
      throw new Error("Guard check failed");
  }
} catch {
  console.error("Invalid departure-facts ownership");
  process.exit(1);
}
