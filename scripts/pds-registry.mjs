#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";

async function protectedFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 65_536)
      throw new Error("InvalidProtectedInput");
    const buffer = Buffer.alloc(65_537);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        used,
        buffer.length - used,
        null,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > 65_536) throw new Error("InvalidProtectedInput");
    return buffer.subarray(0, used).toString("utf8");
  } finally {
    await file.close();
  }
}
const requestFileCommands = new Set([
  "stage",
  "stage-successor",
  "attest",
  "associate",
  "reauthorize",
  "promote",
  "withdraw",
  "activate",
  "lifecycle",
  "drain-start",
  "drain-cancel",
  "release-retention",
]);
const postCommands = new Set([
  "stage",
  "stage-successor",
  "activate",
  "lifecycle",
  "drain-start",
  "drain-cancel",
  "release-retention",
  "check",
  "policy",
  "attest",
  "associate",
  "reauthorize",
  "promote",
  "withdraw",
  "revoke-callback",
  "rewrap",
]);
const hostActionCommands = new Set([
  "attest",
  "associate",
  "reauthorize",
  "promote",
  "withdraw",
]);
// Everything printed is either a fixed message or JSON built from fields this
// script selected. The server's response is never written verbatim: control
// characters are escaped (JSON.stringify already escapes the C0 range; the
// rest, such as C1 controls and the Unicode line separators, are escaped here)
// so a value can never start another log line.
const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
function printable(text) {
  return text.replace(
    CONTROL_CHARACTERS,
    (character) =>
      String.raw`\u` + character.codePointAt(0).toString(16).padStart(4, "0"),
  );
}
function printLine(text) {
  console.log(printable(text));
}
// The server's stable error code is a short identifier; anything else is dropped.
function stableCode(value) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value))
    return "";
  return value.replaceAll(/[^A-Za-z0-9]/g, "");
}
const drainItemStates = [
  "pending",
  "admitted",
  "complete",
  "cancelled",
  "abandoned",
];
/** The run a drain command answers, reduced to the fields printed. */
function drainRun(result) {
  const { hostId, id, state, targetHostId, version, counts, finishing } =
    result ?? {};
  if (
    typeof hostId !== "string" ||
    typeof id !== "string" ||
    !["active", "cancelled", "complete"].includes(state) ||
    (targetHostId !== null && typeof targetHostId !== "string") ||
    !Number.isSafeInteger(version) ||
    !counts ||
    typeof counts !== "object" ||
    !drainItemStates.every((name) => Number.isSafeInteger(counts[name])) ||
    !Number.isSafeInteger(finishing)
  )
    throw new Error("UnexpectedDrainResult");
  return {
    hostId,
    id,
    state,
    targetHostId,
    version,
    finishing,
    counts: Object.fromEntries(
      drainItemStates.map((name) => [name, counts[name]]),
    ),
  };
}
/** What `drain-status` prints: no run, or the run (which carries the moves a
 * cancel left to finish) with the items that carry an error code, and the
 * answers that decide whether a move can start now. */
function drainStatus(result, host) {
  const { drain, gate } = result ?? {};
  if (drain === null) return { drain: null };
  const run = drainRun(drain);
  const { errors } = drain;
  const isListedError = (item) =>
    typeof item?.did === "string" && typeof item?.errorCode === "string";
  const isGate = (value) =>
    value === null ||
    (typeof value?.sourceReadable === "boolean" &&
      typeof value?.destinationEligible === "boolean");
  if (
    run.hostId !== host ||
    !Array.isArray(errors) ||
    !errors.every(isListedError) ||
    !isGate(gate)
  )
    throw new Error("UnexpectedDrainStatusResult");
  return {
    ...run,
    errors: errors.map(({ did, errorCode }) => ({ did, errorCode })),
    gate:
      gate === null
        ? null
        : {
            sourceReadable: gate.sourceReadable,
            destinationEligible: gate.destinationEligible,
          },
  };
}
const retentionNote =
  "Released by the operator. Nothing was removed from any PDS; the retained copies and their backups stay with the operator.";
const retentionCounts = ["retainedSources", "reservedKeys", "deletedAccounts"];
/** The named counts of a result, each a safe integer, and nothing else. */
function counts(value, names) {
  if (!names.every((name) => Number.isSafeInteger(value?.[name])))
    throw new Error("UnexpectedRetentionResult");
  return Object.fromEntries(names.map((name) => [name, value[name]]));
}
/** What `release-retention` prints: the record, and that the operator released
 * the obligations and nothing was removed. */
