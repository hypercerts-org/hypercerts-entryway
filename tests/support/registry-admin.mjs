// Registry administration for sandbox gates, run in the test container through
// the operator CLI (registry-cli.mjs). Every subcommand prints one JSON line of
// host ids, revisions, lifecycle states, change names and stable codes; no
// credential is ever printed. The shell restarts the PDS between `stage` and
// `promote`, so the promotion's `restartedBeforeCheck` and
// `configurationApplied` statements are true (runbook order: stage, apply and
// restart, check, promote). A mode change needs no PDS configuration (the
// reference PDS reads no mode flag); its declaration is a fixture declaration
// and is labelled as such.
//
//   show <host> [key=value ...]   prints a summary; each key=value must hold
//     (activeRevision, revision, lifecycle, association, staged, candidate
//     none|present, health)
//   wait-healthy <host> | wait-unhealthy <host>
//   lifecycle <host> enable|drain
//   stage <host> mode <stock|staged> [--expect-blocked]
//   stage <host> outbound|inbound
//   promote <host> [--mode-declared]
//   revoke-callback <host> <revision> | rewrap <keyId> | status
// Drain and retirement (the operator's CLI calls; `lifecycle` also retires):
//   drain-start <host> <target> | drain-cancel <host> | measure-reads <host>
//   drain-status|retirement-status <host> [key=value|key>=n ...]
//   wait-drain <host> <state|key=value|key>=n> ... | drain-quiet <host> <secs>
//   drain-resumed <host> <runId> <completeBefore>   same run, ends complete
//   retire-refused|enable-refused <host> <code> | release-retention <host>
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { openRegistryCli, parseFailure } from "./registry-cli.mjs";
import { readSandboxConfig } from "./sandbox-hosts.mjs";

const MAX_KEY_LENGTH = 128;
const HEALTH_WAIT_MS = 60_000;
const FIXTURE_DECLARATION = "fixture-declaration=configurationApplied";
// A drain moves one account per 30 s worker pass.
const DRAIN_WAITS = { timeoutMs: 600_000, pollMs: 1_000 };
const ITEM_STATES = [
  "pending",
  "admitted",
  "complete",
  "cancelled",
  "abandoned",
];
// What a held run must keep: no item leaves `pending` while the source is
// unreadable (admitted moves may finish or fail meanwhile).
const HELD = ["pending", "sourceReadable"];

/** A unique client key of at most 128 characters. */
export function uniqueKey(label, hostId) {
  const key = `admin-${label}-${hostId}-${randomBytes(8).toString("hex")}`;
  assert.ok(key.length <= MAX_KEY_LENGTH, "KeyTooLong");
  return key;
}

/**
 * Body of `stage-successor` (POST /admin/pds-registry/hosts): exactly host,
 * credentials, expectedRevision and idempotencyKey. The host identity comes
 * from the serving revision in `detail` (the `show` result), never from the
 * fixture, so normalization cannot see an identity change; the capability is
 * always explicit.
 */
export function successorBody(
  detail,
  { stagedIncomingMigration, credentials, idempotencyKey },
) {
  const { active } = detail;
  assert.ok(active, "NoActiveRevision");
  assert.equal(typeof stagedIncomingMigration, "boolean");
  assert.ok(
    idempotencyKey.length > 0 && idempotencyKey.length <= MAX_KEY_LENGTH,
    "InvalidIdempotencyKey",
  );
  return {
    host: {
      hostId: active.hostId,
      serviceDid: active.serviceDid,
      publicUrl: active.publicUrl,
      internalUrl: active.internalUrl,
      order: active.order,
      stagedIncomingMigration,
    },
    credentials,
    expectedRevision: detail.host.revision,
    idempotencyKey,
  };
}

/** Body of `promote`; `modeDeclared` is sent exactly when the mode changes. */
export function promoteBody({
  revision,
  receiptId,
  idempotencyKey,
  modeDeclared,
}) {
  return {
    revision,
    receiptId,
    idempotencyKey,
    configurationApplied: true,
    restartedBeforeCheck: true,
    ...(modeDeclared ? { modeDeclared: true } : {}),
  };
}

/** Body of `lifecycle`, from the host in a `show` result. */
export function lifecycleBody(host, command, commandKey) {
  return {
    command,
    revision: host.activeRevision,
    expectedLifecycleVersion: host.lifecycleVersion,
    commandKey,
  };
}

