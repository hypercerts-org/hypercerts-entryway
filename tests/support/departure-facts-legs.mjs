// The probe legs of the TECH-690 B0 departure-facts run (plan 013a §4.5 and
// decisions D-1, D-2d, D-3 and GLM conditions 1-4). One call per leg group
// executes that group's cells from PROBE_MATRIX through the transport, the
// classifier and the receipt rows of helpers/departure-facts.mjs.
//
// Rules the code keeps:
// - every credential is issued here, after the restore, and an "old" one
//   immediately before the transition it must outlive (no wait in between);
// - time points are kept relative to the leg's own transition;
// - one request per cell (a DPoP nonce challenge is answered inside it);
// - a cell that cannot be sent is written as not probed with a fixed reason;
// - B is used for nothing but its matrix cells, its around-probe reads and the
//   issuance they need; no call targets the retained source with
//   activateAccount.
import { randomBytes } from "node:crypto";
import {
  AROUND_PROBE_READS,
  UnclassifiedResponseError,
  cellKey,
  checked,
  classifyOutcome,
  groupCells,
  isAfterExpiry,
  lifetimeClassOf,
  notProbedRow,
  receiptRow,
} from "./helpers/departure-facts.mjs";
import {
  bearer,
  CredentialNotIssuedError,
  createGrantHolder,
  issueSession,
} from "./departure-facts-transport.mjs";
import { cutover, readPlcData } from "./departure-facts-departure.mjs";

const MINUTE_MS = 60 * 1000;
const OFFSETS = Object.freeze({
  t0: 0,
  "t+2m": 2 * MINUTE_MS,
  "t+6m": 6 * MINUTE_MS,
});
const NOTE = "org.hypercerts.spike.note";
const CAR_TYPE = "application/vnd.ipld.car";
const quiet = () => {};

// Reasons that mean the harness, not the product, could not do its job.
const HARNESS_REASONS = Object.freeze([
  "stage-failed",
  "credential-not-issued",
  "precondition-unmet",
  "origin-not-verified",
  "token-expired-before-send",
]);

const timeKey = (cell) => cell.timePoint;

