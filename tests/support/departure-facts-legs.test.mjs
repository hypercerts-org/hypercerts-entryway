import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_STAGES,
  AROUND_PROBE_READS,
  GROUP_ACCOUNTS,
  NOT_PROBED,
  PROBE_MATRIX,
  cellKey,
  groupCells,
  isAfterExpiry,
  renderReceipt,
  validateGroupReceipt,
} from "./helpers/departure-facts.mjs";
import { createTransport } from "./departure-facts-transport.mjs";
import { runLeg } from "./departure-facts-legs.mjs";
import {
  ACCESS,
  ORIGINS,
  PASSWORDS,
  PLC_TOKEN,
  claimsOf,
  createFakeClock,
  createRestoredSandbox,
  makeBundle,
  readPlcTokenFake,
} from "./departure-facts-fakes.mjs";

const MINUTE = 60 * 1000;

async function legWorld(
  group,
  { options = {}, summary, bundleChanges, wrapFetch = (fetch) => fetch } = {},
) {
  const clock = createFakeClock();
  const sandbox = createRestoredSandbox({ clock, options });
  const transport = createTransport({
    fetchImpl: wrapFetch(sandbox.fetch, clock),
    access: ACCESS,
    clock,
    phase: "restored",
  });
  const bundle = makeBundle(sandbox, { summary });
  bundleChanges?.(bundle);
  const lines = [];
  const result = await runLeg({
    group,
    bundle,
    transport,
    clock,
    readPlcToken: readPlcTokenFake,
    log: (line) => lines.push(line),
  });
  return { clock, sandbox, transport, bundle, result, lines };
}

const nsidOf = (url) => new URL(url).pathname.replace("/xrpc/", "");
const requestsFor = (sandbox, nsid) =>
  sandbox.requests.filter((request) => nsidOf(request.url) === nsid);
const indexOfRequest = (sandbox, nsid, from = 0) =>
  sandbox.requests.findIndex(
    (request, index) => index >= from && nsidOf(request.url) === nsid,
  );
const rowFor = (rows, fact, probe, credential, timePoint, origin) =>
  rows.find(
    (row) =>
      row.fact === fact &&
      row.probe.endsWith(probe) &&
      row.credential === credential &&
      row.timePoint === timePoint &&
      (origin === undefined || row.origin === origin),
  );

for (const group of ["A", "B", "X"]) {
  test(`leg ${group} writes one valid row per cell and every outcome is what the sources predicted`, async () => {
    const { result } = await legWorld(group, { options: { dpopNonce: true } });
    validateGroupReceipt(group, result.rows);
    assert.equal(result.rows.length, groupCells(group).length);
    assert.equal(result.failed, false);
    const expected = new Map(
      PROBE_MATRIX.map((cell) => [cellKey(cell), cell.expected]),
    );
    const differing = result.rows.filter(
      (row) => row.outcome !== expected.get(cellKey(row)),
    );
    assert.deepEqual(
      differing.map((row) => `${cellKey(row)} -> ${row.outcome}`),
      [],
    );
    // The text a receipt would carry holds no credential, password or token.
    const text = JSON.stringify(result) + renderReceipt(result.rows);
    for (const secret of [
      "pw-A-secret",
      "app-A-secret",
      "dest-A-secret",
      "rt:",
      "sig_9f8e7d",
      PLC_TOKEN,
    ])
      assert.equal(text.includes(secret), false, secret);
  });
}

test("leg A issues every old credential immediately before F4 (iv) and never waits in between", async () => {
  const { sandbox, clock } = await legWorld("A");
  const transition = indexOfRequest(
    sandbox,
    "com.atproto.server.deactivateAccount",
  );
  assert.ok(transition > 0);
  const before = sandbox.requests
    .slice(0, transition)
    .map((request) => new URL(request.url).pathname);
  // L-old and R-old, the app-password session, the O and O+ grants, then the
  // transition's own fresh credential: only issuance, nothing probed.
  assert.deepEqual(
    before.filter((path) => path.endsWith("createSession")).length,
    3,
  );
  assert.equal(before.filter((path) => path === "/oauth/token").length, 2);
  assert.ok(
    before.every((path) =>
      /createSession$|^\/oauth\/token$|well-known/.test(path),
    ),
    before.join(","),
  );
  const span = sandbox.requests[transition].atMs - sandbox.requests[0].atMs;
  assert.ok(span < 5_000, `issuance spanned ${span}ms`);
  const deactivatedAt = sandbox.events.find(
    (e) => e.type === "deactivated",
  ).atMs;
  assert.ok(clock.sleeps.every((until) => until > deactivatedAt));
  // The transition goes to the entryway, with a legacy credential.
  assert.equal(
    new URL(sandbox.requests[transition].url).origin,
    ORIGINS.entryway,
  );
  assert.match(sandbox.requests[transition].headers.authorization, /^Bearer /);
});

