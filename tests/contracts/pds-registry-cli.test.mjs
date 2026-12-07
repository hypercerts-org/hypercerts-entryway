import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The throwaway certificate comes from the openssl command line tool.
const skipWithoutOpenssl = spawnSync("openssl", ["version"]).error
  ? "openssl is not on PATH; the CLI fixture needs it for a loopback certificate"
  : false;

/** Runs the operator CLI against a loopback HTTPS server with a throwaway
 * certificate: no external network and no real registry. */
async function cliFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
      ...["-keyout", key, "-out", cert, "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1"],
    ],
    { stdio: "ignore" },
  );
  const requests = [];
  let reply = { status: 200, body: {} };
  const server = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        requests.push({
          method: req.method,
          path: req.url,
          body: text ? JSON.parse(text) : undefined,
        });
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    },
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const authFile = join(directory, "auth");
  writeFileSync(authFile, "operator-secret\n", { mode: 0o600 });
  const requestFile = join(directory, "request.json");
  const url = `https://127.0.0.1:${server.address().port}`;
  return {
    requests,
    respond: (status, body) => (reply = { status, body }),
    run(args, request) {
      if (request)
        writeFileSync(requestFile, JSON.stringify(request), { mode: 0o600 });
      return new Promise((resolve) =>
        execFile(
          process.execPath,
          [
            "scripts/pds-registry.mjs",
            ...args,
            ...["--url", url, "--auth-file", authFile],
          ],
          { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert } },
          (error, stdout, stderr) =>
            resolve({ code: error?.code ?? 0, stdout, stderr }),
        ),
      );
    },
    requestOption: ["--request-file", requestFile],
  };
}

const generic =
  "Registry command failed; check protected inputs and connection";

test(
  "promote and withdraw post their request file to the host route",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const promotion = {
      revision: 2,
      receiptId: "e90eb775-2c4e-4e87-b954-e7bafbe48a61",
      idempotencyKey: "one",
      configurationApplied: true,
      restartedBeforeCheck: true,
    };
    cli.respond(200, {
      hostId: "host",
      revision: 2,
      previousRevision: 1,
      changes: ["outbound"],
      lifecycle: "enabled",
      secret: "must-not-print",
    });
    const promoted = await cli.run(
      ["promote", "--host", "host", ...cli.requestOption],
      promotion,
    );
    assert.equal(promoted.code, 0);
    assert.deepEqual(JSON.parse(promoted.stdout), {
      hostId: "host",
      revision: 2,
      previousRevision: 1,
      changes: ["outbound"],
      lifecycle: "enabled",
    });
    assert.deepEqual(cli.requests.at(-1), {
      method: "POST",
      path: "/admin/pds-registry/hosts/host/promote",
      body: promotion,
    });
    cli.respond(200, {
      hostId: "host",
      revision: 3,
      activeRevision: 2,
      stagedRevision: 2,
      lifecycle: "enabled",
    });
    const withdrawn = await cli.run(
      ["withdraw", "--host", "host", ...cli.requestOption],
      { revision: 3, commandKey: "w" },
    );
    assert.equal(withdrawn.code, 0);
    assert.deepEqual(JSON.parse(withdrawn.stdout), {
      hostId: "host",
      revision: 3,
      activeRevision: 2,
      stagedRevision: 2,
    });
    assert.equal(
      cli.requests.at(-1).path,
      "/admin/pds-registry/hosts/host/withdraw",
    );
  },
);

test(
  "stage-successor posts to the staging route",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const request = {
      host: { hostId: "host" },
      credentials: {},
      expectedRevision: 1,
      idempotencyKey: "k",
    };
    cli.respond(200, { staged: { hostId: "host", revision: 2, secret: "x" } });
    const staged = await cli.run(
      ["stage-successor", ...cli.requestOption],
      request,
    );
    assert.equal(staged.code, 0);
    assert.equal(JSON.parse(staged.stdout).staged.revision, 2);
    assert.equal(staged.stdout.includes('"secret"'), false);
    assert.deepEqual(cli.requests.at(-1), {
      method: "POST",
      path: "/admin/pds-registry/hosts",
      body: request,
    });
  },
);