function createEngine({
  group,
  bundle,
  transport,
  clock,
  log,
  holders = new Map(),
}) {
  const rows = new Map();
  const around = [];
  let harnessFailure = false;
  const creds = new Map();
  const refreshTokens = new Map();
  const side = bundle.sidecar.accounts;
  const bodies = new Map();
  const wanted = groupCells(group);

  const credKey = (account, label) => `${account}|${label}`;
  const setCred = (account, label, value) =>
    creds.set(credKey(account, label), value);
  const getCred = (account, label) => creds.get(credKey(account, label));

  const record = (row) => rows.set(cellKey(row), row);
  function skip(cell, reason, lifetime) {
    if (HARNESS_REASONS.includes(reason)) harnessFailure = true;
    record(notProbedRow(cell, reason, lifetime));
  }

  async function stage(name, perform) {
    try {
      return await checked(`${group.toLowerCase()}-${name}`, perform, log);
    } catch (error) {
      harnessFailure = true;
      if (error instanceof Error && /status=failed$/.test(error.message))
        log(error.message);
      return undefined;
    }
  }

  const login = (account, kind = "password", role = "entryway") => {
    const entry = side[account];
    return issueSession({
      transport,
      role,
      identifier: entry.did,
      password: kind === "app" ? entry.appPassword : entry.password,
      account,
    });
  };
  const destinationLogin = (account) =>
    issueSession({
      transport,
      role: "destination-pds",
      identifier: side[account].did,
      password: side[account].destination.password,
      account,
    });
  // One holder per grant: the refresh token rotates, so a second holder over
  // the same grant would present a token the server has already replaced.
  const grantHolder = (account, label) => {
    const key = credKey(account, label);
    if (!holders.has(key))
      holders.set(
        key,
        createGrantHolder({
          transport,
          grant: side[account].grants[label],
          clock,
          account,
        }),
      );
    return holders.get(key);
  };

  const lifetimeOf = (credential) =>
    credential?.token
      ? lifetimeClassOf(credential.token, clock.now())
      : "no-expiry";

  // The request a cell sends, by probe. Anything state-bearing carries a
  // different payload every time.
  let unique = 0;
  const payloadText = (cell) =>
    `departure-facts ${cell.account} ${(unique += 1)} ${randomBytes(6).toString("hex")}`;
  function specFor(cell, context) {
    const did = side[cell.account]?.did;
    switch (cell.probe.replace("com.atproto.", "")) {
      case "server.activateAccount":
        return { method: "POST" };
      case "server.deactivateAccount":
        return { method: "POST", json: {} };
      case "server.refreshSession":
        return { method: "POST" };
      case "repo.createRecord":
        return {
          json: {
            repo: did,
            collection: NOTE,
            validate: false,
            record: {
              $type: NOTE,
              text: payloadText(cell),
              createdAt: new Date(clock.now()).toISOString(),
            },
          },
        };
      case "sync.getLatestCommit":
        return { query: { did } };
      case "repo.describeRepo":
        return { query: { repo: did } };
      case "server.createSession":
        return {
          json: {
            identifier: did,
            password:
              cell.credential === "A"
                ? side[cell.account].appPassword
                : side[cell.account].password,
          },
        };
      case "repo.uploadBlob":
        return {
          bytes: Buffer.from(payloadText(cell)),
          contentType: "text/plain",
        };
      case "repo.importRepo":
        return { bytes: context.car, contentType: CAR_TYPE };
      default:
        return {};
    }
  }

  // F8 and F9 (a) comparison tokens (decision D-2b condition 2): fixed words,
  // never a key value.
  async function comparisonFor(cell, result) {
    const fields = {
      F8: [
        "signing-key-equals-pre-departure",
        "kem-key-equals-pre-departure-or-absent-in-both",
        "endpoint-is-retained-host",
      ],
      F9: [
        "canonical-kem-equals-destination-recommendation",
        "canonical-kem-differs-from-retained",
      ],
    }[cell.fact];
    if (
      !fields ||
      cell.probe !== "com.atproto.identity.getRecommendedDidCredentials"
    )
      return undefined;
    const notCompared = Object.fromEntries(
      fields.map((f) => [f, "not-compared"]),
    );
    if (result.status !== 200 || result.body === null) return notCompared;
    const methods = result.body.verificationMethods ?? {};
    const before = bundle.preDeparture?.[cell.account];
    if (!before) return notCompared;
    const same = (left, right) =>
      (left ?? null) === (right ?? null) ? "yes" : "no";
    if (cell.fact === "F8")
      return {
        "signing-key-equals-pre-departure": same(
          methods.atproto,
          before.atproto,
        ),
        "kem-key-equals-pre-departure-or-absent-in-both": same(
          methods.atproto_kem,
          before.atprotoKem,
        ),
        "endpoint-is-retained-host":
          result.body.services?.atproto_pds?.endpoint ===
          transport.origins["retained-pds"]
            ? "yes"
            : "no",
      };
    let canonical;
    try {
      canonical = (
        await readPlcData({ transport, did: side[cell.account].did })
      ).atprotoKem;
    } catch {
      return notCompared;
    }
    return {
      "canonical-kem-equals-destination-recommendation": same(
        canonical,
        methods.atproto_kem,
      ),
      "canonical-kem-differs-from-retained":
        same(canonical, before.atprotoKem) === "yes" ? "no" : "yes",
    };
  }

  /**
   * Sends one cell with the credential given (null for none). `fresh` marks a
   * credential issued for this very send, whose time point is its own.
   */
  async function send(
    cell,
    credential,
    { purpose = "probe", context = {}, fresh = false } = {},
  ) {
    const lifetime = lifetimeOf(credential);
    let result;
    if (cell.probe === "oauth.token.refresh")
      result = await context.holder.refreshAsProbe({ cell: cellKey(cell) });
    else
      result = await transport.send({
        role: cell.origin,
        nsid: cell.probe,
        ...specFor(cell, context),
        auth: credential,
        purpose,
        cell: cellKey(cell),
        account: cell.account,
      });
    const afterExpiry =
      !fresh &&
      (lifetime === "expired" ||
        (lifetime === "unknown" && isAfterExpiry(cell.timePoint)));
    let observation;
    try {
      observation = classifyOutcome(
        {
          status: result.status,
          body: result.body ?? result.text,
          networkError: result.networkError,
        },
        { afterExpiry },
      );
    } catch (error) {
      if (!(error instanceof UnclassifiedResponseError)) throw error;
      skip(cell, "stage-failed", lifetime);
      return result;
    }
    bodies.set(cellKey(cell), result.body);
    record(
      receiptRow(
        cell,
        observation,
        lifetime,
        await comparisonFor(cell, result),
        result.nonceChallenge,
      ),
    );
    return result;
  }

  // The credential a cell names, resolved from what the leg issued.
  function credentialFor(cell) {
    if (["none", "P"].includes(cell.credential)) return { none: true };
    if (
      cell.probe === "com.atproto.server.createSession" &&
      cell.credential === "A"
    )
      return { none: true };
    if (cell.credential === "R-old") {
      const refresh = refreshTokens.get(cell.account);
      return refresh ? { credential: bearer(refresh) } : {};
    }
    if (cell.origin === "destination-pds" && cell.credential === "L-fresh") {
      const session = getCred(cell.account, "pds3");
      return session ? { credential: session } : {};
    }
    const held = getCred(cell.account, cell.credential);
    return held ? { credential: held } : {};
  }

  async function probe(cell, options = {}) {
    if (rows.has(cellKey(cell))) return;
    const index = wanted.indexOf(cell);
    await stage(`cell-${index}`, async () => {
      try {
        let credential;
        let fresh = options.fresh ?? false;
        if (cell.credential === "self") {
          credential = bearer((await login(cell.account)).accessJwt);
          fresh = true;
        } else {
          const resolved = credentialFor(cell);
          if (!resolved.none && !resolved.credential) {
            skip(cell, "credential-not-issued");
            return;
          }
          credential = resolved.credential ?? null;
        }
        const context = { ...options.context };
        if (cell.probe === "oauth.token.refresh")
          context.holder = grantHolder(cell.account, cell.credential);
        await send(cell, credential, { ...options, context, fresh });
      } catch (error) {
        if (!(error instanceof CredentialNotIssuedError)) throw error;
        skip(cell, "credential-not-issued");
      }
    });
    if (!rows.has(cellKey(cell))) skip(cell, "stage-failed");
  }

  function sweep(reason = "stage-failed") {
    for (const cell of wanted) if (!rows.has(cellKey(cell))) skip(cell, reason);
  }

  return {
    rows,
    around,
    wanted,
    log,
    side,
    creds,
    holders,
    refreshTokens,
    setCred,
    getCred,
    credKey,
    login,
    destinationLogin,
    grantHolder,
    stage,
    probe,
    send,
    skip,
    sweep,
    record,
    transport,
    clock,
    bodies,
    sweepReason: undefined,
    failed: () => harnessFailure,
  };
}

