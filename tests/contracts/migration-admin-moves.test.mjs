import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { fleetAdmin, outOfScope } from "../../dist/src/accounts/admin-audit.js";
import { DomainError } from "../../dist/src/accounts/errors.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createSecurityPrimitives } from "../../dist/src/accounts/security-primitives.mjs";
import { createAccountAuthority } from "../../dist/src/database/drizzle/account-authority.mjs";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { registryPdsFetch } from "../../dist/src/pds/registry-transport.mjs";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import {
  browserSession,
  verifiedUser,
} from "../support/database-inspection.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import {
  countSigns,
  createAccountCalls,
  drainMove,
  effects,
  fixture,
  importAccountTo,
  blobChecks,
  sourceChecks,
  takeDownBeforeAdmission,
} from "../support/migration-fixture.mjs";

// A move of one account that an administrator starts, without the owner's proof
// and without a drain run.

const administrator = fleetAdmin("did:plc:administratoraaaaaaaaaaa");
const TRANSFER = "11111111-1111-4111-8111-111111111111";
const OTHER_TRANSFER = "22222222-2222-4222-8222-222222222222";

/** The migration fixture, whose accounts are not leaving Entryway. */
async function adminFixture(t, options) {
  const f = await fixture(t, options);
  f.accounts.observeDeparture = async () => ({ kind: "unqualified" });
  return f;
}
const adminMove = (f, overrides = {}) => ({
  did: f.row.did,
  targetPdsId: "pds2",
  transferId: TRANSFER,
  actor: administrator,
  ...overrides,
});
const cancel = (f, overrides = {}) =>
  f.migration.cancelForAdmin({
    did: f.row.did,
    transferId: TRANSFER,
    actor: administrator,
    ...overrides,
  });
/** The audit records, without their time. */
const audit = async (f) =>
  (await f.db.list("security:events")).map(({ value: { at, ...event } }) => {
    assert.ok(at instanceof Date);
    return event;
  });
/** All that a refused or a kept move must leave alone. */
const untouched = async (f) =>
  JSON.stringify([await effects(f), await audit(f)]);
const moveRecord = (f) => ({
  type: "admin-move",
  did: f.row.did,
  actorDid: administrator.did,
  actorRole: "fleet-admin",
  transferId: TRANSFER,
  sourceHostId: "pds1",
  targetHostId: "pds2",
});
const cancelRecord = (f) => ({
  type: "admin-move-cancelled",
  did: f.row.did,
  actorDid: administrator.did,
  actorRole: "fleet-admin",
  transferId: TRANSFER,
});
/** The view of the fixture's move, without its time. */
const movedView = (f, overrides = {}) => ({
  transferId: TRANSFER,
  did: f.row.did,
  phase: "complete",
  sourceHostId: "pds1",
  targetHostId: "pds2",
  lastError: null,
  abandoned: false,
  authorizedBy: "admin",
  ...overrides,
});
const statusOf = async (f) => {
  const { updatedAt, ...status } = await f.migration.moveStatus(f.row.did);
  assert.ok(Number.isSafeInteger(updatedAt) && updatedAt > 0);
  return status;
};

/** The read that counts the blobs, the first of a move. */
const countRead = sourceChecks.slice(0, 1);
/** Nothing of a refused move is left: no journal, claim, reservation or
 * record, and no request to a PDS but `calls`. */
async function assertNothingAdmitted(f, calls = []) {
  assert.deepEqual(await f.db.list("migration:operations"), []);
  assert.deepEqual(await f.db.list("migration:history"), []);
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.deepEqual(await f.db.read("pds_placement_reservations"), []);
  assert.deepEqual(await audit(f), []);
  assert.deepEqual(f.state.calls, calls);
  assert.equal(await f.migration.moveStatus(f.row.did), null);
}

/** An administrator's move that is saved and then stops with `code`: the
 * answer has the words of `message`, and the console shows all of them. */
async function assertStops(f, overrides, code, message) {
  await assert.rejects(
    f.migration.moveForAdmin(adminMove(f, overrides)),
    (failure) => {
      assert.equal(failure.error, code, failure.message);
      assert.equal(failure.status, 409);
      assert.match(failure.message, message);
      assert.ok(failure.message.length <= 300);
      return true;
    },
  );
}

/** Stops an administrator's move once the destination has answered its probe,
 * before anything is reserved, signed or written. */
async function stopUnstarted(f) {
  const { plcClient } = f.accounts;
  const { getLastOp } = plcClient;
  let reads = 0;
  // The first read is the check before the admission.
  plcClient.getLastOp = async (...args) => {
    if ((reads += 1) > 1) throw new Error("the directory went away");
    return getLastOp(...args);
  };
  try {
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
      error: "OperationPending",
      status: 409,
      message: /saved but not finished/,
    });
  } finally {
    plcClient.getLastOp = getLastOp;
  }
}

/** Puts the fixture's account into the product's tables, with an OAuth token, a
 * password session and an app password, and makes the move end credentials as
 * the product does. */
async function withCredentials(f) {
  const { did } = f.row;
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  const hostOf = async ({ pdsId }) => f.hosts.find(({ id }) => id === pdsId);
  Object.assign(f.accounts, {
    storage,
    get: (id) => storage.getByDid(id),
    save: (row) => storage.saveAccount(row),
    resourceFor: hostOf,
    associatedPds: async () => f.hosts,
  });
  const { db, accounts } = f;
  const config = {
    ...f.config,
    serviceDid: "did:web:entryway.atmosbox.test",
    betterAuthSecret: randomBytes(32).toString("hex"),
  };
  const legacy = await createLegacy({ db, config, accounts });
  const proofs = createSecurityPrimitives({
    db,
    config,
    accounts,
    legacy,
    mail: {},
    authority: createAccountAuthority({ db, accounts }),
    ownership: accounts.ownership,
  });
  f.security.revokeAccount = proofs.revokeAccount;
  const stores = createOAuthStores(db, accounts);
  const now = Date.now();
  await createApprovedOAuthToken(
    stores,
    "token",
    {
      did,
      deviceId: "device",
      parameters: { scope: "atproto" },
      createdAt: new Date(now),
      expiresAt: new Date(now + 60_000),
    },
    "refresh",
  );
  await legacy.setPassword(did, "the main password");
  await legacy.createSession({
    identifier: did,
    password: "the main password",
  });
  await legacy.createAppPassword(did, { name: "client" });
  return async () => ({
    tokens: (await stores.listAccountTokens(did)).length,
    sessions: (await legacy.listSessions(did)).length,
    appPasswords: (await legacy.listAppPasswords(did)).passwords.length,
    mainPassword: await legacy.hasPassword(did),
  });
}