test(
  "a failed request prints the status and the stable error code only",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const args = ["promote", "--host", "host", ...cli.requestOption];
    const body = { revision: 2 };
    cli.respond(409, {
      error: "PdsModeChangeBlocked",
      message: "operator-secret leaked here",
    });
    const blocked = await cli.run(args, body);
    assert.equal(blocked.code, 1);
    assert.equal(
      blocked.stderr.trim(),
      "Registry request failed (409 PdsModeChangeBlocked)",
    );
    cli.respond(400, { error: "not a code; free text" });
    const free = await cli.run(args, body);
    assert.equal(free.stderr.trim(), "Registry request failed (400)");
    cli.respond(500, {});
    assert.equal(
      (await cli.run(args, body)).stderr.trim(),
      "Registry request failed (500)",
    );
  },
);

test(
  "list reads the host collection route without a host",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    cli.respond(200, { hosts: [] });
    const listed = await cli.run(["list"]);
    assert.equal(listed.code, 0);
    assert.deepEqual(JSON.parse(listed.stdout), { hosts: [] });
    assert.deepEqual(cli.requests.at(-1), {
      method: "GET",
      path: "/admin/pds-registry/hosts",
      body: undefined,
    });
  },
);

test(
  "control characters in a response cannot forge an extra log line",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const forged = "ok\r\nForged: line\u0085next\u2028last\u0007bell";
    cli.respond(200, { hostId: "host", note: forged });
    const shown = await cli.run(["show", "--host", "host"]);
    assert.equal(shown.code, 0);
    assert.equal(shown.stdout.split("\n").length, 2);
    assert.doesNotMatch(shown.stdout.slice(0, -1), /[\p{Cc}\p{Zl}\p{Zp}]/u);
    assert.equal(JSON.parse(shown.stdout).note, forged);
    for (const error of [
      "Code\nForged: line",
      "Code\u0085Forged",
      "Code\u2028",
    ]) {
      cli.respond(400, { error, message: "Forged: line" });
      const failed = await cli.run(["show", "--host", "host"]);
      assert.equal(failed.stderr, "Registry request failed (400)\n");
      assert.equal(failed.stdout, "");
    }
  },
);

test(
  "argument rules for the successor commands",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const file = cli.requestOption;
    for (const args of [
      ["promote", ...file],
      ["promote", "--host", "host"],
      ["promote", "--host", "host", "--revision", "2", ...file],
      ["withdraw", "--host", "bad host", ...file],
      ["withdraw", "--host", "host", ...file, "--host", "again"],
      ["stage-successor", "--host", "host", ...file],
      ["stage-successor"],
    ]) {
      const result = await cli.run(args, {});
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(result.stderr.trim(), generic);
    }
    assert.equal(cli.requests.length, 0);
  },
);

const drainRun = {
  hostId: "host",
  id: "5ac3a7a2-90d1-4a2a-9c8f-6cf0a5a3f3c1",
  targetHostId: "other",
  state: "active",
  version: 1,
  finishing: 0,
  counts: {
    pending: 2,
    admitted: 1,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  },
};
const drainRequest = {
  revision: 1,
  expectedLifecycleVersion: 1,
  targetHostId: "other",
  commandKey: "one",
};
const drainStart = ["drain-start", "--host", "host"];
const drainStatus = ["drain-status", "--host", "host"];
const listed = { did: "did:plc:alice", errorCode: "DrainAccountIneligible" };

test(
  "argument rules for the drain commands",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const file = cli.requestOption;
    for (const args of [
      ["drain-start", "--host", "host"],
      ["drain-start", ...file],
      ["drain-start", "--host", "bad host", ...file],
      ["drain-status", "--host", "host", ...file],
      ["drain-status", ...file],
      ["drain-status", "--host", "host", "--revision", "1"],
    ]) {
      const result = await cli.run(args, {});
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(result.stderr.trim(), generic);
    }
    assert.equal(cli.requests.length, 0);
  },
);