function retentionRelease(result, host) {
  if (
    result?.hostId !== host ||
    result.releasedBy !== "operator" ||
    !Number.isSafeInteger(result.releasedAt)
  )
    throw new Error("UnexpectedRetentionResult");
  return {
    hostId: result.hostId,
    releasedBy: "operator",
    releasedAt: result.releasedAt,
    obligations: counts(result.obligations, retentionCounts),
    note: retentionNote,
  };
}
/** What `retirement-status` prints: what is still placed or open on the host,
 * the retained obligations, the latest release if any and the reference check. */
function retirementStatus(result) {
  const { report, references } = result ?? {};
  const { placements, operations, retention } = report ?? {};
  const { released } = retention ?? {};
  if (
    !["mapped", "blocked", "unmapped"].includes(references) ||
    !["none", "active"].includes(operations?.drain) ||
    (released !== null &&
      (released?.releasedBy !== "operator" ||
        typeof released.current !== "boolean" ||
        !Number.isSafeInteger(released.releasedAt)))
  )
    throw new Error("UnexpectedRetirementStatusResult");
  return {
    references,
    placements: counts(placements, ["active", "deactivated", "provisioning"]),
    operations: {
      ...counts(operations, [
        "claimedArrivals",
        "outboundMoves",
        "uncertainAttempts",
      ]),
      drain: operations.drain,
    },
    obligations: counts({ ...retention, ...report }, retentionCounts),
    released: released && {
      releasedBy: "operator",
      releasedAt: released.releasedAt,
      obligations: counts(released.obligations, retentionCounts),
      current: released.current,
      note: retentionNote,
    },
  };
}
function requestBody(command, options, requestFileText) {
  if (requestFileText !== undefined) return JSON.parse(requestFileText);
  if (command === "check")
    return { expectedRevision: Number(options["--revision"]) };
  if (command === "revoke-callback")
    return { revision: Number(options["--revision"]) };
  if (command === "rewrap") return { activeKeyId: options["--active-key-id"] };
  if (command === "policy")
    return {
      revision: Number(options["--revision"]),
      expectedGeneration: Number(options["--expected-generation"]),
      fingerprint: options["--fingerprint"],
    };
  return undefined;
}
const fixedPaths = {
  phase: "/admin/pds-registry/phase",
  activate: "/admin/pds-registry/activate",
  rewrap: "/admin/pds-registry/keyring/rewrap",
  status: "/admin/pds-registry/status",
  trust: "/admin/pds-registry/trust",
};
const hostSuffixes = {
  lifecycle: "/lifecycle",
  "drain-start": "/drain",
  "drain-status": "/drain",
  "drain-cancel": "/drain/cancel",
  "revoke-callback": "/callback/revoke",
  check: "/check",
  policy: "/policy",
  "policy-status": "/policy",
  show: "",
  "release-retention": "/retention/release",
  "retirement-status": "/retirement",
};
function requestPath(command, host) {
  if (Object.hasOwn(fixedPaths, command)) return fixedPaths[command];
  if (["list", "stage", "stage-successor"].includes(command))
    return "/admin/pds-registry/hosts";
  const hostPath = `/admin/pds-registry/hosts/${encodeURIComponent(host)}`;
  if (hostActionCommands.has(command)) return `${hostPath}/${command}`;
  return hostPath + hostSuffixes[command];
}
function timeoutFor(command) {
  if (command === "check") return 35_000;
  if (command === "rewrap") return 120_000;
  return 10_000;
}
function argumentsFor(argv) {
  const [command, ...rest] = argv;
  if (
    ![
      "stage",
      "stage-successor",
      "promote",
      "withdraw",
      "phase",
      "activate",
      "lifecycle",
      "drain-start",
      "drain-status",
      "drain-cancel",
      "release-retention",
      "retirement-status",
      "status",
      "list",
      "check",
      "trust",
      "policy-status",
      "policy",
      "show",
      "attest",
      "associate",
      "reauthorize",
      "revoke-callback",
      "rewrap",
    ].includes(command) ||
    rest.length % 2
  )
    throw new Error("InvalidArguments");
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    if (
      ![
        "--url",
        "--auth-file",
        "--request-file",
        "--host",
        "--revision",
        "--expected-generation",
        "--fingerprint",
        "--active-key-id",
      ].includes(name) ||
      Object.hasOwn(options, name) ||
      !rest[i + 1]
    )
      throw new Error("InvalidArguments");
    options[name] = rest[i + 1];
  }
  const hostCommand = [
    "check",
    "policy-status",
    "policy",
    "show",
    "attest",
    "associate",
    "reauthorize",
    "revoke-callback",
    "lifecycle",
    "drain-start",
    "drain-status",
    "drain-cancel",
    "release-retention",
    "retirement-status",
    "promote",
    "withdraw",
  ].includes(command);
  if (
    !options["--url"] ||
    !options["--auth-file"] ||
    requestFileCommands.has(command) !== Boolean(options["--request-file"]) ||
    hostCommand !== Boolean(options["--host"]) ||
    ["check", "policy", "revoke-callback"].includes(command) !==
      Boolean(options["--revision"]) ||
    (command === "policy") !==
      Boolean(options["--expected-generation"] && options["--fingerprint"]) ||
    (command === "rewrap") !== Boolean(options["--active-key-id"]) ||
    (options["--active-key-id"] && options["--active-key-id"].length > 256) ||
    (command !== "policy" &&
      (options["--expected-generation"] || options["--fingerprint"])) ||
    (hostCommand &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options["--host"])) ||
    (options["--revision"] &&
      (!/^[1-9]\d*$/.test(options["--revision"]) ||
        !Number.isSafeInteger(Number(options["--revision"])))) ||
    (command === "policy" &&
      (!/^(0|[1-9]\d*)$/.test(options["--expected-generation"]) ||
        !Number.isSafeInteger(Number(options["--expected-generation"])) ||
        !/^[a-f0-9]{64}$/.test(options["--fingerprint"])))
  )
    throw new Error("InvalidArguments");
  const base = new URL(options["--url"]);
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw new Error("InvalidArguments");
  return { command, options, base };
}
try {
  const { command, options, base } = argumentsFor(process.argv.slice(2));
  const password = (await protectedFile(options["--auth-file"])).replace(
    /\r?\n$/,
    "",
  );
  if (!password) throw new Error("InvalidProtectedInput");
  const body = requestBody(
    command,
    options,
    requestFileCommands.has(command)
      ? await protectedFile(options["--request-file"])
      : undefined,
  );
  const credentials = Buffer.from(`admin:${password}`).toString("base64");
  const response = await fetch(
    new URL(requestPath(command, options["--host"]), base),
    {
      method: postCommands.has(command) ? "POST" : "GET",
      headers: {
        authorization: `Basic ${credentials}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      // Rewrap makes one transaction per stored row. If it times out it is safe
      // to run again: finished rows stay valid and the repeat continues.
      signal: AbortSignal.timeout(timeoutFor(command)),
    },
  );
  if (!response.ok) {
    // The stable error code is a fixed identifier chosen by the server; print
    // it only when it has that shape, never a free-form message.
    const code = await response
      .json()
      .then((failure) => stableCode(failure?.error))
      .catch(() => "");
    const status = String(response.status).replaceAll(/\D/g, "");
    const suffix = code ? ` ${code}` : "";
    console.error(`Registry request failed (${status}${suffix})`);
    process.exitCode = 1;
  } else {
    const result = await response.json();
    if (command === "phase" || command === "activate") {
      if (
        !["bootstrap", "registry-serving"].includes(result.phase) ||
        !Number.isSafeInteger(result.generation)
      )
        throw new Error("UnexpectedPhaseResult");
      printLine(
        JSON.stringify({ phase: result.phase, generation: result.generation }),
      );
    } else if (command === "lifecycle") {
      if (
        result.hostId !== options["--host"] ||
        !["disabled", "enabled", "draining", "retired"].includes(
          result.lifecycle,
        ) ||
        !Number.isSafeInteger(result.lifecycleVersion)
      )
        throw new Error("UnexpectedLifecycleResult");
      printLine(
        JSON.stringify({
          hostId: result.hostId,
          lifecycle: result.lifecycle,
          lifecycleVersion: result.lifecycleVersion,
          activeRevision: result.activeRevision,
        }),
      );
    } else if (command === "drain-start" || command === "drain-cancel") {
      const run = drainRun(result);
      if (run.hostId !== options["--host"])
        throw new Error(
          command === "drain-start"
            ? "UnexpectedDrainStartResult"
            : "UnexpectedDrainCancelResult",
        );
      printLine(JSON.stringify(run));
    } else if (command === "drain-status") {
      printLine(JSON.stringify(drainStatus(result, options["--host"])));
    } else if (command === "release-retention") {
      printLine(JSON.stringify(retentionRelease(result, options["--host"])));
    } else if (command === "retirement-status") {
      printLine(JSON.stringify(retirementStatus(result)));
    } else if (command === "revoke-callback") {
      if (result.revoked !== true)
        throw new Error("UnexpectedRevocationResult");
      printLine(JSON.stringify({ revoked: true }));
    } else if (command === "status")
      printLine(
        JSON.stringify({
          configured: result.configured === true,
          ready: result.ready === true,
          missingCount: Number.isSafeInteger(result.missingCount)
            ? result.missingCount
            : null,
          activeKeyId:
            typeof result.activeKeyId === "string" ? result.activeKeyId : null,
          referencedKeyIds: Array.isArray(result.referencedKeyIds)
            ? result.referencedKeyIds.filter((id) => typeof id === "string")
            : [],
        }),
      );
    else if (command === "rewrap") {
      const counts = [
        "rewrapped",
        "alreadyCurrent",
        "conflicts",
        "retiredReplays",
      ];
      if (!counts.every((name) => Number.isSafeInteger(result[name])))
        throw new Error("UnexpectedRewrapResult");
      printLine(
        JSON.stringify(
          Object.fromEntries(counts.map((name) => [name, result[name]])),
        ),
      );
    } else if (command === "trust") {
      const { issuer, serviceDid, jwtPublicKeyHex, plcRotationKeyDid } = result;
      printLine(
        JSON.stringify({
          issuer,
          serviceDid,
          jwtPublicKeyHex,
          plcRotationKeyDid,
        }),
      );
    } else if (command === "policy-status") {
      const project = (value) =>
        value && {
          revision: value.revision,
          generation: value.generation,
          fingerprint: value.fingerprint,
        };
      printLine(
        JSON.stringify({
          current: project(result.current),
          intended: project(result.intended),
        }),
      );
    } else if (command === "policy") {
      const { revision, generation, fingerprint } = result.policy;
      if (
        revision !== Number(options["--revision"]) ||
        fingerprint !== options["--fingerprint"]
      )
        throw new Error("UnexpectedPolicyResult");
      printLine(
        JSON.stringify({ policy: { revision, generation, fingerprint } }),
      );
    } else if (command === "check") {
      const last = result.outbound?.last;
      if (last?.revision !== Number(options["--revision"]))
        throw new Error("UnexpectedCheckRevision");
      printLine(
        JSON.stringify({
          outbound: {
            pending: result.outbound?.pending === true,
            last: last && {
              revision: last.revision,
              direction: last.direction,
              receiptId: last.receiptId,
              generation: last.generation,
              manifestFingerprint: last.manifestFingerprint,
              verifierVersion: last.verifierVersion,
              verifierPolicyFingerprint: last.verifierPolicyFingerprint,
              verifierPolicyGeneration: last.verifierPolicyGeneration,
              observedAt: last.observedAt,
              completedAt: last.completedAt,
              expiresAt: last.expiresAt,
              expired: last.expired === true,
              publicDidOk: last.publicDidOk === true,
              internalDidOk: last.internalDidOk === true,
              publicMetadataOk: last.publicMetadataOk === true,
              internalMetadataOk: last.internalMetadataOk === true,
              adminAttempted: last.adminAttempted === true,
              adminOk: last.adminOk === true,
              reason: last.reason,
            },
          },
          inbound: "unproven",
          association: result.association,
        }),
      );
      if (last?.reason !== "ok") process.exitCode = 1;
    } else if (
      ["show", "attest", "associate", "reauthorize"].includes(command)
    ) {
      printLine(JSON.stringify(result));
    } else if (command === "promote") {
      const { hostId, revision, previousRevision, changes, lifecycle } = result;
      if (
        hostId !== options["--host"] ||
        !Number.isSafeInteger(revision) ||
        !Number.isSafeInteger(previousRevision) ||
        !Array.isArray(changes)
      )
        throw new Error("UnexpectedPromoteResult");
      printLine(
        JSON.stringify({
          hostId,
          revision,
          previousRevision,
          changes: changes.filter((change) => typeof change === "string"),
          lifecycle,
        }),
      );
    } else if (command === "withdraw") {
      if (result.hostId !== options["--host"])
        throw new Error("UnexpectedWithdrawResult");
      printLine(
        JSON.stringify({
          hostId: result.hostId,
          revision: result.revision,
          activeRevision: result.activeRevision,
          stagedRevision: result.stagedRevision,
        }),
      );
    } else if (command === "stage" || command === "stage-successor") {
      const {
        hostId,
        serviceDid,
        publicUrl,
        internalUrl,
        order,
        revision,
        stagedIncomingMigration,
      } = result.staged;
      printLine(
        JSON.stringify({
          staged: {
            hostId,
            serviceDid,
            publicUrl,
            internalUrl,
            order,
            revision,
            stagedIncomingMigration,
          },
        }),
      );
    } else {
      printLine(
        JSON.stringify({
          hosts: result.hosts.map(
            ({
              hostId,
              revision,
              order,
              association,
              lifecycle,
              activeRevision,
              stagedRevision,
            }) => ({
              hostId,
              revision,
              order,
              association,
              lifecycle,
              activeRevision,
              stagedRevision,
            }),
          ),
        }),
      );
    }
  }
} catch {
  console.error(
    "Registry command failed; check protected inputs and connection",
  );
  process.exitCode = 1;
}