test("an administrator's move places the account on the destination, ends its credentials and records who asked", async (t) => {
  const f = await adminFixture(t);
  const credentials = await withCredentials(f);
  assert.deepEqual(await credentials(), {
    tokens: 1,
    sessions: 1,
    appPasswords: 1,
    mainPassword: true,
  });
  const { updatedAt, ...answer } = await f.migration.moveForAdmin(adminMove(f));
  assert.ok(Number.isSafeInteger(updatedAt));
  assert.deepEqual(answer, movedView(f));
  assert.deepEqual(await statusOf(f), movedView(f));

  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.equal(f.getProofUsed(), false);
  assert.deepEqual(
    (await f.db.get("migration:history", TRANSFER)).authorization,
    {
      kind: "admin",
      actorDid: administrator.did,
      actorRole: "fleet-admin",
    },
  );
  assert.deepEqual(await audit(f), [moveRecord(f)]);
  assert.deepEqual(await credentials(), {
    tokens: 0,
    sessions: 0,
    appPasswords: 0,
    mainPassword: true,
  });
});

test("one transfer id names one move: a repeat answers it, and another account, destination or move is refused", async (t) => {
  const f = await adminFixture(t, { thirdHost: true });
  const answer = await f.migration.moveForAdmin(adminMove(f));
  const other = { ...f.row, did: "did:plc:other", handle: "other.example" };
  await f.db.set("accounts", other.did, other);
  const before = await untouched(f);
  // Neither the state of the destination nor the DID is asked again.
  f.accounts.observeDeparture = async () => {
    throw new Error("asked again");
  };
  assert.deepEqual(await f.migration.moveForAdmin(adminMove(f)), answer);
  for (const changed of [{ did: other.did }, { targetPdsId: "pds3" }])
    await assert.rejects(f.migration.moveForAdmin(adminMove(f, changed)), {
      error: "OperationConflict",
      status: 409,
    });
  assert.equal(await untouched(f), before);
});

test("two requests at once with one transfer id make one move", async (t) => {
  const f = await adminFixture(t);
  const counter = countSigns(f);
  const [first, second] = await Promise.all([
    f.migration.moveForAdmin(adminMove(f)),
    f.migration.moveForAdmin(adminMove(f)),
  ]);
  assert.deepEqual(second, first);
  assert.equal(counter.signs, 1);
  assert.equal(createAccountCalls(f), 1);
  assert.deepEqual(await audit(f), [moveRecord(f)]);
});

test("a second move is refused while one is unfinished", async (t) => {
  const f = await adminFixture(t, { thirdHost: true });
  await stopUnstarted(f);
  const before = await untouched(f);
  await assert.rejects(
    f.migration.moveForAdmin(
      adminMove(f, { transferId: OTHER_TRANSFER, targetPdsId: "pds3" }),
    ),
    { error: "OperationPending", status: 409, message: /Another migration/ },
  );
  assert.equal(await untouched(f), before);
});

const unavailable = {
  deactivated: { status: "deactivated" },
  provisioning: { status: "provisioning" },
  "taken-down": { takedownRef: "case-1" },
};
for (const [name, change] of Object.entries(unavailable)) {
  test(`a ${name} account is not moved`, async (t) => {
    const f = await adminFixture(t);
    await f.db.set("accounts", f.row.did, { ...f.row, ...change });
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
      error: "AccountUnavailable",
      status: 409,
    });
    await assertNothingAdmitted(f);
  });

  test(`an account that becomes ${name} after the first check is not moved`, async (t) => {
    const f = await adminFixture(t);
    f.accounts.observeDeparture = async () => {
      await f.db.set("accounts", f.row.did, { ...f.row, ...change });
      return { kind: "unqualified" };
    };
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
      error: "AccountUnavailable",
      status: 409,
    });
    await assertNothingAdmitted(f, sourceChecks);
  });
}

test("a takedown set after a move is planned stops it before its admission", async (t) => {
  for (const [name, overrides] of Object.entries({
    "a fleet administrator": {},
    "a PDS operator": asOperator(operatorOf("pds1", "pds2")),
  }))
    await t.test(name, async (sub) => {
      const f = await adminFixture(sub);
      const taken = takeDownBeforeAdmission(f);
      await assert.rejects(f.migration.moveForAdmin(adminMove(f, overrides)), {
        error: "AccountUnavailable",
        status: 409,
      });
      assert.ok(taken.state);
      assert.equal(await effects(f), taken.state);
      assert.deepEqual(await f.db.list("migration:history"), []);
      assert.deepEqual(await audit(f), []);

      await f.db.set("accounts", f.row.did, f.row);
      const { phase } = await f.migration.moveForAdmin(adminMove(f, overrides));
      assert.equal(phase, "complete");
    });
});

test("an account with a departure hold is not moved", async (t) => {
  const f = await adminFixture(t);
  await createAccountStorage(f.db, async () => true).insertAccount(f.row);
  const hold = async () =>
    f.db.insert(
      "account_departure_holds",
      await departureHold(f.db, {
        did: f.row.did,
        source: "pds1",
        now: await f.db.databaseTime(),
      }),
    );
  // The check before the admission is what records the hold.
  f.accounts.observeDeparture = async () => {
    await hold();
    return { kind: "held" };
  };
  const refused = async () => {
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
      error: "AccountUnavailable",
      status: 409,
    });
    await assertNothingAdmitted(f);
  };
  await refused();
  // The stored hold refuses the next request before the check.
  f.accounts.observeDeparture = async () => {
    throw new Error("asked again");
  };
  await refused();
});