test(
  "drain-start posts its request file and both drain commands print the selected fields only",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    // A field the server adds is not printed, at the top or inside a field.
    cli.respond(200, {
      ...drainRun,
      counts: { ...drainRun.counts, extra: 9 },
      createdAt: 1,
      secret: "must-not-print",
    });
    const started = await cli.run(
      [...drainStart, ...cli.requestOption],
      drainRequest,
    );
    assert.equal(started.code, 0);
    assert.deepEqual(JSON.parse(started.stdout), drainRun);
    assert.deepEqual(cli.requests.at(-1), {
      method: "POST",
      path: "/admin/pds-registry/hosts/host/drain",
      body: drainRequest,
    });
    cli.respond(200, {
      drain: {
        ...drainRun,
        errors: [{ ...listed, attempt: 1 }],
        finishing: 0,
      },
      gate: {
        sourceReadable: true,
        destinationEligible: false,
        note: "must-not-print",
      },
      note: "must-not-print",
    });
    const status = await cli.run(drainStatus);
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      ...drainRun,
      finishing: 0,
      errors: [listed],
      gate: { sourceReadable: true, destinationEligible: false },
    });
    assert.equal(status.stdout.includes("must-not-print"), false);
    assert.deepEqual(cli.requests.at(-1), {
      method: "GET",
      path: "/admin/pds-registry/hosts/host/drain",
      body: undefined,
    });
    // A run that is over has no gate. A host with no run has neither.
    cli.respond(200, {
      drain: { ...drainRun, state: "cancelled", errors: [], finishing: 1 },
      gate: null,
    });
    assert.deepEqual(JSON.parse((await cli.run(drainStatus)).stdout), {
      ...drainRun,
      state: "cancelled",
      finishing: 1,
      errors: [],
      gate: null,
    });
    cli.respond(200, { drain: null, gate: null });
    const none = await cli.run(drainStatus);
    assert.equal(none.code, 0);
    assert.equal(none.stdout, '{"drain":null}\n');
  },
);

test(
  "a control character in a drain error code cannot forge an extra log line",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const forged = "Code\r\nForged: line\u0085next\u2028last\u0007bell";
    cli.respond(200, {
      drain: {
        ...drainRun,
        errors: [{ did: listed.did, errorCode: forged }],
        finishing: 0,
      },
      gate: { sourceReadable: true, destinationEligible: true },
    });
    const shown = await cli.run(drainStatus);
    assert.equal(shown.code, 0);
    assert.equal(shown.stdout.split("\n").length, 2);
    assert.doesNotMatch(shown.stdout.slice(0, -1), /[\p{Cc}\p{Zl}\p{Zp}]/u);
    assert.equal(JSON.parse(shown.stdout).errors[0].errorCode, forged);
  },
);

test(
  "a drain answer of the wrong shape prints the fixed error and nothing from it",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const refused = async (args, body) => {
      cli.respond(
        200,
        body && typeof body === "object"
          ? { ...body, note: "must-not-print" }
          : body,
      );
      const result = await cli.run(args, drainRequest);
      assert.equal(result.code, 1, JSON.stringify(body));
      assert.equal(result.stderr, `${generic}\n`);
      assert.equal(result.stdout, "");
    };
    for (const body of [
      null,
      "run",
      { id: "run" },
      { ...drainRun, hostId: "another" },
      { ...drainRun, state: "paused" },
      { ...drainRun, targetHostId: 7 },
      { ...drainRun, version: "1" },
      { ...drainRun, finishing: undefined },
      { ...drainRun, finishing: "0" },
      { ...drainRun, counts: { pending: 1 } },
      { ...drainRun, counts: "2" },
    ])
      await refused([...drainStart, ...cli.requestOption], body);
    for (const body of [
      null,
      {},
      { gate: null },
      { drain: "none", gate: null },
      { drain: { ...drainRun }, gate: null },
      { drain: { ...drainRun, errors: "none" }, gate: null },
      { drain: { ...drainRun, errors: [{ did: listed.did }] }, gate: null },
      {
        drain: { ...drainRun, errors: [listed], hostId: "another" },
        gate: null,
      },
      { drain: { ...drainRun, errors: [listed] } },
      { drain: { ...drainRun, errors: [listed] }, gate: {} },
      {
        drain: { ...drainRun, errors: [listed] },
        gate: { sourceReadable: "true", destinationEligible: false },
      },
    ])
      await refused(drainStatus, body);
  },
);

const drainCancel = ["drain-cancel", "--host", "host"];
const cancelledRun = { ...drainRun, state: "cancelled", version: 2 };
// A cancel's request file names the run and its version.
const cancelRequest = { drainId: drainRun.id, expectedVersion: 1 };