// Issues the credentials a leg needs, one at a time: a credential that cannot
// be issued is left unset so its cells are written as not probed.
async function issueInto(engine, label, perform) {
  await engine.stage(`issue-${label}`, perform);
}

function issueLegacy(
  engine,
  account,
  { l = "L-old", refresh = false, app = false } = {},
) {
  return issueInto(
    engine,
    `${l.toLowerCase()}-${account.toLowerCase()}`,
    async () => {
      const session = await engine.login(account);
      engine.setCred(account, l, bearer(session.accessJwt));
      if (refresh) engine.refreshTokens.set(account, session.refreshJwt);
      if (app) {
        const appSession = await engine.login(account, "app");
        engine.setCred(account, "A", bearer(appSession.accessJwt));
      }
    },
  );
}

function issueGrant(engine, account, label) {
  return issueInto(
    engine,
    `grant-${label === "O+" ? "oplus" : "o"}-${account.toLowerCase()}`,
    async () => {
      const holder = engine.grantHolder(account, label);
      engine.setCred(account, label, await holder.credential({ force: true }));
    },
  );
}

// Everything after F4 (iv) assumes the account really changed state. Only an
// accepted transition shows that; any other row (a 500, a refusal, a cell not
// sent) is kept as the answer and the cells that depend on it are not probed,
// so no record write is sent to a store that is still active.
function transitionAccepted(engine, transition) {
  return engine.rows.get(cellKey(transition)).outcome === "accepted";
}