test("a destination that cannot take the account is refused", async (t) => {
  const refusals = {
    "the account's own host": ["pds1", async () => {}, 400, "InvalidPds"],
    "an unknown host": ["pds9", async () => {}, 400, "InvalidPds"],
    "a draining host": [
      "pds2",
      (f) => f.registryLifecycle.transition("pds2", "drain", 1, 1, "drain"),
      409,
      "PdsLifecycleIneligible",
    ],
    "a host without a recent healthy sample": [
      "pds2",
      (f) => f.db.update("pds_host_health", { observed_at: 0 }),
      409,
      "PdsLifecycleIneligible",
    ],
  };
  for (const [name, [targetPdsId, prepare, status, error]] of Object.entries(
    refusals,
  ))
    await t.test(name, async (sub) => {
      const f = await adminFixture(sub);
      await prepare(f);
      await assert.rejects(
        f.migration.moveForAdmin(adminMove(f, { targetPdsId })),
        { error, status },
      );
      await assertNothingAdmitted(f);
    });
});

test("a caller's refusal inside the admission leaves nothing, also of what the caller wrote", async (t) => {
  const f = await adminFixture(t);
  const asked = [];
  const refusal = new Error("not this destination");
  await assert.rejects(
    f.migration.moveForAdmin(
      adminMove(f, {
        authorize: async (move) => {
          asked.push(move);
          await f.db.set("test:authorize", "written", true);
          throw refusal;
        },
      }),
    ),
    (error) => error === refusal,
  );
  assert.deepEqual(asked, [
    { did: f.row.did, sourcePdsId: "pds1", targetPdsId: "pds2" },
  ]);
  assert.deepEqual(await f.db.list("test:authorize"), []);
  await assertNothingAdmitted(f, sourceChecks);
  // The refusal leaves the account free for a move that is allowed.
  await f.migration.moveForAdmin(adminMove(f, { authorize: async () => {} }));
  assert.deepEqual(await statusOf(f), movedView(f));
});

test("a DID whose rotation keys lack Entryway's is refused before a journal exists", async (t) => {
  const f = await adminFixture(t);
  const foreign = (await Secp256k1Keypair.create()).did();
  f.setCurrent({ ...f.getCurrent(), rotationKeys: [foreign] });
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "AuthorityNotDelegated",
    status: 409,
  });
  await assertNothingAdmitted(f);
});

const down = async () => {
  throw new TypeError("fetch failed");
};

test("an account that is leaving, or whose DID cannot be checked, is not moved", async (t) => {
  const pending = new DomainError("OperationPending", 409, "Finish it first");
  const cases = {
    "a departure in progress": [
      (f, options) => {
        assert.deepEqual(options, { deferTransientHolds: true });
        return { kind: "deferred", reason: "source-pds-not-deactivated" };
      },
      {
        error: "OperationPending",
        status: 409,
        message: "A departure of this account is in progress",
      },
    ],
    "a newly applied departure": [
      () => ({ kind: "applied" }),
      {
        error: "AccountUnavailable",
        status: 409,
      },
    ],
    "a newly held departure": [
      () => ({ kind: "held" }),
      {
        error: "AccountUnavailable",
        status: 409,
      },
    ],
    "a departure check that fails": [
      down,
      { error: "UpstreamUnavailable", status: 503 },
    ],
    "a directory that fails": [
      (f) => {
        f.accounts.plcClient.getLastOp = down;
        return { kind: "unqualified" };
      },
      { error: "UpstreamUnavailable", status: 503 },
    ],
    "another operation on the account": [
      () => {
        throw pending;
      },
      { error: "OperationPending", status: 409, message: "Finish it first" },
    ],
  };
  for (const [name, [observe, refusal]] of Object.entries(cases))
    await t.test(name, async (sub) => {
      const f = await adminFixture(sub);
      f.accounts.observeDeparture = async (did, options) => {
        assert.equal(did, f.row.did);
        return observe(f, options);
      };
      await assert.rejects(f.migration.moveForAdmin(adminMove(f)), refusal);
      await assertNothingAdmitted(f);
    });
});

test("an account with more blobs than a move may copy is refused while it is still active", async (t) => {
  const f = await adminFixture(t);
  const { references } = f.state.source;
  f.state.source.references = new Set(
    Array.from({ length: 1001 }, (_, index) => `blob-${index}`),
  );
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "MigrationLimitExceeded",
    status: 409,
    message: /has 1001 blobs, and a move may copy 1000\. Nothing was moved\./,
  });
  await assertNothingAdmitted(f, countRead);
  assert.equal(f.state.source.active, true);
  assert.equal((await f.accounts.get(f.row.did)).status, "active");

  // The limit is the configured one, and an account of just that size moves.
  f.state.source.references = references;
  f.state.calls.length = 0;
  f.config.migrationMaxBlobs = references.size - 1;
  await f.reopen();
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "MigrationLimitExceeded",
  });
  await assertNothingAdmitted(f, countRead);
  f.config.migrationMaxBlobs = references.size;
  await f.reopen();
  await f.migration.moveForAdmin(adminMove(f));
  assert.deepEqual(await statusOf(f), movedView(f));
});

test("an account whose blobs cannot be counted is not moved", async (t) => {
  const f = await adminFixture(t);
  const refused = async () => {
    f.state.calls.length = 0;
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
      error: "UpstreamUnavailable",
      status: 503,
      message: /could not check the account's DID or its PDS/,
    });
    await assertNothingAdmitted(f, countRead);
  };
  f.state.failures.set(countRead[0], true);
  await refused();
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const status = await (await answer(input, init)).json();
    return Response.json({ ...status, expectedBlobs: undefined });
  });
  await refused();
});