/** The non-secret facts of a `show` result that the gates assert on. */
export function summarize(detail) {
  const { host, active, candidate, health, unfinished } = detail;
  return {
    hostId: host.hostId,
    revision: host.revision,
    activeRevision: host.activeRevision,
    lifecycle: host.lifecycle,
    association: host.association,
    staged: active?.stagedIncomingMigration === true,
    candidate: candidate ? "present" : "none",
    health: health?.state ?? null,
    unfinished,
  };
}

/** Throws a message naming each expectation (`key=value`) that does not hold. */
export function assertSummary(summary, expectations) {
  const failed = [];
  for (const expectation of expectations) {
    const separator = expectation.indexOf("=");
    assert.ok(separator > 0, "InvalidExpectation");
    const key = expectation.slice(0, separator);
    assert.ok(
      Object.hasOwn(summary, key) && key !== "unfinished" && key !== "hostId",
      "InvalidExpectation",
    );
    if (String(summary[key]) !== expectation.slice(separator + 1))
      failed.push(
        `${key}: expected ${expectation.slice(separator + 1)}, got ${summary[key]}`,
      );
  }
  assert.equal(
    failed.length,
    0,
    `Unexpected host state (${failed.join("; ")})`,
  );
}

/** The newest revision is "next", the one before it "serving", the rest "earlier". */
function stageRole(index, last) {
  if (index === last) return "next";
  return index === last - 1 ? "serving" : "earlier";
}

/**
 * What the stored inbound verifier must answer for the previous and the
 * current callback token on every revision of an inbound rotation, by stage.
 * `revisions` lists the host's revisions in order; the last is the one that
 * carries the new token and the one before it is the serving one before the
 * promotion. Earlier revisions carry the previous token forward (a successor
 * that omits `inboundToken` keeps it), so they must answer like the old
 * serving revision except that they never serve a callback. `stored` is the
 * revision's own verifier (revoked tokens fail it); `callback` is the placement
 * check, which accepts only the active revision. Keys are `<token>Rev<revision>`.
 */
export function inboundExpectation(stage, revisions) {
  assert.ok(
    Array.isArray(revisions) &&
      revisions.length >= 2 &&
      revisions.every((value) => Number.isSafeInteger(value) && value > 0),
    "InvalidRevisions",
  );
  const no = { stored: false, callback: false };
  const holdsOnly = { stored: true, callback: false };
  const table = {
    // Staged, not promoted: the old token still serves the active (old)
    // revision and is stored on the earlier ones; the new token is stored on
    // the candidate but not yet accepted.
    staged: {
      previous: {
        serving: { stored: true, callback: true },
        earlier: holdsOnly,
        next: no,
      },
      current: { serving: no, earlier: no, next: holdsOnly },
    },
    // Promoted: the new token serves; no old revision verifies a callback,
    // though each verifier still holds the old token until revoked.
    promoted: {
      previous: { serving: holdsOnly, earlier: holdsOnly, next: no },
      current: {
        serving: no,
        earlier: no,
        next: { stored: true, callback: true },
      },
    },
    // The old token revoked (token-level, on every revision of the host).
    revoked: {
      previous: { serving: no, earlier: no, next: no },
      current: {
        serving: no,
        earlier: no,
        next: { stored: true, callback: true },
      },
    },
  }[stage];
  assert.ok(table, "InvalidStage");
  const last = revisions.length - 1;
  return Object.fromEntries(
    ["previous", "current"].flatMap((token) =>
      revisions.map((revision, index) => [
        `${token}Rev${revision}`,
        table[token][stageRole(index, last)],
      ]),
    ),
  );
}

/** Keys of a probe result that differ from the expectation, by name. */
export function inboundMismatches(result, expectation) {
  return Object.entries(expectation)
    .filter(([key, wanted]) => !isDeepStrictEqual(result[key], wanted))
    .map(([key]) => key);
}

/** Whether `show` reports the wanted health for the active revision. */
export function healthReached(detail, wanted) {
  const { health, host } = detail;
  if (!health || health.revision !== host.activeRevision) return false;
  return wanted === "healthy"
    ? health.state === "healthy" && health.fresh === true
    : health.state === "unhealthy";
}