function isTransition(cell) {
  return cell.statusChange && cell.fact === "F4-iv";
}

// Runs a group's remaining cells in time-point order, each batch at its offset
// from the transition (`t0` is the transition's own completion).
async function runByTimePoint(engine, startMs, handle) {
  for (const timePoint of Object.keys(OFFSETS)) {
    const batch = engine.wanted.filter(
      (cell) => timeKey(cell) === timePoint && !engine.rows.has(cellKey(cell)),
    );
    if (batch.length === 0) continue;
    if (OFFSETS[timePoint] > 0)
      await engine.clock.sleepUntil(startMs + OFFSETS[timePoint]);
    await handle(batch, timePoint);
  }
}

// --- the around-probe reads of B (decision D-3 condition 7) --------------------

const token = (value, test) => (test(value) ? value : null);
const CID_TOKEN = /^baf[a-z2-7]{20,120}$/;
const REV_TOKEN = /^[2-7a-z]{13}$/;
const count = (value) =>
  Number.isSafeInteger(value) && value >= 0 ? value : null;

function createAroundReader(engine, account) {
  let self = null;
  const freshSelf = async () => {
    if (self && lifetimeClassOf(self.token, engine.clock.now()) === "over-2m")
      return self;
    self = bearer((await engine.login(account)).accessJwt);
    return self;
  };
  const read = async (nsid, cellId, query) => {
    const auth = await freshSelf();
    return engine.transport.send({
      role: "retained-pds",
      nsid,
      query,
      auth,
      purpose: "around",
      cell: cellId,
      account,
    });
  };
  return async (cell, phase) => {
    const cellId = typeof cell === "string" ? cell : cellKey(cell);
    const did = engine.side[account].did;
    const reads = [];
    for (const [nsid, query] of [
      [AROUND_PROBE_READS[0], { did }],
      [AROUND_PROBE_READS[1], { limit: 100 }],
      [AROUND_PROBE_READS[2], undefined],
    ])
      reads.push(await read(nsid, cellId, query));
    const [commit, missing, status] = reads;
    engine.around.push({
      cell: cellId,
      phase,
      commit: {
        status: commit.status,
        cid: token(commit.body?.cid, (v) => CID_TOKEN.test(v)),
        rev: token(commit.body?.rev, (v) => REV_TOKEN.test(v)),
      },
      missingBlobs: {
        status: missing.status,
        count: Array.isArray(missing.body?.blobs)
          ? count(missing.body.blobs.length)
          : null,
      },
      accountStatus: {
        status: status.status,
        indexedRecords: count(status.body?.indexedRecords),
        expectedBlobs: count(status.body?.expectedBlobs),
        importedBlobs: count(status.body?.importedBlobs),
      },
    });
  };
}

// --- the legs ------------------------------------------------------------------