test("an account with a blob that its PDS does not hand out is refused while it is still active", async (t) => {
  const f = await adminFixture(t);
  const { source, takenDownBlobs } = f.state;
  const [cid] = source.references;
  const bytes = source.blobs.get(cid);
  const refused = async (refusal) => {
    f.state.calls.length = 0;
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), (failure) => {
      assert.ok(failure.message.length <= 300);
      assert.deepEqual([failure.error, failure.status], refusal.slice(0, 2));
      assert.match(failure.message, refusal[2]);
      return true;
    });
    await assertNothingAdmitted(f, blobChecks);
    assert.equal(source.active, true);
    assert.equal((await f.accounts.get(f.row.did)).status, "active");
  };
  takenDownBlobs.add(cid);
  await refused([
    "MigrationBlobsUnavailable",
    409,
    /1 of the account's blobs: 1 taken down, 0 missing\. Nothing was moved\. Restore/,
  ]);
  takenDownBlobs.clear();
  source.blobs.delete(cid);
  await refused(["MigrationBlobsUnavailable", 409, /0 taken down, 1 missing/]);
  source.blobs.set(cid, bytes);
  f.state.failures.set("pds1/com.atproto.admin.getSubjectStatus", true);
  await refused(["UpstreamUnavailable", 503, /could not check/]);

  await f.migration.moveForAdmin(adminMove(f));
  assert.deepEqual(await statusOf(f), movedView(f));
});

test("every blob of an account is looked at before its move, a few at the same time", async (t) => {
  const f = await adminFixture(t);
  const cids = await Promise.all(
    Array.from({ length: 30 }, async (_, index) =>
      String(await cidForCbor({ index })),
    ),
  );
  f.state.source.references = new Set(cids);
  f.state.source.blobs = new Map(cids.map((cid) => [cid, Buffer.from(cid)]));
  f.state.takenDownBlobs = new Set([cids[0], cids[17], cids[29]]);
  const answer = globalThis.fetch;
  let open = 0;
  let most = 0;
  // The reads wait until several are open, and then a moment for one too many.
  // Reads that stay alone go on after the deadline, and the count tells.
  const released = Promise.withResolvers();
  const deadline = setTimeout(released.resolve, 10_000);
  t.after(() => clearTimeout(deadline));
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (!String(input).includes("getSubjectStatus")) return answer(input, init);
    open += 1;
    most = Math.max(most, open);
    if (open === 3) setTimeout(released.resolve, 100);
    await released.promise;
    open -= 1;
    return answer(input, init);
  });
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "MigrationBlobsUnavailable",
    message: /3 of the account's blobs: 3 taken down, 0 missing/,
  });
  assert.ok(most >= 3 && most <= 8, `${most} at the same time`);
});

/** Gives the account 30 blobs, which the source lists on one page. `reads` are
 * the CIDs whose status is asked, and `answer` can answer one by itself. */
async function manyBlobs(t, f, answer = () => undefined) {
  const cids = await Promise.all(
    Array.from({ length: 30 }, async (_, index) =>
      String(await cidForCbor({ index })),
    ),
  );
  f.state.source.references = new Set(cids);
  f.state.source.blobs = new Map(cids.map((cid) => [cid, Buffer.from(cid)]));
  const reads = [];
  const respond = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const { pathname, searchParams } = new URL(input);
    if (pathname.endsWith("listBlobs"))
      return Response.json({ cids: [...f.state.source.references] });
    if (!pathname.endsWith("getSubjectStatus")) return respond(input, init);
    const cid = searchParams.get("blob");
    reads.push(cid);
    return (await answer(cid)) ?? respond(input, init);
  });
  return { cids, reads };
}

test("one blob status that cannot be read ends the check and refuses the move", async (t) => {
  const f = await adminFixture(t);
  const failed = Promise.withResolvers();
  // The others are open when the third fails, and end after it.
  const { cids, reads } = await manyBlobs(t, f, async (cid) => {
    if (cid !== cids[2]) return failed.promise;
    setTimeout(failed.resolve, 20);
    return Response.json({ error: "Down" }, { status: 503 });
  });
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "UpstreamUnavailable",
    status: 503,
    message: /could not check/,
  });
  assert.ok(reads.length < 20, `${reads.length} reads`);
  f.state.calls.length = 0;
  await assertNothingAdmitted(f);
});

test("a source that lists more blobs than it counted, and than a move may copy, is refused", async (t) => {
  const f = await adminFixture(t);
  f.config.migrationMaxBlobs = 10;
  await f.reopen();
  const { reads } = await manyBlobs(t, f);
  const respond = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const response = await respond(input, init);
    return String(input).includes("checkAccountStatus")
      ? Response.json({ ...(await response.json()), expectedBlobs: 10 })
      : response;
  });
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "UpstreamUnavailable",
    message: /could not check/,
  });
  assert.equal(reads.length, 10);
  f.state.calls.length = 0;
  await assertNothingAdmitted(f);
});

test("a drain stops at the first blob that cannot be copied, and neither check pins the source for each blob", async (t) => {
  const f = await adminFixture(t);
  const { cids, reads } = await manyBlobs(t, f);
  const { transact } = f.db;
  let transactions = 0;
  f.db.transact = (...args) => {
    transactions += 1;
    return transact.apply(f.db, args);
  };
  f.state.takenDownBlobs = new Set([cids[0], cids[29]]);
  const refusal = { error: "MigrationBlobsUnavailable", status: 409 };
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), refusal);
  assert.ok(reads.length < 20, `${reads.length} reads`);

  reads.length = 0;
  transactions = 0;
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    ...refusal,
    message: /2 taken down, 0 missing/,
  });
  assert.equal(reads.length, 30);
  assert.ok(transactions < 30, `${transactions} transactions`);
  f.state.calls.length = 0;
  await assertNothingAdmitted(f);
});