test("time points are kept relative to the transition: waits to t+2m and t+6m, and expiry is observed", async () => {
  const { sandbox, clock, result } = await legWorld("A");
  const t0 = sandbox.events.find((e) => e.type === "deactivated").atMs;
  assert.deepEqual(
    clock.sleeps.map((until) => until - t0),
    [2 * MINUTE, 6 * MINUTE],
  );
  const late = rowFor(result.rows, "F1", "createRecord", "L-old", "t+6m");
  assert.equal(late.lifetime, "expired");
  assert.equal(late.outcome, "stale-token");
  const early = rowFor(result.rows, "F1", "createRecord", "L-old", "t0");
  assert.equal(early.outcome, "refused-auth");
  assert.equal(early.code, "AccountDeactivated");
  assert.ok(["over-2m", "within-2m"].includes(early.lifetime));
  assert.equal(isAfterExpiry("t+6m"), true);
});

test("one request per cell: the probe log has one first attempt per cell and a second only for a nonce challenge", async () => {
  const { transport, result } = await legWorld("A", {
    options: { dpopNonce: true },
  });
  const probes = transport.log.filter((entry) => entry.purpose === "probe");
  const perCell = new Map();
  for (const entry of probes) {
    const attempts = perCell.get(entry.cell) ?? [];
    attempts.push(entry.attempt);
    perCell.set(entry.cell, attempts);
  }
  const probed = result.rows.filter((row) => row.outcome !== NOT_PROBED);
  assert.equal(perCell.size, probed.length);
  for (const attempts of perCell.values()) {
    assert.ok(attempts[0] === 1 && attempts.length <= 2);
    if (attempts.length === 2) assert.equal(attempts[1], 2);
  }
  for (const row of result.rows) {
    const attempts = perCell.get(cellKey(row)) ?? [];
    if (row.nonceChallenge === "yes") assert.equal(attempts.length, 2);
    else assert.equal(attempts.length, 1);
  }
  const oPlus = rowFor(result.rows, "F1", "createRecord", "O+", "t0");
  assert.ok(["yes", "no"].includes(oPlus.nonceChallenge));
  const bearer = rowFor(result.rows, "F1", "createRecord", "L-old", "t0");
  assert.equal(bearer.nonceChallenge, "not-applicable");
});

test("rows record each credential's lifetime class, with 'no-expiry' for a password", async () => {
  const { result } = await legWorld("A");
  const login = rowFor(
    result.rows,
    "F5",
    "createSession",
    "P",
    "t0",
    "retained-pds",
  );
  assert.equal(login.lifetime, "no-expiry");
  for (const row of result.rows.filter((r) => r.outcome !== NOT_PROBED))
    assert.ok(
      ["over-2m", "within-2m", "expired", "no-expiry", "unknown"].includes(
        row.lifetime,
      ),
    );
});

test("F8 and F9 (a) record comparison tokens, never key values", async () => {
  const same = await legWorld("A");
  const f8 = rowFor(
    same.result.rows,
    "F8",
    "getRecommendedDidCredentials",
    "L-fresh",
    "t0",
  );
  assert.deepEqual(f8.comparison, {
    "signing-key-equals-pre-departure": "yes",
    "kem-key-equals-pre-departure-or-absent-in-both": "yes",
    "endpoint-is-retained-host": "yes",
  });
  const f9 = rowFor(
    same.result.rows,
    "F9",
    "getRecommendedDidCredentials",
    "L-fresh",
    "t0",
  );
  assert.deepEqual(f9.comparison, {
    "canonical-kem-equals-destination-recommendation": "yes",
    "canonical-kem-differs-from-retained": "yes",
  });
  assert.equal(JSON.stringify(same.result).includes("did:key:"), false);
  const changed = await legWorld("A", {
    options: { retainedKeyChanged: ["A"] },
  });
  const drift = rowFor(
    changed.result.rows,
    "F8",
    "getRecommendedDidCredentials",
    "L-fresh",
    "t0",
  );
  assert.equal(drift.comparison["signing-key-equals-pre-departure"], "no");
  assert.equal(drift.comparison["endpoint-is-retained-host"], "yes");
});