async function waitForHealth(cli, hostId, wanted) {
  const deadline = Date.now() + HEALTH_WAIT_MS;
  for (;;) {
    const detail = await cli.run("show", { host: hostId });
    if (healthReached(detail, wanted)) return detail;
    if (Date.now() > deadline)
      throw new Error(`Host ${hostId} did not become ${wanted}`);
    await delay(1_000);
  }
}

async function fixtureHost(hostId) {
  const host = (await readSandboxConfig()).pds.find(
    (item) => item.id === hostId,
  );
  assert.ok(host, "UnknownFixtureHost");
  return host;
}

async function stage(cli, hostId, kind, flags) {
  const detail = await cli.run("show", { host: hostId });
  const staged = detail.active.stagedIncomingMigration === true;
  let successor;
  if (kind === "stock" || kind === "staged") {
    successor = {
      stagedIncomingMigration: kind === "staged",
      credentials: {},
    };
  } else {
    const fixture = await fixtureHost(hostId);
    successor = {
      stagedIncomingMigration: staged,
      credentials:
        kind === "outbound"
          ? { outboundPassword: fixture.adminPassword }
          : { inboundToken: fixture.callbackToken },
    };
  }
  const body = successorBody(detail, {
    ...successor,
    idempotencyKey: uniqueKey(`stage-${kind}`, hostId),
  });
  if (flags.includes("--expect-blocked")) {
    const failure = await cli.runExpectingFailure("stage-successor", { body });
    assert.deepEqual(
      failure,
      { status: 409, code: "PdsModeChangeBlocked" },
      `Expected a blocked stage, got status=${failure.status} code=${failure.code} unfinished=${JSON.stringify(detail.unfinished)}`,
    );
    const after = await cli.run("show", { host: hostId });
    assert.equal(after.candidate, null, "A blocked stage left a candidate");
    assert.equal(after.host.activeRevision, detail.host.activeRevision);
    return {
      hostId,
      blocked: failure.code,
      activeRevision: after.host.activeRevision,
      unfinished: after.unfinished,
    };
  }
  try {
    const result = await cli.run("stage-successor", { body });
    return { hostId, stagedRevision: result.staged.revision, kind };
  } catch (error) {
    if (parseFailure(error.message).code === "PdsModeChangeBlocked")
      error.message += ` unfinished=${JSON.stringify(detail.unfinished)}`;
    throw error;
  }
}

async function promote(cli, hostId, modeDeclared) {
  const detail = await cli.run("show", { host: hostId });
  assert.ok(detail.candidate, "NoCandidate");
  const { revision } = detail.candidate;
  const check = await cli.run("check", { host: hostId, revision });
  const receipt = check.outbound.last;
  assert.equal(
    receipt.reason,
    "ok",
    `Outbound check failed: ${receipt.reason}`,
  );
  const result = await cli.run("promote", {
    host: hostId,
    body: promoteBody({
      revision,
      receiptId: receipt.receiptId,
      idempotencyKey: uniqueKey("promote", hostId),
      modeDeclared,
    }),
  });
  assert.equal(
    result.changes.includes("mode"),
    modeDeclared,
    "The promotion's mode change does not match --mode-declared",
  );
  await waitForHealth(cli, hostId, "healthy");
  return {
    hostId,
    revision: result.revision,
    previousRevision: result.previousRevision,
    changes: result.changes,
    lifecycle: result.lifecycle,
    ...(modeDeclared ? { declaration: FIXTURE_DECLARATION } : {}),
  };
}

/** The non-secret facts of a drain run; `state=none` without one. */
export function drainSummary(result) {
  if (result.drain === null) return { state: "none" };
  const { hostId, id, state, version, counts } = result;
  const { finishing = 0, errors = [] } = result;
  return {
    hostId,
    id,
    state,
    version,
    items: ITEM_STATES.reduce((sum, name) => sum + counts[name], 0),
    ...counts,
    finishing,
    errors: errors.length,
    sourceReadable: result.gate?.sourceReadable ?? null,
  };
}

/** The non-secret facts of a `retirement-status` result. */
export function retirementSummary(report) {
  const { references, placements, operations, obligations, released } = report;
  const kept = released?.current ? "current" : released ? "stale" : "none";
  return {
    references,
    ...placements,
    ...operations,
    ...obligations,
    released: kept,
  };
}