test(
  "drain-cancel needs its request file, posts it to the cancel route and prints the selected fields only",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const file = cli.requestOption;
    for (const args of [
      ["drain-cancel", "--host", "host"],
      ["drain-cancel", ...file],
      ["drain-cancel", "--host", "bad host", ...file],
      ["drain-cancel", "--host", "host", ...file, "--revision", "1"],
    ]) {
      const result = await cli.run(args, {});
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(result.stderr.trim(), generic);
    }
    assert.equal(cli.requests.length, 0);
    // A field the server adds is not printed, at the top or inside a field.
    cli.respond(200, {
      ...cancelledRun,
      counts: { ...drainRun.counts, extra: 9 },
      finishing: 1,
      createdAt: 1,
      secret: "must-not-print",
    });
    const cancelled = await cli.run([...drainCancel, ...file], cancelRequest);
    assert.equal(cancelled.code, 0);
    assert.deepEqual(JSON.parse(cancelled.stdout), {
      ...cancelledRun,
      finishing: 1,
      counts: drainRun.counts,
    });
    assert.equal(cancelled.stdout.includes("must-not-print"), false);
    assert.deepEqual(cli.requests.at(-1), {
      method: "POST",
      path: "/admin/pds-registry/hosts/host/drain/cancel",
      body: cancelRequest,
    });
    // A cancel the server refuses prints the status and the stable code only.
    cli.respond(409, {
      error: "PdsDrainConflict",
      message: "operator-secret leaked here",
    });
    const stale = await cli.run([...drainCancel, ...file], {
      ...cancelRequest,
      expectedVersion: 2,
    });
    assert.equal(stale.code, 1);
    assert.equal(
      stale.stderr.trim(),
      "Registry request failed (409 PdsDrainConflict)",
    );
    // An answer of the wrong shape prints the fixed error and nothing from it.
    for (const body of [
      null,
      "run",
      { id: "run" },
      { ...cancelledRun, hostId: "another" },
      { ...cancelledRun, state: "paused" },
      { ...cancelledRun, version: "2" },
    ]) {
      cli.respond(
        200,
        body && typeof body === "object"
          ? { ...body, note: "must-not-print" }
          : body,
      );
      const wrong = await cli.run([...drainCancel, ...file], cancelRequest);
      assert.equal(wrong.code, 1, JSON.stringify(body));
      assert.equal(wrong.stderr, `${generic}\n`);
      assert.equal(wrong.stdout, "");
    }
  },
);

test(
  "a drain status answer without a safe-integer finishing prints the fixed error and nothing from it",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const gate = { sourceReadable: true, destinationEligible: true };
    for (const drain of [
      { ...drainRun, errors: [], finishing: undefined },
      { ...drainRun, errors: [], finishing: "0" },
      { ...drainRun, errors: [], finishing: null },
      { ...drainRun, errors: [], finishing: 1.5 },
    ]) {
      cli.respond(200, { drain, gate, note: "must-not-print" });
      const result = await cli.run(drainStatus);
      assert.equal(result.code, 1, JSON.stringify(drain));
      assert.equal(result.stderr, `${generic}\n`);
      assert.equal(result.stdout, "");
    }
  },
);

test(
  "a drain-cancel answer without a safe-integer finishing prints the fixed error and nothing from it",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const { finishing: _, ...unfinishing } = cancelledRun;
    for (const run of [
      unfinishing,
      { ...cancelledRun, finishing: "1" },
      { ...cancelledRun, finishing: null },
      { ...cancelledRun, finishing: 1.5 },
    ]) {
      cli.respond(200, { ...run, note: "must-not-print" });
      const result = await cli.run(
        [...drainCancel, ...cli.requestOption],
        cancelRequest,
      );
      assert.equal(result.code, 1, JSON.stringify(run));
      assert.equal(result.stderr, `${generic}\n`);
      assert.equal(result.stdout, "");
    }
  },
);

const obligations = { retainedSources: 2, reservedKeys: 1, deletedAccounts: 3 };
const releaseRequest = {
  expectedLifecycleVersion: 2,
  expectedObligations: obligations,
  acknowledgements: {
    returnNoLongerPossible: true,
    operatorOwnsPdsDataAndBackups: true,
    spacesDataNotCarried: true,
  },
  commandKey: "release-one",
};
const releaseRecord = {
  hostId: "host",
  releasedBy: "operator",
  releasedAt: 1_700_000_000_000,
  obligations,
};
const releaseRetention = ["release-retention", "--host", "host"];
const retirementStatus = ["retirement-status", "--host", "host"];
const statusReport = {
  placements: { active: 0, deactivated: 0, provisioning: 0 },
  deletedAccounts: 3,
  operations: {
    claimedArrivals: 0,
    reservations: {},
    outboundMoves: 0,
    uncertainAttempts: 0,
    drain: "none",
  },
  retention: {
    retainedSources: 2,
    reservedKeys: 1,
    released: {
      releasedBy: "operator",
      releasedAt: releaseRecord.releasedAt,
      obligations,
      current: true,
    },
  },
  samples: {
    placements: [],
    outboundMoves: [],
    retainedSources: ["did:plc:x"],
  },
};