test("an account with too many bytes stays deactivated until the limit is raised, and then moves by itself", async (t) => {
  const f = await adminFixture(t);
  // Also when it equals the fixed limit of a list of blobs.
  f.config.migrationMaxBytes = 1_000_000;
  await f.reopen();
  const answer = globalThis.fetch;
  const limited = {
    targets: new Map([["https://pds1.example", ["127.0.0.1"]]]),
    ca: "fixture",
  };
  // The product's transport cuts the answer off, before the move counts it.
  t.mock.method(https, "request", (_url, _options, respond) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([Buffer.alloc(65)]);
      response.statusCode = 200;
      response.headers = {};
      respond(response);
    };
    return request;
  });
  let method = "getRepo";
  const cutOff = t.mock.method(globalThis, "fetch", (input, init) =>
    String(input).includes(`com.atproto.sync.${method}`)
      ? registryPdsFetch(input, init, limited, 64)
      : answer(input, init),
  );
  const raise =
    /stays deactivated\. Ask whoever runs this Entryway to raise migrationMaxBytes .* every node/;
  await assertStops(f, {}, "MigrationLimitExceeded", raise);
  // The list of blobs has a limit of its own, which nobody can raise.
  method = "listBlobs";
  await assertStops(f, {}, "OperationPending", /keeps trying/);
  assert.equal((await statusOf(f)).lastError, "Error");
  method = "getBlob";
  await assertStops(f, {}, "MigrationLimitExceeded", raise);
  cutOff.mock.restore();
  const stopped = movedView(f, {
    phase: "source-frozen",
    lastError: "MigrationLimitExceeded",
  });
  assert.deepEqual(await statusOf(f), stopped);
  assert.equal((await f.accounts.get(f.row.did)).status, "deactivated");
  assert.equal(await cancel(f), "kept");

  // The move's own count answers the same.
  f.config.migrationMaxBytes = 64;
  await f.reopen();
  await assertStops(f, {}, "MigrationLimitExceeded", raise);
  assert.deepEqual(await statusOf(f), stopped);

  delete f.config.migrationMaxBytes;
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.deepEqual(await statusOf(f), movedView(f));
});

test("a saved move that cannot go on says why and what to do", async (t) => {
  await t.test("the DID document changed", async (sub) => {
    const f = await adminFixture(sub);
    const { services } = f.getCurrent();
    const endpoint = "https://elsewhere.example";
    const authorize = async () =>
      f.setCurrent({
        ...f.getCurrent(),
        services: { atproto_pds: { ...services.atproto_pds, endpoint } },
      });
    await assertStops(
      f,
      { authorize },
      "IdentityChanged",
      /DID document changed.*Cancel it if it has not started/,
    );
    assert.equal(await cancel(f), "abandoned");
  });
  await t.test("the source is active after its freeze", async (sub) => {
    const f = await adminFixture(sub);
    f.state.failures.set("source-freeze-noop", true);
    await assertStops(
      f,
      {},
      "SourceChanged",
      /does not hold the account as the move left it.*reconciliation/,
    );
    assert.equal(await cancel(f), "kept");
  });
  await t.test("the destination holds the account", async (sub) => {
    const f = await adminFixture(sub);
    f.state.target.exists = true;
    await assertStops(
      f,
      {},
      "TargetAccountExists",
      /destination already holds this account.*has not started, cancel it/,
    );
    assert.equal(await cancel(f), "abandoned");
  });
  const ineligible =
    /can no longer accept this move\. If the move has not started, cancel it.*otherwise it needs operator reconciliation/;
  await t.test("the destination drains before the start", async (sub) => {
    const f = await adminFixture(sub, { drainAfterProbe: true });
    await assertStops(f, {}, "PdsLifecycleIneligible", ineligible);
    assert.equal(await cancel(f), "abandoned");
  });
  await t.test("a former host drains during the return", async (sub) => {
    const f = await adminFixture(sub);
    await f.migration.moveForAdmin(adminMove(f));
    f.state.failures.set("drain-return-probe", true);
    const back = { targetPdsId: "pds1", transferId: OTHER_TRANSFER };
    await assertStops(f, back, "PdsLifecycleIneligible", ineligible);
    // Signed and frozen, so the cancel that the first half names cannot work.
    assert.equal(await cancel(f, { transferId: OTHER_TRANSFER }), "kept");
    assert.equal((await f.accounts.get(f.row.did)).status, "deactivated");
  });
});

