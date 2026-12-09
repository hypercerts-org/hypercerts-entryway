// Sandbox access to Entryway's admin XRPC endpoints
// (/xrpc/org.hypercerts.entryway.admin.*) for headless harness code: enrollment
// and the registry admin helper. Uses the headless ADMIN_PASSWORD fallback over
// verified HTTPS; no secrets are ever written to test artifacts.

const NSID_PREFIX = "/xrpc/org.hypercerts.entryway.admin.";
const COMMAND_TIMEOUTS_MS = { check: 60_000, rewrap: 150_000 };
const DEFAULT_TIMEOUT_MS = 20_000;
const DRAIN_ITEM_STATES = [
  "pending",
  "admitted",
  "complete",
  "cancelled",
  "abandoned",
];
const RETENTION_COUNTS = ["retainedSources", "reservedKeys", "deletedAccounts"];

/** Deadline for one admin XRPC invocation. */
export function commandTimeout(command) {
  return COMMAND_TIMEOUTS_MS[command] ?? DEFAULT_TIMEOUT_MS;
}

/** Stable failure of a registry request: `Registry request failed (<status>
 * <Code>)`. Returns { status, code }; both are undefined on transport errors. */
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
 * Message for a failed invocation: status, optional check receipt reason, and
 * sanitized stderr.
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

function parseFlagArgs(args = []) {
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    if (args[i]?.startsWith("--") && i + 1 < args.length)
      flags[args[i]] = args[i + 1];
  }
  return flags;
}

/** Maps a harness command name to its XRPC HTTP method, path, and JSON body. */
export function xrpcRequestSpec(
  command,
  { host, revision, body, args = [] } = {},
) {
  const flags = parseFlagArgs(args);
  const queryHost = () =>
    host === undefined ? "" : `?hostId=${encodeURIComponent(host)}`;
  switch (command) {
    case "phase":
      return { method: "GET", path: `${NSID_PREFIX}getAuthorityPhase` };
    case "activate":
      return { method: "POST", path: `${NSID_PREFIX}activateAuthority`, body };
    case "trust":
      return { method: "GET", path: `${NSID_PREFIX}getPublicTrust` };
    case "status":
      return { method: "GET", path: `${NSID_PREFIX}getKeyringStatus` };
    case "rewrap":
      return {
        method: "POST",
        path: `${NSID_PREFIX}rewrapKeyring`,
        body: { activeKeyId: flags["--active-key-id"] ?? body?.activeKeyId },
      };
    case "list":
      return { method: "GET", path: `${NSID_PREFIX}listPdsHosts` };
    case "show":
      return {
        method: "GET",
        path: `${NSID_PREFIX}getPdsHost${queryHost()}`,
      };
    case "stage":
    case "stage-successor":
      return { method: "POST", path: `${NSID_PREFIX}stagePdsHost`, body };
    case "check":
      return {
        method: "POST",
        path: `${NSID_PREFIX}checkPdsHost`,
        body: { hostId: host, expectedRevision: Number(revision) },
      };
    case "attest":
      return {
        method: "POST",
        path: `${NSID_PREFIX}attestPdsHost`,
        body: { hostId: host, ...body },
      };
    case "associate":
      return {
        method: "POST",
        path: `${NSID_PREFIX}associatePdsHost`,
        body: { hostId: host, ...body },
      };
    case "promote":
      return {
        method: "POST",
        path: `${NSID_PREFIX}promotePdsHost`,
        body: { hostId: host, ...body },
      };
    case "withdraw":
      return {
        method: "POST",
        path: `${NSID_PREFIX}withdrawPdsHost`,
        body: { hostId: host, ...body },
      };
    case "reauthorize":
      return {
        method: "POST",
        path: `${NSID_PREFIX}reauthorizePdsHost`,
        body: { hostId: host, ...body },
      };
    case "policy-status":
      return {
        method: "GET",
        path: `${NSID_PREFIX}getPdsPolicy${queryHost()}`,
      };
    case "policy":
      return {
        method: "POST",
        path: `${NSID_PREFIX}transitionPdsPolicy`,
        body: {
          hostId: host,
          revision: Number(revision ?? flags["--revision"]),
          expectedGeneration: Number(
            flags["--expected-generation"] ?? body?.expectedGeneration,
          ),
          fingerprint: flags["--fingerprint"] ?? body?.fingerprint,
        },
      };
    case "revoke-callback":
      return {
        method: "POST",
        path: `${NSID_PREFIX}revokePdsCallback`,
        body: { hostId: host, revision: Number(revision) },
      };
    case "lifecycle":
      return {
        method: "POST",
        path: `${NSID_PREFIX}transitionPdsLifecycle`,
        body: { hostId: host, ...body },
      };
    case "drain-start":
      return {
        method: "POST",
        path: `${NSID_PREFIX}startPdsDrain`,
        body: { hostId: host, ...body },
      };
    case "drain-status":
      return {
        method: "GET",
        path: `${NSID_PREFIX}getPdsDrain${queryHost()}`,
      };
    case "drain-cancel":
      return {
        method: "POST",
        path: `${NSID_PREFIX}cancelPdsDrain`,
        body: { hostId: host, ...body },
      };
    case "retirement-status":
      return {
        method: "GET",
        path: `${NSID_PREFIX}getPdsRetirement${queryHost()}`,
      };
    case "release-retention":
      return {
        method: "POST",
        path: `${NSID_PREFIX}releasePdsRetention`,
        body: { hostId: host, ...body },
      };
    default:
      throw new Error(`UnsupportedRegistryCommand:${command}`);
  }
}

