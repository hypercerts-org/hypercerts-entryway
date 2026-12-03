// Sandbox access to the operator CLI (scripts/pds-registry.mjs) for harness
// code that runs in the test container: enrollment and the registry admin
// helper. The administrator secret and each request body are written to a
// private mkdtemp directory with mode 0600 and removed on close; nothing is
// printed or written to test artifacts.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `check` waits up to 35 s for the PDS and `rewrap` up to 120 s for one
// transaction per stored row; the process deadline sits just past the CLI's.
const COMMAND_TIMEOUTS_MS = { check: 60_000, rewrap: 150_000 };
const DEFAULT_TIMEOUT_MS = 20_000;

/** Process deadline for one CLI invocation. */
export function commandTimeout(command) {
  return COMMAND_TIMEOUTS_MS[command] ?? DEFAULT_TIMEOUT_MS;
}

/** Stable failure of a registry request: `Registry request failed (<status>
 * <Code>)` on stderr. Returns { status, code }; both are undefined when the
 * CLI failed before reaching the server. */
export function parseFailure(stderr) {
  const match =
    /Registry request failed \((\d{3})(?: ([A-Za-z][A-Za-z0-9]*))?\)/.exec(
      stderr,
    );
  return {
    status: match ? Number(match[1]) : undefined,
    code: match?.[2],
  };
}

/**
 * Message for a failed invocation: exit status, signal and spawn error code
 * (a timeout has no status), the CLI's stderr and, for `check`, the receipt
 * reason from its stdout (the CLI exits 1 with the receipt printed). Only a
 * short token of reason characters is copied from stdout, never other fields.
 */
export function failureMessage(command, result) {
  const details = [
    `status=${result.status}`,
    ...(result.signal ? [`signal=${result.signal}`] : []),
    ...(result.error?.code ? [`error=${result.error.code}`] : []),
  ].join(" ");
  let reason = "";
  if (command === "check") {
    try {
      const value = JSON.parse(result.stdout ?? "").outbound?.last?.reason;
      if (typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value))
        reason = ` reason=${value}`;
    } catch {
      // No receipt was printed.
    }
  }
  return `Registry ${command} failed (${details})${reason}: ${(result.stderr ?? "").trim()}`;
}

/** CLI argument list for one command. */
export function commandArguments(
  command,
  { url, authFile, requestFile, host, revision, args = [] },
) {
  return [
    "scripts/pds-registry.mjs",
    command,
    "--url",
    url,
    "--auth-file",
    authFile,
    ...(host === undefined ? [] : ["--host", host]),
    ...(revision === undefined ? [] : ["--revision", String(revision)]),
    ...(requestFile === undefined ? [] : ["--request-file", requestFile]),
    ...args,
  ];
}

/**
 * Open the CLI for a sandbox authority. `run(command, { host, revision, body,
 * args })` returns the parsed JSON output and throws on a non-zero exit;
 * `runExpectingFailure` returns { status, code } of a refused request and
 * throws when the command succeeds. Call `close()` to remove the private files.
 */
export async function openRegistryCli({ issuer, adminPassword }) {
  const directory = await mkdtemp(join(tmpdir(), "registry-cli-"));
  const authFile = join(directory, "auth");
  const requestFile = join(directory, "request");
  await writeFile(authFile, adminPassword, { mode: 0o600 });
  const invoke = async (command, { host, revision, body, args } = {}) => {
    if (body !== undefined)
      await writeFile(requestFile, JSON.stringify(body), { mode: 0o600 });
    return spawnSync(
      process.execPath,
      commandArguments(command, {
        url: issuer,
        authFile,
        requestFile: body === undefined ? undefined : requestFile,
        host,
        revision,
        args,
      }),
      { encoding: "utf8", timeout: commandTimeout(command) },
    );
  };
  return {
    async run(command, options) {
      const result = await invoke(command, options);
      if (result.status !== 0) throw new Error(failureMessage(command, result));
      return JSON.parse(result.stdout);
    },
    async runExpectingFailure(command, options) {
      const result = await invoke(command, options);
      if (result.status === 0)
        throw new Error(
          `Registry ${command} succeeded but was expected to fail`,
        );
      return parseFailure(result.stderr);
    },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}