/** Each `key=value` or `key>=n` expectation that does not hold. */
export function expectationFailures(summary, expectations) {
  return expectations.flatMap((expectation) => {
    const [, key, operator, wanted] =
      /^(\w+)(>=|=)(.+)$/.exec(expectation) ?? [];
    assert.ok(Object.hasOwn(summary, key), "InvalidExpectation");
    const holds =
      operator === "="
        ? String(summary[key]) === wanted
        : summary[key] >= Number(wanted);
    return holds
      ? []
      : [`${key}: expected ${operator}${wanted}, got ${summary[key]}`];
  });
}

function assertHolds(summary, expectations) {
  const failed = expectationFailures(summary, expectations);
  assert.equal(failed.length, 0, failed.join("; "));
  return summary;
}

/** A lifecycle command the product must refuse with `code`, leaving the host as it was. */
async function lifecycleRefused(cli, hostId, action, code) {
  const { host } = await cli.run("show", { host: hostId });
  const failure = await cli.runExpectingFailure("lifecycle", {
    host: hostId,
    body: lifecycleBody(host, action, uniqueKey(`${action}-refused`, hostId)),
  });
  assert.deepEqual(failure, { status: 409, code });
  const after = await cli.run("show", { host: hostId });
  assert.equal(after.host.lifecycle, host.lifecycle, `${action} changed host`);
  return { hostId, action, refused: code, lifecycle: after.host.lifecycle };
}

async function drainCommand(
  cli,
  [command, hostId, ...rest],
  { timeoutMs, pollMs },
) {
  const status = () => cli.run("drain-status", { host: hostId });
  const summary = async () => drainSummary(await status());
  const waitFor = async (wanted) => {
    const started = Date.now();
    for (;;) {
      const current = await summary();
      const failed = expectationFailures(current, wanted);
      if (failed.length === 0)
        return {
          ...current,
          waited: wanted.join(" "),
          waitedMs: Date.now() - started,
        };
      if (Date.now() - started > timeoutMs)
        throw new Error(
          `Timed out waiting for ${wanted.join(" ")}: ${failed.join("; ")}`,
        );
      await delay(pollMs);
    }
  };
  switch (command) {
    case "drain-start": {
      const { host } = await cli.run("show", { host: hostId });
      return drainSummary(
        await cli.run(command, {
          host: hostId,
          body: {
            revision: host.activeRevision,
            expectedLifecycleVersion: host.lifecycleVersion,
            targetHostId: rest[0],
            commandKey: uniqueKey("drain", hostId),
          },
        }),
      );
    }
    case "drain-status":
      return assertHolds(await summary(), rest);
    case "drain-cancel": {
      const run = await status();
      assert.equal(run.state, "active", "NoActiveDrain");
      const body = { drainId: run.id, expectedVersion: run.version };
      const result = drainSummary(
        await cli.run(command, { host: hostId, body }),
      );
      assert.ok(
        result.cancelled >= 1,
        "The drain finished before the cancel; the phase proved nothing",
      );
      return result;
    }
    case "wait-drain":
      return waitFor(
        rest.map((item) => (/^[a-z]+$/.test(item) ? `state=${item}` : item)),
      );
    case "drain-resumed": {
      // After a restart: the run begun before it, with items still open when
      // it began, ends complete with no command.
      const [runId, completeBefore] = rest;
      const run = await summary();
      assert.equal(
        run.id,
        runId,
        "Another run is the latest after the restart",
      );
      assert.ok(
        Number(completeBefore) < run.items,
        "The drain finished before the restart; the phase proved nothing",
      );
      return waitFor(["state=complete", `complete=${run.items}`]);
    }
    case "drain-quiet": {
      // The run must stay exactly as it is for the given seconds, sampled each poll.
      assert.match(rest[0], /^[1-9]\d{0,3}$/, "InvalidArguments");
      const first = await summary();
      assert.equal(first.state, "active", "NoActiveDrain");
      assert.equal(first.sourceReadable, false, "The source is readable");
      const end = Date.now() + Number(rest[0]) * 1000;
      let samples = 1;
      for (; Date.now() < end; samples++) {
        await delay(pollMs);
        const next = await summary();
        for (const key of HELD)
          assert.equal(
            next[key],
            first[key],
            `The run changed: ${key} ${first[key]} -> ${next[key]}`,
          );
      }
      return { ...first, heldSeconds: Number(rest[0]), samples };
    }
    default: {
      // measure-reads: wall time of one CLI call each, process start included.
      const time = async (read) => {
        const start = performance.now();
        return {
          value: await read(),
          ms: Math.round(performance.now() - start),
        };
      };
      const drain = await time(summary);
      const show = await time(() => cli.run("show", { host: hostId }));
      return {
        hostId,
        items: drain.value.items,
        drainStatusMs: drain.ms,
        showMs: show.ms,
      };
    }
  }
}