function projectResult(command, result) {
  if (command === "drain-status") {
    const { drain, gate } = result ?? {};
    if (drain === null) return { drain: null };
    return {
      hostId: drain.hostId,
      id: drain.id,
      state: drain.state,
      targetHostId: drain.targetHostId,
      version: drain.version,
      finishing: drain.finishing,
      counts: Object.fromEntries(
        DRAIN_ITEM_STATES.map((name) => [name, drain.counts[name]]),
      ),
      errors: (drain.errors ?? []).map(({ did, errorCode }) => ({
        did,
        errorCode,
      })),
      gate:
        gate === null
          ? null
          : {
              sourceReadable: gate.sourceReadable,
              destinationEligible: gate.destinationEligible,
            },
    };
  }
  if (command === "retirement-status") {
    const { report, references } = result ?? {};
    const { placements, operations, retention, deletedAccounts } = report ?? {};
    const { released } = retention ?? {};
    const obligationCounts = { ...retention, deletedAccounts };
    return {
      references,
      placements: {
        active: placements.active,
        deactivated: placements.deactivated,
        provisioning: placements.provisioning,
      },
      operations: {
        claimedArrivals: operations.claimedArrivals,
        outboundMoves: operations.outboundMoves,
        uncertainAttempts: operations.uncertainAttempts,
        drain: operations.drain,
      },
      obligations: Object.fromEntries(
        RETENTION_COUNTS.map((name) => [name, obligationCounts[name]]),
      ),
      released: released && {
        releasedBy: released.releasedBy,
        releasedAt: released.releasedAt,
        obligations: Object.fromEntries(
          RETENTION_COUNTS.map((name) => [name, released.obligations[name]]),
        ),
        current: released.current,
      },
    };
  }
  return result;
}

/**
 * Open a headless XRPC client for a sandbox authority. `run(command, { host,
 * revision, body, args })` returns the parsed JSON output and throws on error;
 * `runExpectingFailure` returns { status, code } of a refused request and
 * throws when the command succeeds.
 */
export async function openRegistryCli({ issuer, adminPassword }) {
  const base = new URL(issuer);
  if (base.protocol !== "https:") throw new Error("InvalidRegistryOrigin");
  const credentials = Buffer.from(`admin:${adminPassword}`).toString("base64");

  const invoke = async (command, options = {}) => {
    const spec = xrpcRequestSpec(command, options);
    const response = await fetch(new URL(spec.path, base), {
      method: spec.method,
      headers: {
        authorization: `Basic ${credentials}`,
        ...(spec.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      redirect: "error",
      signal: AbortSignal.timeout(commandTimeout(command)),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const code =
        typeof parsed?.error === "string" &&
        /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(parsed.error)
          ? parsed.error
          : "";
      const codeSuffix = code ? ` ${code}` : "";
      const stderr = `Registry request failed (${response.status}${codeSuffix})`;
      return {
        status: 1,
        stdout: text,
        stderr,
        httpStatus: response.status,
        code: code || undefined,
      };
    }
    const projected = projectResult(command, parsed);
    if (command === "check" && projected?.outbound?.last?.reason !== "ok") {
      return {
        status: 1,
        stdout: JSON.stringify(projected),
        stderr: "",
        data: projected,
      };
    }
    return {
      status: 0,
      stdout: JSON.stringify(projected),
      stderr: "",
      data: projected,
    };
  };

  return {
    async run(command, options) {
      const result = await invoke(command, options);
      if (result.status !== 0) throw new Error(failureMessage(command, result));
      return result.data;
    },
    async runRaw(command, options) {
      return invoke(command, options);
    },
    async runExpectingFailure(command, options) {
      const result = await invoke(command, options);
      if (result.status === 0)
        throw new Error(
          `Registry ${command} succeeded but was expected to fail`,
        );
      return parseFailure(result.stderr);
    },
    async close() {},
  };
}