test("a move that the destination refuses at its admission has ended: its id is spent and there is nothing to cancel", async (t) => {
  const f = await adminFixture(t);
  const authorize = () =>
    f.registryLifecycle.transition("pds2", "drain", 1, 1, "drain");
  const ended = /The move has ended: start another one, with a new transfer id/;
  await assertStops(f, { authorize }, "PdsLifecycleIneligible", ended);
  assert.deepEqual(await statusOf(f), movedView(f, { phase: "refused" }));
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
  await f.registryLifecycle.transition("pds2", "enable", 1, 2, "enable");
  const before = await untouched(f);
  // Also when the destination accepts accounts again.
  await assertStops(f, {}, "PdsLifecycleIneligible", ended);
  assert.equal(await cancel(f), "kept");
  assert.equal(await untouched(f), before);
  await f.migration.moveForAdmin(adminMove(f, { transferId: OTHER_TRANSFER }));
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

test("a repeat while another worker holds the move is told to wait, not to authorize a recovery", async (t) => {
  const f = await adminFixture(t);
  f.state.failures.set("pds2/com.atproto.server.reserveSigningKey", true);
  await assertStops(f, {}, "OperationRecoveryRequired", /Authorize/);
  const saved = await f.db.get("migration:history", TRANSFER);
  const other = createOperationOwnership({
    store: createOperationOwnershipStore(f.db),
  });
  const taken = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holding = other.resumePending(
    f.row.did,
    saved.authorityOperationId,
    { kind: "managed-migration", request: { targetPdsId: "pds2" } },
    async () => {
      taken.resolve();
      await release.promise;
    },
  );
  await Promise.race([taken.promise, holding]);
  try {
    assert.ok(await f.accounts.ownership.pendingExternal(f.row.did));
    await assertStops(f, {}, "OperationPending", /Entryway keeps trying/);
    assert.equal(await cancel(f), "kept");
  } finally {
    release.resolve();
    await holding;
  }
  await assertStops(f, {}, "OperationRecoveryRequired", /Authorize/);
});

test("a move that has not started is cancelled once, with one record, and the account can move again", async (t) => {
  const f = await adminFixture(t);
  await stopUnstarted(f);
  assert.deepEqual(
    await statusOf(f),
    movedView(f, { phase: "authorized", lastError: "Error" }),
  );
  assert.equal(await cancel(f), "abandoned");
  assert.deepEqual(
    await statusOf(f),
    movedView(f, { phase: "refused", lastError: "Error", abandoned: true }),
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.deepEqual(
    (await f.db.read("pds_placement_reservations")).map(({ state }) => state),
    ["released"],
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal(f.state.source.active, true);

  // The same request again is the same cancel, not a second one.
  assert.equal(await cancel(f), "abandoned");
  const records = await audit(f);
  assert.deepEqual(
    records.filter(({ type }) => type === "admin-move-cancelled"),
    [cancelRecord(f)],
  );
  assert.equal(records.length, 2);

  // The spent id starts nothing; a new one does.
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "OperationConflict",
    status: 409,
  });
  await f.migration.moveForAdmin(adminMove(f, { transferId: OTHER_TRANSFER }));
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

test("a cancel whose record cannot be stored cancels nothing", async (t) => {
  const f = await adminFixture(t);
  await stopUnstarted(f);
  const before = await untouched(f);
  const { set } = f.db;
  t.mock.method(f.db, "set", (namespace, key, value) => {
    if (value?.type === "admin-move-cancelled")
      throw new Error("the record could not be stored");
    return set.call(f.db, namespace, key, value);
  });
  await assert.rejects(cancel(f), /could not be stored/);
  assert.equal(await untouched(f), before);
});

test("a move that started is kept as it is", async (t) => {
  const f = await adminFixture(t);
  f.state.failures.set("pds2/com.atproto.server.reserveSigningKey", true);
  await assert.rejects(f.migration.moveForAdmin(adminMove(f)), {
    error: "OperationRecoveryRequired",
    status: 409,
    message: /Authorize its recovery/,
  });
  const before = await untouched(f);
  assert.equal(await cancel(f), "kept");
  assert.equal(await untouched(f), before);
  await f.recover("retry-if-safe");
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(await cancel(f), "kept");
  assert.deepEqual(await statusOf(f), movedView(f));
  assert.deepEqual(await audit(f), [moveRecord(f)]);
});

test("the move of an owner or a drain is shown as theirs and neither resumed, answered nor cancelled", async (t) => {
  const starts = {
    owner: (f) => importAccountTo(f),
    "host-drain": (f) => f.migration.moveForDrain(drainMove(f)),
  };
  for (const [authorizedBy, start] of Object.entries(starts))
    await t.test(authorizedBy, async (sub) => {
      const f = await adminFixture(sub);
      const { getLastOp } = f.accounts.plcClient;
      f.accounts.plcClient.getLastOp = async () => {
        throw new Error("the directory went away");
      };
      await assert.rejects(start(f), /went away/);
      f.accounts.plcClient.getLastOp = getLastOp;
      const status = await statusOf(f);
      assert.equal(status.authorizedBy, authorizedBy);
      const before = await untouched(f);
      const { transferId } = status;
      for (const named of [
        { transferId },
        { transferId: OTHER_TRANSFER },
        { transferId, did: "did:plc:other" },
      ])
        await assert.rejects(cancel(f, named), {
          error: "OperationConflict",
          status: 409,
        });
      const refusedMove = () =>
        assert.rejects(f.migration.moveForAdmin(adminMove(f, { transferId })), {
          error: "OperationConflict",
          status: 409,
          message: "The transfer id names a different move",
        });
      await refusedMove();
      assert.equal(await untouched(f), before);
      // It could have been resumed, and its saved outcome could be answered.
      assert.equal((await f.migration.reconcile())[0].status, "complete");
      const completed = await untouched(f);
      await refusedMove();
      assert.equal(await untouched(f), completed);
    });
});

test("a move interrupted after the source was frozen is finished by reconciliation alone", async (t) => {
  const f = await adminFixture(t);
  const counter = countSigns(f);
  // A read of the frozen source, which leaves no uncertain write.
  const authorize = async () => f.state.failures.set(countRead[0], true);
  await assertStops(f, { authorize }, "OperationPending", /keeps trying/);
  assert.equal((await statusOf(f)).phase, "source-frozen");
  assert.equal((await f.accounts.get(f.row.did)).status, "deactivated");
  assert.equal(await cancel(f), "kept");

  await f.reopen();
  assert.deepEqual(
    (await f.migration.reconcile()).map(({ status }) => status),
    ["complete"],
  );
  assert.deepEqual(await statusOf(f), movedView(f));
  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.equal(counter.signs, 1);
  assert.equal(createAccountCalls(f), 1);
  assert.deepEqual(await audit(f), [moveRecord(f)]);
});

test("a PDS that names its failure as another worker's hold still needs a recovery", async (t) => {
  const f = await adminFixture(t);
  const answer = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) =>
    String(input).endsWith("com.atproto.server.reserveSigningKey")
      ? Response.json({ error: "OperationPending" }, { status: 409 })
      : answer(input, init),
  );
  await assertStops(f, {}, "OperationRecoveryRequired", /Authorize/);
});

test("a PDS cannot choose what an administrator is told about a stopped move", async (t) => {
  const names = [
    "IdentityChanged",
    "SourceChanged",
    "PdsLifecycleIneligible",
    "TargetAccountExists",
    "MigrationLimitExceeded",
    "PdsResponseTooLarge",
  ];
  const f = await adminFixture(t);
  const answer = globalThis.fetch;
  let reply;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const { pathname } = new URL(input);
    return pathname.endsWith(reply.method)
      ? reply.answer()
      : answer(input, init);
  });
  // The first is read as an XRPC answer, the others as content.
  const reads = [
    "com.atproto.server.checkAccountStatus",
    "com.atproto.sync.getRepo",
    "com.atproto.sync.listBlobs",
    "com.atproto.sync.getBlob",
  ];
  reply = { method: "com.atproto.sync.getRepo", answer: down };
  await assertStops(f, {}, "OperationPending", /keeps trying/);
  const told = async (name, shown, method, body) => {
    reply = { method, answer: () => new Response(body, { status: 500 }) };
    await t.test(name, async () => {
      await assertStops(f, {}, "OperationPending", /Entryway keeps trying/);
      assert.equal((await statusOf(f)).lastError, shown);
    });
  };
  for (const method of reads)
    for (const name of names) {
      const isExplained = name !== "PdsResponseTooLarge";
      await told(
        `${method}: ${name} as the error`,
        isExplained ? "UpstreamError" : name,
        method,
        JSON.stringify({ error: name, message: "Text" }),
      );
      await told(
        `${method}: ${name} as the message`,
        "Error",
        method,
        JSON.stringify({ error: "Error", message: name }),
      );
    }
  for (const error of [["IdentityChanged"], { toString: 1 }])
    await told(
      `an error that is no string: ${JSON.stringify(error)}`,
      "MoveFailed",
      "com.atproto.sync.getRepo",
      JSON.stringify({ error }),
    );
  const oversized = (method) => ({
    method,
    answer: () => new Response(Buffer.alloc(1_000_001)),
  });
  await t.test("a list of blobs over its fixed limit", async () => {
    reply = oversized("com.atproto.sync.listBlobs");
    await assertStops(f, {}, "OperationPending", /Entryway keeps trying/);
    assert.equal((await statusOf(f)).lastError, "UpstreamError");
  });
  await t.test("an answer to an upload over its fixed limit", async () => {
    reply = oversized("com.atproto.repo.uploadBlob");
    await assertStops(f, {}, "OperationRecoveryRequired", /Authorize/);
    assert.equal((await statusOf(f)).lastError, "UpstreamError");
  });
});