export async function execute(cli, [command, ...rest], waits = DRAIN_WAITS) {
  switch (command) {
    case "show": {
      const [hostId, ...expectations] = rest;
      const summary = summarize(await cli.run("show", { host: hostId }));
      assertSummary(summary, expectations);
      return summary;
    }
    case "wait-healthy":
    case "wait-unhealthy": {
      const wanted = command.slice("wait-".length);
      const detail = await waitForHealth(cli, rest[0], wanted);
      return {
        hostId: rest[0],
        health: detail.health.state,
        activeRevision: detail.host.activeRevision,
      };
    }
    case "lifecycle": {
      const [hostId, action] = rest;
      assert.ok(
        ["enable", "drain", "retire"].includes(action),
        "InvalidLifecycle",
      );
      const { host } = await cli.run("show", { host: hostId });
      const commandKey = uniqueKey(action, hostId);
      const result = await cli.run("lifecycle", {
        host: hostId,
        body: lifecycleBody(host, action, commandKey),
      });
      return {
        hostId,
        lifecycle: result.lifecycle,
        lifecycleVersion: result.lifecycleVersion,
        commandKey,
      };
    }
    case "stage": {
      const [hostId, kind, ...flags] = rest;
      if (kind === "mode") {
        const [mode, ...modeFlags] = flags;
        assert.ok(["stock", "staged"].includes(mode), "InvalidMode");
        return stage(cli, hostId, mode, modeFlags);
      }
      assert.ok(["outbound", "inbound"].includes(kind), "InvalidStageKind");
      assert.equal(flags.length, 0, "InvalidArguments");
      return stage(cli, hostId, kind, flags);
    }
    case "promote": {
      const [hostId, ...flags] = rest;
      assert.ok(
        flags.length === 0 ||
          (flags.length === 1 && flags[0] === "--mode-declared"),
        "InvalidArguments",
      );
      return promote(cli, hostId, flags.length === 1);
    }
    case "revoke-callback": {
      const [hostId, revision] = rest;
      assert.match(revision, /^[1-9]\d*$/, "InvalidRevision");
      const result = await cli.run("revoke-callback", {
        host: hostId,
        revision: Number(revision),
      });
      return { hostId, revision: Number(revision), revoked: result.revoked };
    }
    case "rewrap":
      return cli.run("rewrap", { args: ["--active-key-id", rest[0]] });
    case "drain-start":
    case "drain-status":
    case "drain-cancel":
    case "wait-drain":
    case "drain-resumed":
    case "drain-quiet":
    case "measure-reads":
      return drainCommand(cli, [command, ...rest], waits);
    case "retirement-status": {
      const [hostId, ...expectations] = rest;
      const report = await cli.run(command, { host: hostId });
      return assertHolds(retirementSummary(report), expectations);
    }
    case "retire-refused":
    case "enable-refused":
      return lifecycleRefused(cli, rest[0], command.split("-")[0], rest[1]);
    case "release-retention": {
      const [hostId] = rest;
      const { host } = await cli.run("show", { host: hostId });
      const { obligations } = await cli.run("retirement-status", {
        host: hostId,
      });
      const result = await cli.run(command, {
        host: hostId,
        body: {
          expectedLifecycleVersion: host.lifecycleVersion,
          expectedObligations: obligations,
          acknowledgements: {
            returnNoLongerPossible: true,
            operatorOwnsPdsDataAndBackups: true,
            spacesDataNotCarried: true,
          },
          commandKey: uniqueKey("release", hostId),
        },
      });
      return {
        hostId,
        releasedBy: result.releasedBy,
        obligations: result.obligations,
      };
    }
    case "status":
      return cli.run("status");
    default:
      throw new Error("InvalidArguments");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const config = await readSandboxConfig();
  const cli = await openRegistryCli({
    issuer: config.issuer,
    adminPassword: config.adminPassword,
  });
  try {
    console.log(JSON.stringify(await execute(cli, process.argv.slice(2))));
  } catch (error) {
    // Messages carry stable codes and counts only, never request bodies.
    console.error(`registry-admin failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await cli.close();
  }
}
