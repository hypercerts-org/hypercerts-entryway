// Host-side Compose plumbing of the departure-facts slots (unit B0-U2b). A slot
// starts the build in the browser image and a leg or the observation in the test
// image of the owned project, through the same project name and Compose files
// the launcher uses. Only the launcher's private allocation may enter: the
// project, checkout, Docker context, report directory and allocation token come
// from its environment, and every helper container carries the allocation token
// as a label so the launcher's teardown can find and remove a survivor. Nothing
// secret is passed on a command line: the bundle is bind-mounted, never copied.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const HELPER_LABEL = "com.hypercerts.entryway.departure-facts-helper";
const root = resolve(import.meta.dirname, "../..");
const PROJECT = /^hypercerts-entryway(-[a-z0-9_-]+)?$/;
const TOKEN = /^[A-Za-z0-9]{16,128}$/;
export const CONTAINER_BUNDLE = "/run/departure-facts/bundle";
export const CONTAINER_RECEIPTS = "/run/departure-facts/receipts";
export const CONTAINER_ACCESS = "/run/incoming-access.json";

export class AllocationError extends Error {
  constructor() {
    super("code=DEPARTURE_FACTS_ALLOCATION");
    this.name = "AllocationError";
  }
}

/** The launcher's allocation, or `AllocationError` (a fixed code, no values). */
export function readAllocation(env = process.env) {
  const project = env.SANDBOX_PROJECT ?? "";
  const checkout = env.SANDBOX_CHECKOUT ?? "";
  const context = env.DOCKER_CONTEXT ?? "";
  const token = env.DEPARTURE_FACTS_ALLOCATION_TOKEN ?? "";
  const report = env.ACCEPTANCE_REPORT_DIR ?? "";
  if (
    !PROJECT.test(project) ||
    !isAbsolute(checkout) ||
    !context ||
    !TOKEN.test(token) ||
    !isAbsolute(report)
  )
    throw new AllocationError();
  return { project, checkout, context, token, report };
}

/** The argument vector of one `docker compose run` in the owned project. */
export function composeRunArgv(
  allocation,
  { service, command, volumes, environment },
) {
  return [
    "--context",
    allocation.context,
    "compose",
    "--project-name",
    allocation.project,
    "-f",
    join(allocation.checkout, "compose.yaml"),
    "-f",
    join(root, "tests/atmosphere/stacks/incoming-source-mail.yaml"),
    "run",
    "--rm",
    "--no-deps",
    "--label",
    `${HELPER_LABEL}=${allocation.token}`,
    ...volumes.flatMap((volume) => ["--volume", volume]),
    ...environment.flatMap((entry) => ["-e", entry]),
    service,
    ...command,
  ];
}

export function accessMount(allocation) {
  const path = join(allocation.checkout, "incoming-access.json");
  if (!existsSync(path)) throw new AllocationError();
  return `${path}:${CONTAINER_ACCESS}:ro`;
}

/**
 * Runs `docker` with `argv` and resolves its exit status. A SIGTERM or SIGINT to
 * this process is forwarded to the client and ends this process with 143 or
 * 130; a client that ignores it is killed after `graceMs`.
 */
export function runDocker(argv, { spawnImpl = spawn, graceMs = 10_000 } = {}) {
  return new Promise((done) => {
    const child = spawnImpl("docker", argv, { stdio: "inherit" });
    let signalled = null;
    const forward = (signal, code) => () => {
      signalled = code;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), graceMs).unref();
    };
    process.once("SIGTERM", forward("SIGTERM", 143));
    process.once("SIGINT", forward("SIGINT", 130));
    child.on("error", () => done(signalled ?? 127));
    child.on("exit", (code) => done(signalled ?? code ?? 1));
  });
}