/** The authority of a PDS operator. `held` can change while a request runs, and
 * `asked` is called before each answer. */
function operatorOf(...hostIds) {
  const held = new Set(hostIds);
  const authorize = (ids, subject) => {
    authority.asked();
    if (!ids.every((id) => held.has(id))) throw outOfScope(subject);
  };
  const authority = {
    held,
    asked: () => {},
    actor: { did: "did:plc:operatoraaaaaaaaaaaaaaaa", role: "pds-operator" },
    authorizeChange: async (_change, _did, hostId) =>
      authorize([hostId], "account"),
    authorizeHosts: async (ids, subject) => authorize(ids, subject),
  };
  return authority;
}
const asOperator = (
  { actor, authorizeChange, authorizeHosts },
  overrides = {},
) => ({
  actor,
  hostScoped: true,
  authorizeChange,
  authorizeHosts,
  ...overrides,
});
const NOT_BOTH = {
  status: 403,
  error: "Forbidden",
  message: "You do not administer both PDSes of this move",
};
const NOT_YOURS = {
  status: 403,
  error: "Forbidden",
  message: "This account is not on a PDS you administer",
};

test("an operator moves an account only while holding both PDSes and the account's own", async (t) => {
  const f = await adminFixture(t, { thirdHost: true });
  for (const [hostIds, refusal] of [
    [["pds1"], NOT_BOTH],
    [["pds2"], NOT_YOURS],
    [["pds1", "pds3"], NOT_BOTH],
    [[], NOT_YOURS],
  ]) {
    await assert.rejects(
      f.migration.moveForAdmin(
        adminMove(f, asOperator(operatorOf(...hostIds))),
      ),
      refusal,
    );
    // Neither the account's PDS nor the directory was asked anything.
    await assertNothingAdmitted(f);
  }

  const { observeDeparture } = f.accounts;
  const operator = operatorOf("pds1", "pds2");
  const losses = [
    [() => operator.held.delete("pds2"), NOT_BOTH],
    [() => operator.held.delete("pds1"), NOT_YOURS],
    [
      () => f.db.set("accounts", f.row.did, { ...f.row, pdsId: "pds3" }),
      NOT_YOURS,
    ],
  ];
  for (const [lose, refusal] of losses) {
    // After the first check, and before the admission.
    f.accounts.observeDeparture = async (...args) => {
      await lose();
      return observeDeparture(...args);
    };
    await assert.rejects(
      f.migration.moveForAdmin(adminMove(f, asOperator(operator))),
      refusal,
    );
    await assertNothingAdmitted(f, sourceChecks);
    f.state.calls.length = 0;
    for (const hostId of ["pds1", "pds2"]) operator.held.add(hostId);
    await f.db.set("accounts", f.row.did, f.row);
  }

  // The last moment: inside the admission, before the record is stored.
  f.accounts.observeDeparture = observeDeparture;
  let asked = 0;
  operator.asked = () => (asked += 1);
  await f.migration.moveForAdmin(adminMove(f, asOperator(operator)));
  const [record] = await audit(f);
  assert.deepEqual(record, {
    ...moveRecord(f),
    actorDid: operator.actor.did,
    actorRole: "pds-operator",
  });

  // The account and both PDSes: before the checks that ask a PDS, under the
  // account's admission, and in the transaction that saves the move.
  assert.equal(asked, 6);
  const last = await adminFixture(t);
  let left = asked;
  const waning = operatorOf("pds1", "pds2");
  waning.asked = () => {
    if ((left -= 1) === 0) waning.held.delete("pds2");
  };
  await assert.rejects(
    last.migration.moveForAdmin(adminMove(last, asOperator(waning))),
    NOT_BOTH,
  );
  await assertNothingAdmitted(last, sourceChecks);
});