test(
  "release-retention needs a host and a request file, and retirement-status takes a host and no file",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    const file = cli.requestOption;
    // With both, the command is sent.
    cli.respond(200, releaseRecord);
    assert.equal(
      (await cli.run([...releaseRetention, ...file], releaseRequest)).code,
      0,
    );
    for (const args of [
      ["release-retention", "--host", "host"],
      ["release-retention", ...file],
      ["release-retention", "--host", "bad host", ...file],
      ["retirement-status", "--host", "host", ...file],
      ["retirement-status"],
    ]) {
      const result = await cli.run(args, {});
      assert.equal(result.code, 1, args.join(" "));
      assert.equal(result.stderr.trim(), generic);
    }
    assert.equal(cli.requests.length, 1);
  },
);

test(
  "release-retention posts its request file, and both commands print the selected fields and say the operator released and nothing was removed",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    cli.respond(200, {
      ...releaseRecord,
      obligations: { ...obligations, extra: 9 },
      note: "must-not-print",
      secret: "must-not-print",
    });
    const released = await cli.run(
      [...releaseRetention, ...cli.requestOption],
      releaseRequest,
    );
    assert.equal(released.code, 0);
    assert.deepEqual(cli.requests.at(-1), {
      method: "POST",
      path: "/admin/pds-registry/hosts/host/retention/release",
      body: releaseRequest,
    });
    const record = JSON.parse(released.stdout);
    assert.deepEqual(record, { ...releaseRecord, note: record.note });
    assert.match(record.note, /released by the operator/i);
    assert.match(record.note, /nothing was removed/i);
    assert.equal(released.stdout.includes("must-not-print"), false);

    cli.respond(200, {
      report: { ...statusReport, secret: "must-not-print" },
      references: "mapped",
      note: "must-not-print",
    });
    const status = await cli.run(retirementStatus);
    assert.equal(status.code, 0);
    assert.deepEqual(cli.requests.at(-1), {
      method: "GET",
      path: "/admin/pds-registry/hosts/host/retirement",
      body: undefined,
    });
    const shown = JSON.parse(status.stdout);
    assert.deepEqual(shown, {
      references: "mapped",
      placements: statusReport.placements,
      operations: {
        claimedArrivals: 0,
        outboundMoves: 0,
        uncertainAttempts: 0,
        drain: "none",
      },
      obligations,
      released: {
        releasedBy: "operator",
        releasedAt: releaseRecord.releasedAt,
        obligations,
        current: true,
        note: shown.released.note,
      },
    });
    assert.match(shown.released.note, /released by the operator/i);
    assert.equal(status.stdout.includes("must-not-print"), false);
    for (const text of [released.stdout, status.stdout])
      assert.doesNotMatch(
        text.replace(/"deletedAccounts"/g, ""),
        /deleted|erased|purged/i,
      );

    // Before any release there is none.
    cli.respond(200, {
      report: {
        ...statusReport,
        retention: { ...statusReport.retention, released: null },
      },
      references: "blocked",
    });
    assert.equal(
      JSON.parse((await cli.run(retirementStatus)).stdout).released,
      null,
    );
  },
);

test(
  "a release or status answer that is not the expected shape prints the fixed error and nothing from it",
  { skip: skipWithoutOpenssl },
  async (t) => {
    const cli = await cliFixture(t);
    // The same commands with a well-formed answer succeed.
    cli.respond(200, releaseRecord);
    const control = await cli.run(
      [...releaseRetention, ...cli.requestOption],
      releaseRequest,
    );
    assert.equal(control.code, 0);
    cli.respond(200, { report: statusReport, references: "mapped" });
    assert.equal((await cli.run(retirementStatus)).code, 0);
    for (const [args, body] of [
      [releaseRetention, { ...releaseRecord, hostId: "other" }],
      [releaseRetention, { ...releaseRecord, releasedBy: "someone" }],
      [
        releaseRetention,
        { ...releaseRecord, obligations: { reservedKeys: 1 } },
      ],
      [retirementStatus, { report: statusReport, references: "fine" }],
      [retirementStatus, { references: "mapped" }],
    ]) {
      cli.respond(200, { ...body, note: "must-not-print" });
      const result = await cli.run(
        args === releaseRetention ? [...args, ...cli.requestOption] : args,
        releaseRequest,
      );
      assert.equal(result.code, 1, JSON.stringify(body));
      assert.equal(result.stderr, `${generic}\n`);
      assert.equal(result.stdout, "");
    }
  },
);