async function legA(engine) {
  const account = "A";
  await issueLegacy(engine, account, { l: "L-old", refresh: true });
  await issueInto(engine, "app-a", async () => {
    const session = await engine.login(account, "app");
    engine.setCred(account, "A", bearer(session.accessJwt));
  });
  await issueGrant(engine, account, "O");
  await issueGrant(engine, account, "O+");
  const transition = engine.wanted.find(isTransition);
  await engine.stage("f4-iv", async () => {
    const credential = bearer((await engine.login(account)).accessJwt);
    await engine.send(transition, credential, { fresh: true });
  });
  if (!engine.rows.has(cellKey(transition)))
    engine.skip(transition, "credential-not-issued");
  if (!transitionAccepted(engine, transition)) {
    engine.sweepReason = "precondition-unmet";
    return;
  }
  const startMs = engine.clock.now();
  await issueLegacy(engine, account, { l: "L-fresh" });
  await issueInto(engine, "pds3-a", async () => {
    const session = await engine.destinationLogin(account);
    engine.setCred(account, "pds3", bearer(session.accessJwt));
  });
  await runByTimePoint(engine, startMs, async (batch) => {
    for (const cell of batch) await engine.probe(cell);
  });
}

async function legB(engine) {
  const account = "B";
  const did = engine.side[account].did;
  let car = null;
  let retainedDid = null;
  await engine.stage("export-car", async () => {
    const described = await engine.transport.send({
      role: "retained-pds",
      nsid: "com.atproto.server.describeServer",
      purpose: "issuance",
      account,
    });
    retainedDid = described.body?.did ?? null;
    const exported = await engine.transport.send({
      role: "retained-pds",
      nsid: "com.atproto.sync.getRepo",
      query: { did },
      purpose: "issuance",
      account,
    });
    if (exported.status !== 200 || !exported.bytes?.length)
      throw new Error("export");
    car = exported.bytes;
  });
  const around = createAroundReader(engine, account);
  await engine.stage("baseline-reads", () => around("baseline", "before"));
  await issueLegacy(engine, account, { l: "L-old" });
  await issueInto(engine, "app-b", async () => {
    const session = await engine.login(account, "app");
    engine.setCred(account, "A", bearer(session.accessJwt));
  });
  await issueGrant(engine, account, "O");
  await issueGrant(engine, account, "O+");
  const transition = engine.wanted.find(isTransition);
  await engine.stage("f4-iv", async () => {
    const credential = bearer((await engine.login(account)).accessJwt);
    await engine.send(transition, credential, { fresh: true });
  });
  if (!engine.rows.has(cellKey(transition)))
    engine.skip(transition, "credential-not-issued");
  if (!transitionAccepted(engine, transition)) {
    engine.sweepReason = "precondition-unmet";
    return;
  }
  const startMs = engine.clock.now();
  await issueLegacy(engine, account, { l: "L-fresh" });
  await issueInto(engine, "pds3-b", async () => {
    const session = await engine.destinationLogin(account);
    engine.setCred(account, "pds3", bearer(session.accessJwt));
  });
  const context = { car };
  await runByTimePoint(engine, startMs, async (batch) => {
    let previous = null;
    for (const cell of batch) {
      // B's own CAR could not be exported: an import cell would describe an
      // empty request, not B's own repository.
      if (car === null && cell.probe === "com.atproto.repo.importRepo") {
        engine.skip(cell, "stage-failed");
        continue;
      }
      if (!cell.storeWrite) {
        await engine.probe(cell, { context });
        continue;
      }
      if (previous === null)
        await engine.stage("before-reads", () => around(cell, "before"));
      let options = { context };
      if (cell.credential === "S") {
        const minted = await mintServiceAuth(engine, cell, retainedDid);
        if (!minted) {
          previous = null;
          continue;
        }
        options = { context, fresh: true };
        engine.setCred(account, "S", minted);
      }
      await engine.probe(cell, options);
      await engine.stage("after-reads", () => around(cell, "after"));
      previous = cell;
    }
  });
}