test("a move saved by an administrator is neither resumed, answered nor cancelled for an operator of one of its PDSes", async (t) => {
  const f = await adminFixture(t, { thirdHost: true });
  await stopUnstarted(f);
  const refused = async (operator, refusal) => {
    const before = await untouched(f);
    // Also when the request names a destination of the operator's own.
    for (const targetPdsId of ["pds1", "pds2", "pds3"])
      await assert.rejects(
        f.migration.moveForAdmin(
          adminMove(f, asOperator(operator, { targetPdsId })),
        ),
        refusal,
        targetPdsId,
      );
    await assert.rejects(cancel(f, asOperator(operator)), refusal);
    assert.equal(await untouched(f), before);
  };
  await refused(operatorOf("pds1"), NOT_BOTH);
  await refused(operatorOf("pds1", "pds3"), NOT_BOTH);
  await refused(operatorOf("pds2"), NOT_YOURS);

  // Lost between the first check and the transaction of the cancel.
  const before = await untouched(f);
  const waning = operatorOf("pds1", "pds2");
  let asked = 0;
  waning.asked = () => {
    if ((asked += 1) === 3) waning.held.delete("pds2");
  };
  await assert.rejects(cancel(f, asOperator(waning)), NOT_BOTH);
  assert.equal(await untouched(f), before);

  // Lost while the request waits for its turn on the account.
  const waiting = operatorOf("pds1", "pds2");
  asked = 0;
  waiting.asked = () => {
    if ((asked += 1) === 5) waiting.held.delete("pds2");
  };
  await assert.rejects(
    f.migration.moveForAdmin(adminMove(f, asOperator(waiting))),
    NOT_BOTH,
  );
  assert.equal(await untouched(f), before);

  // One who holds both resumes it, and gets the answer of a repeat.
  const operator = operatorOf("pds1", "pds2");
  const answer = await f.migration.moveForAdmin(
    adminMove(f, asOperator(operator)),
  );
  assert.equal(answer.phase, "complete");
  assert.deepEqual(
    await f.migration.moveForAdmin(adminMove(f, asOperator(operator))),
    answer,
  );
  assert.equal(await cancel(f, asOperator(operator)), "kept");
  // The account is on pds2 now.
  await refused(operatorOf("pds2"), NOT_BOTH);
  await refused(operatorOf("pds1"), NOT_YOURS);
});

test("an operator of both PDSes cancels a move that has not started, and the record names the operator", async (t) => {
  const f = await adminFixture(t);
  await stopUnstarted(f);
  const operator = operatorOf("pds1", "pds2");
  assert.equal(await cancel(f, asOperator(operator)), "abandoned");
  const [record] = (await audit(f)).filter(
    ({ type }) => type === "admin-move-cancelled",
  );
  assert.deepEqual(record, {
    ...cancelRecord(f),
    actorDid: operator.actor.did,
    actorRole: "pds-operator",
  });
});

test("a move that an operator started keeps the browser sign-in at both ends, also when the worker finishes it", async (t) => {
  for (const [who, authority, stays] of [
    ["an operator", asOperator(operatorOf("pds1", "pds2")), true],
    ["a fleet administrator", {}, false],
  ])
    await t.test(who, async (sub) => {
      const f = await adminFixture(sub);
      const credentials = await withCredentials(f);
      const { did } = f.row;
      const { email } = await f.accounts.get(did);
      await verifiedUser(f.db, "person", email);
      await f.accounts.storage.bindVerifiedIdentity({
        did,
        email,
        userId: "person",
      });
      const signIn = (id) =>
        browserSession(f.db, id, "person", Date.now(), Date.now() + 600_000);
      const sessions = async () =>
        (await f.db.read("session")).map(({ id }) => id).sort();
      await signIn("before");

      // Stops right after the source was frozen.
      const authorize = async () => f.state.failures.set(countRead[0], true);
      await assertStops(
        f,
        { ...authority, authorize },
        "OperationPending",
        /keeps trying/,
      );
      assert.equal((await statusOf(f)).phase, "source-frozen");
      assert.deepEqual(await sessions(), stays ? ["before"] : []);
      const { mainPassword, ...ended } = await credentials();
      assert.equal(mainPassword, true);
      assert.deepEqual(ended, { tokens: 0, sessions: 0, appPasswords: 0 });

      await signIn("between");
      f.state.failures.clear();
      assert.deepEqual(
        (await f.migration.reconcile()).map(({ status }) => status),
        ["complete"],
      );
      assert.deepEqual(await sessions(), stays ? ["before", "between"] : []);
    });
});

test("a host-scoped caller without its check starts and cancels no move", async (t) => {
  const f = await adminFixture(t);
  const before = await untouched(f);
  for (const caller of [
    { hostScoped: true },
    { actor: { ...administrator, role: "pds-operator" } },
    { authorizeHosts: async () => {} },
    // Without the check of the two hosts.
    { hostScoped: true, authorizeChange: async () => {} },
  ])
    for (const request of [
      f.migration.moveForAdmin(adminMove(f, caller)),
      cancel(f, caller),
    ])
      await assert.rejects(request, { status: 403, error: "Forbidden" });
  assert.equal(await untouched(f), before);
});

test("the status and the refusal of a stopped move repeat nothing that a PDS wrote", async (t) => {
  const f = await adminFixture(t);
  const secret = "text of the PDS";
  const answer = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    new URL(input).pathname.endsWith("com.atproto.sync.getRepo")
      ? Response.json({ error: secret, message: secret }, { status: 500 })
      : answer(input, init);
  try {
    await assert.rejects(f.migration.moveForAdmin(adminMove(f)), (error) => {
      assert.equal(error.error, "OperationPending");
      assert.ok(!error.message.includes(secret));
      return true;
    });
  } finally {
    globalThis.fetch = answer;
  }
  assert.equal(
    (await f.db.get("migration:history", TRANSFER)).lastError,
    secret,
  );
  assert.equal((await statusOf(f)).lastError, "MoveFailed");
});