test("F9 (a) is read at pds3 with the pds3 session, not with an entryway token", async () => {
  const { sandbox } = await legWorld("A");
  const reads = requestsFor(
    sandbox,
    "com.atproto.identity.getRecommendedDidCredentials",
  );
  const origins = reads.map((request) => new URL(request.url).origin);
  assert.deepEqual(origins.sort(), [ORIGINS.pds1, ORIGINS.pds3].sort());
  const atPds3 = reads.find(
    (request) => new URL(request.url).origin === ORIGINS.pds3,
  );
  assert.equal(
    claimsOf(atPds3.headers.authorization.split(" ")[1]).lbl,
    "pds3",
  );
});

test("leg A sends nothing to the retained source that could reactivate it", async () => {
  const { sandbox } = await legWorld("A");
  assert.deepEqual(
    requestsFor(sandbox, "com.atproto.server.activateAccount"),
    [],
  );
  assert.equal(
    sandbox.requests.some((request) =>
      /space\.(?!listSpaces)/.test(request.url),
    ),
    false,
  );
});

test("a credential that cannot be issued leaves its cells recorded as not probed, with a reason", async () => {
  const down = await legWorld("A", {
    options: { networkDown: [ORIGINS.entryway] },
  });
  validateGroupReceipt("A", down.result.rows);
  const notProbed = down.result.rows.filter(
    (row) => row.outcome === NOT_PROBED,
  );
  assert.ok(notProbed.length > 0);
  for (const row of notProbed) assert.equal(row.code, null);
  assert.ok(notProbed.every((row) => row.reason !== null));
  assert.equal(down.result.failed, true);
  assert.ok(notProbed.some((row) => row.reason === "credential-not-issued"));
});

test("CR-8: a transition the entryway answers with 500 is a row, and nothing that depends on it is sent (leg A)", async () => {
  const { result, sandbox } = await legWorld("A", {
    options: { deactivateRefused: ["A"] },
  });
  validateGroupReceipt("A", result.rows);
  const transition = rowFor(
    result.rows,
    "F4-iv",
    "deactivateAccount",
    "L-fresh",
    "t0",
  );
  assert.equal(transition.outcome, "unavailable");
  assert.equal(transition.status, 500);
  const others = result.rows.filter((row) => row !== transition);
  assert.ok(
    others.every(
      (row) =>
        row.outcome === NOT_PROBED && row.reason === "precondition-unmet",
    ),
  );
  // The source is still active: no record write may reach it.
  for (const nsid of [
    "com.atproto.repo.createRecord",
    "com.atproto.repo.putRecord",
    "com.atproto.repo.uploadBlob",
    "com.atproto.repo.importRepo",
  ])
    assert.equal(requestsFor(sandbox, nsid).length, 0, nsid);
  assert.equal(result.failed, true);
});

test("CR-8: the same holds for leg B: a 500 on its transition sends no store write to the still-active retained store", async () => {
  const { result, sandbox } = await legWorld("B", {
    options: { deactivateRefused: ["B"] },
  });
  validateGroupReceipt("B", result.rows);
  const transition = rowFor(
    result.rows,
    "F4-iv",
    "deactivateAccount",
    "L-fresh",
    "t0",
  );
  assert.equal(transition.outcome, "unavailable");
  const others = result.rows.filter((row) => row !== transition);
  assert.ok(
    others.every(
      (row) =>
        row.outcome === NOT_PROBED && row.reason === "precondition-unmet",
    ),
  );
  for (const nsid of [
    "com.atproto.repo.createRecord",
    "com.atproto.repo.putRecord",
    "com.atproto.repo.uploadBlob",
    "com.atproto.repo.importRepo",
  ])
    assert.equal(requestsFor(sandbox, nsid).length, 0, nsid);
  assert.equal(sandbox.accounts.B.sourceActive, true);
});

test("a departure that failed in the build leaves every cell of its leg not probed and sends nothing", async () => {
  const failed = await legWorld("A", { summary: { departure: "failed" } });
  validateGroupReceipt("A", failed.result.rows);
  assert.ok(
    failed.result.rows.every(
      (row) => row.outcome === NOT_PROBED && row.reason === "stage-failed",
    ),
  );
  assert.equal(failed.sandbox.requests.length, 0);
  // The control leg is unaffected.
  const control = await legWorld("X", { summary: { departure: "failed" } });
  assert.ok(control.result.rows.some((row) => row.outcome !== NOT_PROBED));
});