// (S): service auth minted at pds3 with the account's own destination session,
// for one cell's call only (decision D-3 condition 6). Never built any other way.
async function mintServiceAuth(engine, cell, retainedDid) {
  let session = engine.getCred(cell.account, "pds3");
  if (!session || !retainedDid) {
    engine.skip(cell, "credential-not-issued");
    return null;
  }
  // The destination session is a five-minute credential too: renew it before
  // it is used to mint, so a late cell is not refused for an expired session.
  if (lifetimeClassOf(session.token, engine.clock.now()) !== "over-2m") {
    try {
      session = bearer((await engine.destinationLogin(cell.account)).accessJwt);
      engine.setCred(cell.account, "pds3", session);
    } catch {
      engine.skip(cell, "credential-not-issued");
      return null;
    }
  }
  const result = await engine.transport.send({
    role: "destination-pds",
    nsid: "com.atproto.server.getServiceAuth",
    query: { aud: retainedDid, lxm: cell.probe },
    auth: session,
    purpose: "issuance",
    account: cell.account,
  });
  if (result.status !== 200 || typeof result.body?.token !== "string") {
    engine.skip(cell, "service-auth-not-minted");
    return null;
  }
  return bearer(result.body.token);
}

async function legX(engine, { readPlcToken, departureFailed }) {
  const { side, wanted } = engine;
  const find = (fact, credential, timePoint, account) =>
    wanted.find(
      (c) =>
        c.fact === fact &&
        c.credential === credential &&
        c.timePoint === timePoint &&
        (account === undefined || c.account === account),
    );

  // Controls first, so a failed cutover cannot lose them.
  const f4i = find("F4-i", "O", "t0");
  await engine.stage("control-f4i", async () => {
    const holder = engine.grantHolder("F4i", "O");
    engine.setCred("F4i", "O", await holder.credential({ force: true }));
    await engine.probe(f4i, { fresh: true });
  });
  await engine.stage("control-c-setup", async () => {
    const cWrite = find("F6", "L-fresh", "t0", "C");
    const deactivated = await engine.transport.send({
      role: "managed-pds",
      nsid: "com.atproto.server.deactivateAccount",
      method: "POST",
      json: {},
      auth: bearer((await engine.login("C")).accessJwt),
      purpose: "control",
      account: "C",
    });
    // A new session after the deactivation: the entryway ended the old ones.
    const reactivated =
      deactivated.status === 200 &&
      (
        await engine.transport.send({
          role: "managed-pds",
          nsid: "com.atproto.server.activateAccount",
          method: "POST",
          auth: bearer((await engine.login("C")).accessJwt),
          purpose: "control-reactivation",
          account: "C",
        })
      ).status === 200;
    if (!reactivated) {
      engine.skip(cWrite, "precondition-unmet");
      return;
    }
    engine.setCred("C", "L-fresh", bearer((await engine.login("C")).accessJwt));
    await engine.probe(cWrite);
  });

  const accounts = ["W", "F4ii", "F4iii"];
  const completed = {};
  for (const account of accounts) {
    const cells = wanted.filter(
      (c) => c.account === account && c.timePoint === "t0",
    );
    if (departureFailed) {
      for (const cell of cells) engine.skip(cell, "precondition-unmet");
      continue;
    }
    await engine.stage(`cutover-${account.toLowerCase()}`, async () => {
      if (account === "W") {
        await issueLegacy(engine, "W", { l: "L-old" });
        await issueGrant(engine, "W", "O+");
      }
      if (account === "F4iii") {
        const session = await engine.login("F4iii");
        engine.setCred("F4iii", "L-fresh", bearer(session.accessJwt));
      }
      const o = engine.grantHolder(account, "O");
      const session = await engine.destinationLogin(account);
      const done = await cutover({
        transport: engine.transport,
        account,
        identity: { email: side[account].email },
        o,
        session,
        clock: engine.clock,
        readPlcToken,
        log: engine.log,
      });
      completed[account] = done.completedAtMs;
      if (account === "F4ii")
        engine.setCred(account, "O", await o.credential());
    });
    for (const cell of cells) {
      if (completed[account] === undefined) engine.skip(cell, "stage-failed");
      else await engine.probe(cell);
    }
  }
  // t+6m: the F4 (ii) and (iii) cells again, with credentials issued for them.
  for (const account of ["F4ii", "F4iii"]) {
    const cell = wanted.find(
      (c) => c.account === account && c.timePoint === "t+6m",
    );
    if (!cell) continue;
    if (completed[account] === undefined) {
      engine.skip(
        cell,
        departureFailed ? "precondition-unmet" : "stage-failed",
      );
      continue;
    }
    await engine.clock.sleepUntil(completed[account] + OFFSETS["t+6m"]);
    // The credential this cell is sent with must be the one issued for it. If
    // the issuance failed, the t0 credential is still held and is not a stand-in.
    const issued = await engine.stage(
      `fresh-${account.toLowerCase()}`,
      async () => {
        if (account === "F4ii") {
          const credential = await engine
            .grantHolder(account, "O")
            .credential({ force: true });
          engine.setCred(account, "O", credential);
          return credential;
        }
        const credential = bearer((await engine.login(account)).accessJwt);
        engine.setCred(account, "L-fresh", credential);
        return credential;
      },
    );
    if (!issued) {
      engine.skip(cell, "credential-not-issued");
      continue;
    }
    await engine.probe(cell, { fresh: true });
  }
}

/**
 * Runs one leg group (`A`, `B` or `X`) and returns its receipt rows. Rows are
 * complete: a cell not sent is a not-probed row with a fixed reason. `failed`
 * is true when the harness could not do its job somewhere (a credential not
 * issued, a stage failed); a refusal by the product is a row, never a failure.
 */
export async function runLeg({
  group,
  bundle,
  transport,
  clock,
  readPlcToken,
  log = quiet,
}) {
  if (!["A", "B", "X"].includes(group))
    throw new TypeError("unknown leg group");
  const engine = createEngine({ group, bundle, transport, clock, log });
  const departureFailed = bundle.summary?.departure === "failed";
  if (departureFailed && group !== "X") {
    for (const cell of engine.wanted) engine.skip(cell, "stage-failed");
  } else if (group === "A") await legA(engine);
  else if (group === "B") await legB(engine);
  else await legX(engine, { readPlcToken, departureFailed });
  engine.sweep(engine.sweepReason);
  const rows = engine.wanted.map((cell) => engine.rows.get(cellKey(cell)));
  return { group, rows, around: engine.around, failed: engine.failed() };
}

// --- the build group -----------------------------------------------------------

/**
 * The build cells (F7 and F9 (c)): sent after the grants exist and before any
 * destination account is created. A's O is refreshed immediately before the
 * three F7 cells (decision D-2d).
 */
export async function runBuildCells({
  identities,
  transport,
  clock,
  holders = new Map(),
  log = quiet,
}) {
  const bundle = {
    sidecar: { accounts: identities },
    preDeparture: {},
    summary: { departure: "ok" },
  };
  const engine = createEngine({
    group: "build",
    bundle,
    transport,
    clock,
    log,
    holders,
  });
  const f7 = engine.wanted.filter((cell) => cell.fact === "F7");
  const holder = engine.grantHolder("A", "O");
  await engine.stage("f7", async () => {
    engine.setCred("A", "O", await holder.credential({ force: true }));
    for (const cell of f7)
      await engine.probe(cell, { purpose: "f7-build", fresh: true });
  });
  await engine.stage("f9c", async () => {
    const session = await engine.login("A");
    engine.setCred("A", "L-fresh", bearer(session.accessJwt));
    for (const cell of engine.wanted.filter((c) => c.fact === "F9"))
      await engine.probe(cell);
  });
  engine.sweep();
  const listed = engine.wanted.find((cell) => cell.fact === "F9");
  const spaces = engine.bodies.get(cellKey(listed))?.spaces;
  return {
    rows: engine.wanted.map((cell) => engine.rows.get(cellKey(cell))),
    failed: engine.failed(),
    // F9 (c): the list is empty for the evidence account (a fixed token).
    spacesEmpty: Array.isArray(spaces)
      ? spaces.length === 0
        ? "yes"
        : "no"
      : "not-checked",
  };
}