test("lines the leg logs are fixed tokens", async () => {
  const { lines } = await legWorld("A");
  assert.ok(lines.length > 5);
  for (const line of lines)
    assert.match(
      line,
      /^departure-facts (stage|leg)=[a-z0-9-]+ [a-z0-9=. -]+$/,
    );
});

// --- leg B ------------------------------------------------------------------

test("leg B exports its own CAR before the transition and imports exactly those bytes", async () => {
  const { sandbox } = await legWorld("B");
  const exported = indexOfRequest(sandbox, "com.atproto.sync.getRepo");
  const transition = indexOfRequest(
    sandbox,
    "com.atproto.server.deactivateAccount",
  );
  assert.ok(exported >= 0 && exported < transition);
  const imports = requestsFor(sandbox, "com.atproto.repo.importRepo");
  assert.ok(imports.length >= 13);
  for (const request of imports)
    assert.deepEqual(request.body, Buffer.from("fake-car-bytes"));
});

test("CR-9: when B's own CAR cannot be exported, the own-CAR imports are not probed and no import is sent", async () => {
  const { result, sandbox } = await legWorld("B", {
    wrapFetch: (inner) => async (input, init) =>
      nsidOf(String(input)) === "com.atproto.sync.getRepo"
        ? new Response(JSON.stringify({ error: "InternalServerError" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        : inner(input, init),
  });
  validateGroupReceipt("B", result.rows);
  assert.equal(requestsFor(sandbox, "com.atproto.repo.importRepo").length, 0);
  const imports = result.rows.filter((row) =>
    row.probe.endsWith("repo.importRepo"),
  );
  assert.ok(imports.length >= 13);
  assert.ok(
    imports.every(
      (row) => row.outcome === NOT_PROBED && row.reason === "stage-failed",
    ),
  );
  // The other probes of B still run.
  assert.ok(requestsFor(sandbox, "com.atproto.repo.uploadBlob").length > 0);
  const probedOthers = (rows) =>
    rows.filter(
      (row) =>
        row.outcome !== NOT_PROBED && !row.probe.endsWith("repo.importRepo"),
    ).length;
  const baseline = await legWorld("B");
  assert.ok(probedOthers(baseline.result.rows) > 10);
  assert.equal(probedOthers(result.rows), probedOthers(baseline.result.rows));
  assert.equal(result.failed, true);
});

test("leg B reads B's commit, missing blobs and account status around every probe, with B's own credential", async () => {
  const { sandbox, result } = await legWorld("B");
  const reads = AROUND_PROBE_READS.map((nsid) => nsid);
  const firstWrite = sandbox.requests.findIndex(
    (request) => nsidOf(request.url) === "com.atproto.repo.uploadBlob",
  );
  const window = sandbox.requests
    .slice(firstWrite - 3, firstWrite + 4)
    .map((r) => nsidOf(r.url));
  assert.deepEqual(window.slice(0, 3).sort(), [...reads].sort());
  assert.equal(window[3], "com.atproto.repo.uploadBlob");
  assert.deepEqual(window.slice(4).sort(), [...reads].sort());
  const storeWrites = groupCells("B").filter((cell) => cell.storeWrite);
  const afters = result.around.filter((entry) => entry.phase === "after");
  assert.deepEqual(
    afters.map((entry) => entry.cell).sort(),
    storeWrites.map(cellKey).sort(),
  );
  assert.ok(result.around.some((entry) => entry.phase === "before"));
  for (const entry of result.around) {
    assert.match(entry.commit.cid ?? "bafyreiaaaaaaaaaaaaaaaaaaaaaaaa", /^baf/);
    assert.ok(Number.isInteger(entry.accountStatus.indexedRecords));
  }
  // The own-CAR import changes the stored rev, which the receipt can show.
  const revs = new Set(result.around.map((entry) => entry.commit.rev));
  assert.ok(revs.size >= 2);
});

test("leg B mints (S) at pds3 immediately before each S cell, for that cell's call only", async () => {
  const { sandbox, result } = await legWorld("B");
  const sCells = groupCells("B").filter((cell) => cell.credential === "S");
  assert.equal(sCells.length, 6);
  const mints = requestsFor(sandbox, "com.atproto.server.getServiceAuth");
  assert.equal(mints.length, 6);
  for (const mint of mints)
    assert.equal(new URL(mint.url).origin, ORIGINS.pds3);
  const lxms = mints.map((mint) => new URL(mint.url).searchParams.get("lxm"));
  assert.deepEqual(lxms.sort(), sCells.map((cell) => cell.probe).sort());
  for (const mint of mints)
    assert.equal(
      new URL(mint.url).searchParams.get("aud"),
      "did:web:cluster1.atmosbox.test",
    );
  const row = rowFor(result.rows, "F2", "uploadBlob", "S", "t+6m");
  assert.equal(row.outcome, "accepted");
  assert.equal(row.lifetime, "within-2m");
});

test("when pds3 declines to mint (S), those cells are recorded as not probed and the leg is not failed", async () => {
  const { result } = await legWorld("B", {
    options: { serviceAuthRefused: true },
  });
  const sRows = result.rows.filter((row) => row.credential === "S");
  assert.equal(sRows.length, 6);
  assert.ok(
    sRows.every(
      (row) =>
        row.outcome === NOT_PROBED && row.reason === "service-auth-not-minted",
    ),
  );
  assert.equal(result.failed, false);
});

test("leg B's blobs are small, synthetic and different every time; B is used for nothing else", async () => {
  const { sandbox } = await legWorld("B");
  const blobs = requestsFor(sandbox, "com.atproto.repo.uploadBlob").map(
    (request) => request.body,
  );
  assert.equal(blobs.length, 15 + 1);
  for (const body of blobs) assert.ok(Buffer.byteLength(body) <= 1024);
  assert.equal(new Set(blobs.map(String)).size, blobs.length);
  const allowed = new Set([
    ...groupCells("B").map((cell) => cell.probe),
    ...AROUND_PROBE_READS,
    "com.atproto.server.createSession",
    "com.atproto.server.describeServer",
    "com.atproto.server.getServiceAuth",
    "com.atproto.sync.getRepo",
  ]);
  for (const request of sandbox.requests) {
    const path = new URL(request.url).pathname;
    if (path === "/oauth/token" || path.includes("well-known")) continue;
    assert.ok(allowed.has(nsidOf(request.url)), nsidOf(request.url));
  }
});

// --- leg X ------------------------------------------------------------------

test("leg X runs its control cells before any cutover and keeps the activation rule", async () => {
  const { sandbox, result } = await legWorld("X");
  const firstCutover = indexOfRequest(
    sandbox,
    "com.atproto.identity.requestPlcOperationSignature",
  );
  const control = rowFor(result.rows, "F4-i", "deactivateAccount", "O", "t0");
  assert.equal(control.outcome, "accepted");
  const f4i = sandbox.requests.findIndex(
    (r) => nsidOf(r.url) === "com.atproto.server.deactivateAccount",
  );
  assert.ok(f4i >= 0 && f4i < firstCutover);
  const activations = sandbox.events
    .filter((e) => /^(activated|reactivated)/.test(e.type))
    .map((e) => `${e.type}:${e.account}`);
  assert.deepEqual(activations, [
    "reactivated:C",
    "activated-destination:W",
    "activated-destination:F4ii",
    "activated-destination:F4iii",
  ]);
  // C is deactivated, then reactivated with a new credential, then written to.
  const types = sandbox.events
    .filter((e) => e.account === "C")
    .map((e) => e.type);
  assert.deepEqual(types, ["deactivated", "reactivated", "record-written"]);
});

test("each cutover runs in MOOver's order and its probes follow it at a true t0", async () => {
  const { sandbox, clock } = await legWorld("X");
  const order = [
    "com.atproto.identity.requestPlcOperationSignature",
    "com.atproto.identity.getRecommendedDidCredentials",
    "com.atproto.identity.signPlcOperation",
    "com.atproto.identity.submitPlcOperation",
    "com.atproto.server.activateAccount",
  ];
  const cutovers = sandbox.requests
    .map((request, index) => ({ nsid: nsidOf(request.url), index }))
    .filter(
      (entry) =>
        order.includes(entry.nsid) &&
        entry.nsid !== "com.atproto.server.activateAccount",
    );
  assert.equal(cutovers.length, 12);
  for (let account = 0; account < 3; account += 1)
    assert.deepEqual(
      cutovers.slice(account * 4, account * 4 + 4).map((e) => e.nsid),
      order.slice(0, 4),
    );
  // F3 (old credentials of W) is sent after W's cutover and before F4ii's.
  const events = sandbox.events.map((e) => `${e.type}:${e.account}`);
  assert.ok(
    events.indexOf("plc-submitted:W") < events.indexOf("record-written:W"),
  );
  assert.ok(
    events.indexOf("record-written:W") <
      events.indexOf("plc-token-requested:F4ii"),
  );
  const submitted = sandbox.events.find(
    (e) => e.type === "plc-submitted" && e.account === "F4ii",
  ).atMs;
  assert.ok(clock.sleeps.some((until) => until >= submitted + 6 * MINUTE));
});

test("F4 (ii) and (iii) are refused after the cutover and repeated at t+6m with a freshly issued credential", async () => {
  const { sandbox, result } = await legWorld("X");
  for (const [fact, credential] of [
    ["F4-ii", "O"],
    ["F4-iii", "L-fresh"],
  ]) {
    for (const timePoint of ["t0", "t+6m"]) {
      const row = rowFor(
        result.rows,
        fact,
        "deactivateAccount",
        credential,
        timePoint,
      );
      assert.equal(row.outcome, "refused-auth", `${fact} ${timePoint}`);
      assert.equal(row.code, "InvalidToken");
      assert.ok(
        ["over-2m", "within-2m"].includes(row.lifetime),
        `${fact} ${timePoint} ${row.lifetime}`,
      );
    }
  }
  const stale = sandbox.accounts.F4ii;
  assert.equal(stale.sourceActive, true);
});

test("CR-10: a t+6m credential that cannot be issued is not replaced by the t0 one: the cell is not probed and no request is sent", async () => {
  const late = (clock) => clock.now() + 5.5 * MINUTE;
  let threshold = null;
  const { result, sandbox } = await legWorld("X", {
    wrapFetch: (inner, clock) => {
      threshold = late(clock);
      return async (input, init) => {
        const url = new URL(String(input));
        const failing =
          clock.now() >= threshold &&
          url.origin === ORIGINS.entryway &&
          (url.pathname === "/oauth/token" ||
            url.pathname.endsWith("createSession"));
        return failing
          ? new Response(JSON.stringify({ error: "InternalServerError" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            })
          : inner(input, init);
      };
    },
  });
  for (const [fact, credential] of [
    ["F4-ii", "O"],
    ["F4-iii", "L-fresh"],
  ]) {
    const row = rowFor(
      result.rows,
      fact,
      "deactivateAccount",
      credential,
      "t+6m",
    );
    assert.equal(row.outcome, NOT_PROBED, fact);
    assert.equal(row.reason, "credential-not-issued", fact);
    // The t0 cell was sent before the failure and stays a real row.
    assert.notEqual(
      rowFor(result.rows, fact, "deactivateAccount", credential, "t0").outcome,
      NOT_PROBED,
    );
  }
  assert.equal(result.failed, true);
  // The controls (C, F4 (i)) and the two t0 cells of F4 (ii) and (iii); the
  // t+6m cells send nothing.
  const deactivations = requestsFor(
    sandbox,
    "com.atproto.server.deactivateAccount",
  );
  assert.equal(deactivations.length, 4);
});

test("old credentials of W are issued after the restore and immediately before its cutover", async () => {
  const { sandbox } = await legWorld("X");
  const firstW = sandbox.requests.findIndex(
    (r) =>
      nsidOf(r.url) === "com.atproto.identity.requestPlcOperationSignature",
  );
  const issuance = sandbox.requests
    .slice(0, firstW)
    .filter(
      (r) =>
        new URL(r.url).pathname.endsWith("createSession") ||
        new URL(r.url).pathname === "/oauth/token",
    );
  assert.ok(issuance.length >= 3);
  const gap = sandbox.requests[firstW].atMs - issuance.at(-1).atMs;
  assert.ok(gap < 10_000, `gap ${gap}`);
});

test("the stage table and groups the legs run against are the ones the helper defines", () => {
  assert.deepEqual(Object.keys(GROUP_ACCOUNTS), ["build", "A", "B", "X"]);
  assert.equal(ACCOUNT_STAGES.W.transition, "cutover");
  assert.deepEqual(PASSWORDS("A").password, "pw-A-secret");
});
