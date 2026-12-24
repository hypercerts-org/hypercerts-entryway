import assert from "node:assert/strict";
import { test } from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { fixture, alice } from "../../../tests/support/account-fixture.mjs";

import { createCustodyInventoryStorage } from "../../../dist/src/database/drizzle/migration-custody.js";

const handle = "renamed.entryway.atmosbox.test";
const operation = (f, did) => f.db.get("operations", `handle:${did}`);

function trackSigning(f) {
  const sign = f.accounts.plcSigner.signHandleUpdate.bind(f.accounts.plcSigner);
  const signed = [];
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    const result = await sign(...args);
    signed.push(structuredClone(result));
    return result;
  };
  return signed;
}

test("fresh handle change persists signed intent before publication and keeps both claims until callback acknowledgement", async (t) => {
  let f;
  const order = [];
  f = await fixture(t, async ({ method, body }) => {
    if (method !== "com.atproto.admin.updateAccountHandle") return;
    order.push("callback");
    assert.equal(body.handle, handle);
    assert.equal((await f.accounts.get(body.did)).handle, handle);
    assert.equal((await operation(f, body.did)).phase, "pds-pending");
    assert.equal(
      await f.accounts.storage.getHandleClaim(alice.handle),
      body.did,
    );
    assert.equal(await f.accounts.storage.getHandleClaim(handle), body.did);
  });
  const row = await f.accounts.create(alice);
  const signed = trackSigning(f);
  const send = f.accounts.plcClient.sendOperation;
  f.accounts.plcClient.sendOperation = async (did, op) => {
    order.push("publish");
    const saved = await operation(f, did);
    assert.equal(saved.phase, "plc-pending");
    assert.deepEqual(saved.plcOp, op);
    assert.equal(saved.plcOpCid, String(await cidForCbor(op)));
    assert.ok(saved.authorityOperationId);
    assert.equal((await f.accounts.get(did)).handle, alice.handle);
    await send(did, op);
  };
  await f.accounts.updateHandle(row.did, handle);
  assert.deepEqual(order, ["publish", "callback"]);
  assert.equal(signed.length, 1);
  const saved = await operation(f, row.did);
  assert.deepEqual(saved.plcOp, signed[0]);
  assert.equal(saved.phase, "complete");
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), null);
  assert.equal(await f.accounts.storage.getHandleClaim(handle), row.did);
});

test("same-handle no-op neither signs nor publishes nor calls the PDS", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const signed = trackSigning(f);
  const before = f.calls.length;
  f.accounts.plcClient.sendOperation = async () =>
    assert.fail("unexpected publication");
  await f.accounts.updateHandle(row.did, alice.handle);
  assert.equal(signed.length, 0);
  assert.equal(f.calls.length, before);
  assert.equal(await operation(f, row.did), null);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), row.did);
});

test("same-handle pds-pending recovery preserves signed identity and releases the prior claim only after acknowledgement", async (t) => {
  let fail = true;
  const f = await fixture(t, ({ method }) => {
    if (fail && method === "com.atproto.admin.updateAccountHandle")
      return { status: 503, body: { error: "Unavailable" } };
  });
  const row = await f.accounts.create(alice);
  const signed = trackSigning(f);
  let publications = 0;
  const send = f.accounts.plcClient.sendOperation;
  f.accounts.plcClient.sendOperation = async (...args) => {
    publications++;
    await send(...args);
  };
  await assert.rejects(f.accounts.updateHandle(row.did, handle));
  const pending = await operation(f, row.did);
  assert.equal(pending.phase, "pds-pending");
  assert.equal((await f.accounts.get(row.did)).handle, handle);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), row.did);
  await assert.rejects(
    f.accounts.updateHandle(row.did, "another.entryway.atmosbox.test"),
    { error: "OperationPending" },
  );
  assert.deepEqual(await operation(f, row.did), pending);
  fail = false;
  await f.recover(row.did);
  await f.accounts.updateHandle(row.did, handle);
  const complete = await operation(f, row.did);
  assert.equal(complete.phase, "complete");
  assert.deepEqual(complete.plcOp, pending.plcOp);
  assert.equal(complete.plcOpCid, pending.plcOpCid);
  assert.equal(complete.authorityOperationId, pending.authorityOperationId);
  assert.equal(signed.length, 1);
  assert.equal(publications, 1);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), null);
});

test("deleted accounts and pending migrations reject before signing or handle reservation", async (t) => {
  for (const blocked of ["deleted", "migration"]) {
    await t.test(blocked, async (t) => {
      const f = await fixture(t);
      const row = await f.accounts.create(alice);
      if (blocked === "deleted") await f.accounts.deleteAccount(row.did);
      else
        await f.db.set("migration:operations", `migrate:${row.did}`, {
          phase: "prepared",
        });
      const signed = trackSigning(f);
      const before = f.calls.length;
      await assert.rejects(f.accounts.updateHandle(row.did, handle), {
        error:
          blocked === "deleted" ? "AccountUnavailable" : "MigrationPending",
      });
      assert.equal(signed.length, 0);
      assert.equal(f.calls.length, before);
      assert.equal(await operation(f, row.did), null);
      assert.equal(await f.accounts.storage.getHandleClaim(handle), null);
    });
  }
});

test("interruption after signed persistence resumes the saved operation without signing again", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const signed = trackSigning(f);
  const sign = f.accounts.plcSigner.signHandleUpdate;
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    await sign(...args);
    throw Error("Fixture interruption after signed commit");
  };
  let publications = 0;
  const send = f.accounts.plcClient.sendOperation;
  f.accounts.plcClient.sendOperation = async (did, op) => {
    publications++;
    assert.deepEqual(op, saved.plcOp);
    await send(did, op);
  };
  await assert.rejects(
    f.accounts.updateHandle(row.did, handle),
    /after signed commit/,
  );
  const saved = await operation(f, row.did);
  assert.equal(saved.phase, "plc-pending");
  assert.equal(publications, 0);
  assert.equal(await f.accounts.ownership.pendingExternal(row.did), null);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), row.did);
  f.accounts.plcSigner.signHandleUpdate = async () =>
    assert.fail("resume must not sign");
  await f.accounts.updateHandle(row.did, handle);
  assert.equal(signed.length, 1);
  assert.equal(publications, 1);
  assert.equal(
    (await operation(f, row.did)).authorityOperationId,
    saved.authorityOperationId,
  );
});

for (const outcome of ["unapplied", "applied", "diverged"]) {
  test(`uncertain publication observes ${outcome} before allowing recovery`, async (t) => {
    const f = await fixture(t);
    const row = await f.accounts.create(alice);
    const signed = trackSigning(f);
    const send = f.accounts.plcClient.sendOperation;
    let publications = 0;
    f.accounts.plcClient.sendOperation = async (did, op) => {
      publications++;
      if (outcome === "applied") await send(did, op);
      throw Error("Fixture lost publication response");
    };
    await assert.rejects(
      f.accounts.updateHandle(row.did, handle),
      /lost publication response/,
    );
    const saved = await operation(f, row.did);
    assert.equal(saved.phase, "plc-pending");
    assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
    assert.equal(
      await f.accounts.storage.getHandleClaim(alice.handle),
      row.did,
    );
    assert.equal(await f.accounts.storage.getHandleClaim(handle), row.did);
    const attempt = await f.accounts.ownership.pendingExternal(row.did);
    await assert.rejects(f.accounts.updateHandle(row.did, handle), {
      code: "OperationRecoveryRequired",
    });
    assert.equal(publications, 1);
    if (outcome === "diverged") {
      const foreign = await f.accounts.plcSigner.signHandleUpdate(
        f.plcHeads.get(row.did),
        "foreign.entryway.atmosbox.test",
        async () => {},
      );
      f.plcHeads.set(row.did, foreign);
    }
    f.accounts.plcSigner.signHandleUpdate = async () =>
      assert.fail("recovery must not sign");
    f.accounts.plcClient.sendOperation = async (did, op) => {
      publications++;
      assert.deepEqual(op, saved.plcOp);
      await send(did, op);
    };
    await f.recover(row.did);
    if (outcome === "diverged") {
      await assert.rejects(f.accounts.updateHandle(row.did, handle), {
        code: "OperationRecoveryRequired",
      });
      assert.deepEqual(await operation(f, row.did), saved);
      assert.equal(
        (await f.accounts.ownership.pendingExternal(row.did)).id,
        attempt.id,
      );
      assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
      assert.equal(
        await f.accounts.storage.getHandleClaim(alice.handle),
        row.did,
      );
      assert.equal(publications, 1);
    } else {
      await f.accounts.updateHandle(row.did, handle);
      const complete = await operation(f, row.did);
      assert.equal(complete.phase, "complete");
      assert.deepEqual(complete.plcOp, saved.plcOp);
      assert.equal(complete.plcOpCid, saved.plcOpCid);
      assert.equal(complete.authorityOperationId, saved.authorityOperationId);
      assert.equal(publications, outcome === "applied" ? 1 : 2);
      assert.equal(signed.length, 1);
      assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), null);
    }
  });
}

test("directory 412 rejection leaves handle change pending until recovery", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  let publications = 0;
  f.accounts.plcClient.sendOperation = async () => {
    publications++;
    throw new plc.PlcClientError(
      412,
      { message: "DID not registered" },
      "Request failed with status code 412",
    );
  };
  await assert.rejects(f.accounts.updateHandle(row.did, handle), {
    status: 412,
  });
  const saved = await operation(f, row.did);
  assert.equal(saved.phase, "plc-pending");
  assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), row.did);
  assert.equal(await f.accounts.storage.getHandleClaim(handle), row.did);
  assert.ok(await f.accounts.ownership.pendingExternal(row.did));
  await assert.rejects(f.accounts.updateHandle(row.did, handle), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(publications, 1);
});

for (const callbackFails of [false, true]) {
  test(`acknowledged publication defers unavailable custody evidence with callback failure ${callbackFails}`, async (t) => {
    let fail = callbackFails;
    const f = await fixture(t, ({ method }) => {
      if (fail && method === "com.atproto.admin.updateAccountHandle")
        return { status: 503, body: { error: "Unavailable" } };
    });
    const row = await f.accounts.create(alice);
    const audit = f.accounts.plcClient.getAuditableLog;
    const send = f.accounts.plcClient.sendOperation;
    const signed = trackSigning(f);
    let publications = 0;
    f.accounts.plcClient.sendOperation = async (...args) => {
      publications++;
      await send(...args);
      f.accounts.plcClient.getAuditableLog = async () => {
        throw Object.assign(new Error("Directory unavailable"), {
          status: 503,
        });
      };
    };
    if (callbackFails)
      await assert.rejects(f.accounts.updateHandle(row.did, handle));
    else await f.accounts.updateHandle(row.did, handle);
    const pending = await operation(f, row.did);
    assert.equal(pending.phase, callbackFails ? "pds-pending" : "complete");
    assert.equal((await f.accounts.get(row.did)).handle, handle);
    assert.deepEqual(await f.db.get("custody:refresh-pending", row.did), {
      operationId: pending.authorityOperationId,
      error: "CustodyEvidenceUnavailable",
    });
    fail = false;
    if (callbackFails) await f.recover(row.did);
    await f.accounts.updateHandle(row.did, handle);
    assert.equal(f.remote.get(row.did).handle, handle);
    assert.equal((await operation(f, row.did)).phase, "complete");
    assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), null);
    f.accounts.plcClient.getAuditableLog = audit;
    await f.accounts.reconcile();
    assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
    assert.equal(publications, 1);
    assert.equal(signed.length, 1);
  });
}

const ownDomain = "mine.own-domain.test";
/** The reference PDS's check of a domain handle: it compares the DID document
 * last. `state.down` makes the callback after publication fail once. */
const pdsComparesDocument =
  (state) =>
  ({ method, body }) => {
    if (method !== "com.atproto.admin.updateAccountHandle") return;
    const named = state.f.plcHeads.get(body.did).alsoKnownAs[0];
    if (named !== `at://${ownDomain}`)
      return {
        status: 400,
        body: {
          error: "InvalidRequest",
          message: "Handle does not match DID doc",
        },
      };
    if (state.down) {
      state.down = false;
      return { status: 503, body: { error: "Unavailable" } };
    }
  };

test("a signed change finishes although its domain has stopped answering", async (t) => {
  const state = { down: true };
  const f = (state.f = await fixture(t, pdsComparesDocument(state)));
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  const signed = trackSigning(f);
  await assert.rejects(f.accounts.updateHandle(row.did, ownDomain));
  assert.equal((await operation(f, row.did)).phase, "pds-pending");

  f.domains.records.delete(ownDomain);
  await f.recover(row.did);
  assert.equal((await f.accounts.reconcile())[0].status, "complete");
  assert.equal((await f.accounts.get(row.did)).handle, ownDomain);
  assert.equal(signed.length, 1);
  assert.deepEqual(f.domains.lookups, [ownDomain]);
});

test("a signed own-domain change interrupted before publication resumes without a second proof", async (t) => {
  const state = { down: false };
  const f = (state.f = await fixture(t, pdsComparesDocument(state)));
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  const signed = trackSigning(f);
  const sign = f.accounts.plcSigner.signHandleUpdate;
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    await sign(...args);
    throw Error("Fixture interruption after signed commit");
  };
  await assert.rejects(
    f.accounts.updateHandle(row.did, ownDomain),
    /after signed commit/,
  );
  assert.equal((await operation(f, row.did)).phase, "plc-pending");

  // The domain no longer answers, and the resumed change must not need it.
  f.domains.records.delete(ownDomain);
  f.accounts.plcSigner.signHandleUpdate = async () =>
    assert.fail("resume must not sign");
  await f.accounts.updateHandle(row.did, ownDomain);
  assert.equal((await operation(f, row.did)).phase, "complete");
  assert.equal((await f.accounts.get(row.did)).handle, ownDomain);
  assert.equal(signed.length, 1);
  assert.deepEqual(f.domains.lookups, [ownDomain]);
});

test("a change the PDS already applied is finished by reconciliation after the callback fails to start", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  // The user publishes the handle in the DID document themselves.
  const key = await Secp256k1Keypair.import(f.config.plcRotationKeyHex);
  await f.accounts.plcClient.sendOperation(
    row.did,
    await plc.updateHandleOp(f.plcHeads.get(row.did), key, ownDomain),
  );
  const published = f.plcHeads.get(row.did);
  // The host is unavailable before the callback's attempt is recorded.
  const dispatch = f.accounts.ownership.dispatch;
  let stopped = false;
  f.accounts.ownership.dispatch = async (...args) => {
    if (!stopped && args[0].step === "com.atproto.admin.updateAccountHandle") {
      stopped = true;
      throw new Error("Host unavailable before the attempt");
    }
    return dispatch(...args);
  };
  const signed = trackSigning(f);
  await assert.rejects(
    f.accounts.updateHandle(row.did, ownDomain),
    /before the attempt/,
  );
  assert.equal((await operation(f, row.did)).phase, "pds-pending");

  assert.equal((await f.accounts.reconcile())[0].status, "complete");
  assert.equal((await operation(f, row.did)).phase, "complete");
  assert.equal(f.remote.get(row.did).handle, ownDomain);
  assert.equal(f.plcHeads.get(row.did), published);
  assert.equal(signed.length, 0);
});

test("an interrupted PDS write when the DID document already names the domain stays pending and recovers without re-proving", async (t) => {
  let loseResponse = true;
  let f;
  f = await fixture(t, ({ method, body }) => {
    if (method === "com.atproto.admin.updateAccountHandle" && loseResponse) {
      loseResponse = false;
      // The PDS applied the handle before the response was lost.
      f.remote.get(body.did).handle = body.handle;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  const key = await Secp256k1Keypair.import(f.config.plcRotationKeyHex);
  await f.accounts.plcClient.sendOperation(
    row.did,
    await plc.updateHandleOp(f.plcHeads.get(row.did), key, ownDomain),
  );
  const signed = trackSigning(f);
  await assert.rejects(f.accounts.updateHandle(row.did, ownDomain));

  // Entryway saved durable pending state before sending the PDS update.
  assert.equal((await operation(f, row.did)).phase, "pds-pending");
  assert.ok(await f.accounts.ownership.pendingExternal(row.did));
  assert.equal((await f.accounts.get(row.did)).handle, ownDomain);

  // Even after the domain stops answering, recovery observes the PDS and finishes.
  f.domains.records.delete(ownDomain);
  await f.recover(row.did);
  assert.equal((await f.accounts.reconcile())[0].status, "complete");
  assert.equal((await operation(f, row.did)).phase, "complete");
  assert.equal(f.remote.get(row.did).handle, ownDomain);
  assert.equal(await f.accounts.storage.getHandleClaim(alice.handle), null);
  assert.equal(signed.length, 0);
  assert.deepEqual(f.domains.lookups, [ownDomain]);
});

test("lease loss during own-domain lookup aborts before probing the PDS", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  const before = f.calls.length;
  const assertActive = f.accounts.ownership.assertActive;
  let checkedAfterLookup = false;
  f.accounts.ownership.assertActive = async () => {
    if (f.domains.lookups.includes(ownDomain)) {
      checkedAfterLookup = true;
      throw Object.assign(new Error("Lease lost"), {
        code: "OperationLeaseLost",
      });
    }
    return assertActive();
  };
  await assert.rejects(f.accounts.updateHandle(row.did, ownDomain), {
    code: "OperationLeaseLost",
  });
  assert.equal(checkedAfterLookup, true);
  assert.equal(f.calls.length, before);
});

test("a change stopped before signing leaves no claim even when nothing can release one", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  f.accounts.storage.releaseHandle = async () => {
    throw Error("Release unavailable");
  };
  f.accounts.plcSigner.signHandleUpdate = async () => {
    throw Error("Signing stopped");
  };
  await assert.rejects(
    f.accounts.updateHandle(row.did, handle),
    /Signing stopped/,
  );
  assert.equal(await f.accounts.storage.getHandleClaim(handle), null);
});

test("unavailable custody evidence before publication remains fatal and releases the requested handle", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const signed = trackSigning(f);
  const before = f.calls.length;
  f.accounts.plcClient.getAuditableLog = async () => {
    throw Object.assign(new Error("Directory unavailable"), { status: 503 });
  };
  f.accounts.plcClient.sendOperation = async () =>
    assert.fail("must not publish");
  await assert.rejects(f.accounts.updateHandle(row.did, handle), {
    code: "CustodyEvidenceUnavailable",
  });
  assert.equal(signed.length, 0);
  assert.equal(f.calls.length, before);
  assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
  assert.equal(await operation(f, row.did), null);
  assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
  assert.equal(await f.accounts.storage.getHandleClaim(handle), null);
});

for (const failure of [
  { code: "CustodyConflict" },
  { code: "OperationLeaseLost" },
  new Error("Unexpected observation failure"),
  null,
  "CustodyEvidenceUnavailable",
]) {
  test(`post-publication observation failure stays fatal: ${failure?.code ?? String(failure)}`, async (t) => {
    const f = await fixture(t);
    const row = await f.accounts.create(alice);
    const before = f.calls.length;
    const send = f.accounts.plcClient.sendOperation;
    f.accounts.plcClient.sendOperation = async (...args) => {
      await send(...args);
      f.accounts.plcClient.getAuditableLog = async () => {
        throw failure;
      };
    };
    await assert.rejects(
      f.accounts.updateHandle(row.did, handle),
      (error) => error === failure,
    );
    assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
    assert.equal(f.calls.length, before);
    assert.equal((await operation(f, row.did)).phase, "plc-pending");
    assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
  });
}

for (const boundary of ["marker", "journal"]) {
  test(`deferred custody marker and local handle roll back together on ${boundary} failure`, async (t) => {
    const f = await fixture(t);
    const row = await f.accounts.create(alice);
    const send = f.accounts.plcClient.sendOperation;
    const set = f.db.set.bind(f.db);
    const before = f.calls.length;
    let publications = 0;
    f.accounts.plcClient.sendOperation = async (...args) => {
      publications++;
      await send(...args);
      f.accounts.plcClient.getAuditableLog = async () => {
        throw Object.assign(new Error("Directory unavailable"), {
          status: 503,
        });
      };
    };
    f.db.set = async (ns, key, value, ...args) => {
      const result = await set(ns, key, value, ...args);
      if (
        (boundary === "marker" && ns === "custody:refresh-pending") ||
        (boundary === "journal" &&
          ns === "operations" &&
          value.phase === "pds-pending")
      )
        throw Error("Fixture local commit failure");
      return result;
    };
    await assert.rejects(
      f.accounts.updateHandle(row.did, handle),
      /Fixture local commit failure/,
    );
    assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
    assert.equal((await operation(f, row.did)).phase, "plc-pending");
    assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
    assert.equal(f.calls.length, before);
    f.db.set = set;
    await f.accounts.updateHandle(row.did, handle);
    assert.equal((await operation(f, row.did)).phase, "complete");
    assert.equal(f.remote.get(row.did).handle, handle);
    assert.ok(await f.db.get("custody:refresh-pending", row.did));
    assert.equal(publications, 1);
  });
}

for (const boundary of ["history", "journal", "checkpoint"]) {
  test(`signed-intent transaction rolls back history and journal on ${boundary} failure`, async (t) => {
    const f = await fixture(t);
    const row = await f.accounts.create(alice);
    const custody = createCustodyInventoryStorage(f.db);
    const before = await custody.getHistory(row.did);
    const insert = f.db.insert.bind(f.db);
    const set = f.db.set.bind(f.db);
    const checkpoint = f.accounts.ownership.checkpoint.bind(
      f.accounts.ownership,
    );
    f.db.insert = async (table, ...args) => {
      if (
        boundary === "history" &&
        table === "custody_history" &&
        args[0].kind === "signed"
      )
        throw Error("Fixture transaction failure");
      return insert(table, ...args);
    };
    f.db.set = async (ns, key, value, ...args) => {
      if (boundary === "journal" && ns === "operations" && value.plcOp)
        throw Error("Fixture transaction failure");
      return set(ns, key, value, ...args);
    };
    f.accounts.ownership.checkpoint = async (phase, ...args) => {
      if (boundary === "checkpoint" && phase === "handle-signed") {
        await checkpoint(phase, ...args);
        throw Error("Fixture transaction failure");
      }
      return checkpoint(phase, ...args);
    };
    f.accounts.plcClient.sendOperation = async () =>
      assert.fail("uncommitted signature must not publish");
    await assert.rejects(
      f.accounts.updateHandle(row.did, handle),
      /Fixture transaction failure/,
    );
    // The pre-sign directory observation commits separately; only signing
    // authorization belongs to the failed intent transaction.
    const after = await custody.getHistory(row.did);
    assert.deepEqual(
      after.filter((event) => event.kind === "signed"),
      before.filter((event) => event.kind === "signed"),
    );
    assert.ok(after.every((event) => event.cid === before[0].cid));
    assert.equal(await operation(f, row.did), null);
    assert.equal(await f.accounts.ownership.pendingExternal(row.did), null);
    assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
    assert.equal(
      await f.accounts.storage.getHandleClaim(alice.handle),
      row.did,
    );
    f.db.insert = insert;
    f.db.set = set;
    f.accounts.ownership.checkpoint = checkpoint;
    f.accounts.plcClient.sendOperation = async () => {};
    await f.accounts.updateHandle(row.did, handle);
    assert.equal((await operation(f, row.did)).phase, "complete");
    assert.equal(
      (await custody.getHistory(row.did)).filter((x) => x.kind === "signed")
        .length,
      before.filter((x) => x.kind === "signed").length + 1,
    );
  });
}

const ADMINISTRATOR = { did: "did:plc:administrator", role: "fleet-admin" };
/** An administrator's request that is refused at the `refusal`-th time it is
 * authorized. Each time leaves a mark on the transaction it is asked in. */
function administrator(f, refusal = Infinity) {
  const asked = { times: 0 };
  return {
    asked,
    admin: {
      actor: ADMINISTRATOR,
      authorize: async () => {
        asked.times += 1;
        await f.db.set("test:authorized", asked.times, true);
        if (asked.times === refusal) throw new Error("not allowed any more");
      },
    },
  };
}
const recordsOf = async (f) =>
  (await f.db.list("security:events")).map(({ value: { at, ...event } }) => {
    assert.ok(at instanceof Date);
    return event;
  });
const signedEvents = async (f, did) =>
  (await createCustodyInventoryStorage(f.db).getHistory(did)).filter(
    ({ kind }) => kind === "signed",
  );

/** Refuses the change at each time it is authorized until it goes through, and
 * checks that a refusal leaves nothing behind. Answers with the refusals. */
async function refuseEachTime(f, row, requested) {
  let publications = 0;
  const send = f.accounts.plcClient.sendOperation;
  f.accounts.plcClient.sendOperation = async (...args) => {
    publications++;
    await send(...args);
  };
  const released = trackSigning(f);
  const before = (await signedEvents(f, row.did)).length;
  for (let refusal = 1; ; refusal += 1) {
    const { asked, admin } = administrator(f, refusal);
    let refused = false;
    await f.accounts
      .updateHandle(row.did, requested, { admin })
      .catch((error) => {
        assert.match(error.message, /not allowed any more/);
        refused = true;
      });
    if (!refused) {
      assert.equal(asked.times, refusal - 1);
      return { refusals: refusal - 1, publications, released };
    }
    assert.equal(released.length, 0);
    assert.equal(publications, 0);
    assert.equal((await signedEvents(f, row.did)).length, before);
    assert.equal(await operation(f, row.did), null);
    assert.equal(await f.accounts.storage.getHandleClaim(requested), null);
    assert.equal((await f.accounts.get(row.did)).handle, alice.handle);
    assert.deepEqual(await recordsOf(f), []);
    // The last time is in the transaction that makes the change.
    const isLast = (await f.db.get("test:authorized", refusal)) === null;
    await f.db.delete("test:authorized", refusal);
    assert.equal(isLast, refusal === 3);
  }
}
const recordOf = (did, op) => ({
  type: "admin-handle-change",
  did,
  actorDid: ADMINISTRATOR.did,
  actorRole: ADMINISTRATOR.role,
  operationId: op.authorityOperationId,
  previousHandle: alice.handle,
  handle: op.handle,
});

test("an administrator who loses the right before the signed change is saved leaves nothing signed, published, reserved or recorded", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const { refusals, publications, released } = await refuseEachTime(
    f,
    row,
    handle,
  );
  assert.equal(refusals, 3);
  assert.equal(publications, 1);
  assert.equal(released.length, 1);
  assert.equal((await f.accounts.get(row.did)).handle, handle);
  assert.equal(f.remote.get(row.did).handle, handle);
  assert.deepEqual(await recordsOf(f), [
    recordOf(row.did, await operation(f, row.did)),
  ]);
});

test("a change that needs no signature is authorized where Entryway saves it", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  f.domains.records.set(ownDomain, row.did);
  const key = await Secp256k1Keypair.import(f.config.plcRotationKeyHex);
  await f.accounts.plcClient.sendOperation(
    row.did,
    await plc.updateHandleOp(f.plcHeads.get(row.did), key, ownDomain),
  );
  const { refusals, publications, released } = await refuseEachTime(
    f,
    row,
    ownDomain,
  );
  assert.equal(refusals, 3);
  assert.deepEqual([publications, released], [0, []]);
  assert.equal((await f.accounts.get(row.did)).handle, ownDomain);
  assert.deepEqual(await recordsOf(f), [
    recordOf(row.did, await operation(f, row.did)),
  ]);
});

test("an administrator's change that stops after it is saved says so, and the worker finishes it under one record", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const { admin } = administrator(f);
  const sign = f.accounts.plcSigner.signHandleUpdate.bind(f.accounts.plcSigner);
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    await sign(...args);
    throw Error("Fixture interruption after signed commit");
  };
  await assert.rejects(f.accounts.updateHandle(row.did, handle, { admin }), {
    status: 409,
    error: "OperationPending",
    message: /^The change is saved but not finished/,
  });
  assert.equal((await operation(f, row.did)).phase, "plc-pending");
  assert.equal((await f.accounts.reconcile())[0].status, "complete");
  assert.equal((await f.accounts.get(row.did)).handle, handle);
  // A repeat has nothing left to do.
  await f.accounts.updateHandle(row.did, handle, { admin });
  assert.deepEqual(await recordsOf(f), [
    recordOf(row.did, await operation(f, row.did)),
  ]);
});

test("a change that its user began and an administrator repeats is recorded once", async (t) => {
  const f = await fixture(t);
  const row = await f.accounts.create(alice);
  const send = f.accounts.plcClient.sendOperation;
  f.accounts.plcClient.sendOperation = async () => {
    throw Error("Fixture lost publication response");
  };
  await assert.rejects(f.accounts.updateHandle(row.did, handle));
  assert.deepEqual(await recordsOf(f), []);
  f.accounts.plcClient.sendOperation = send;
  await f.recover(row.did);
  const { admin } = administrator(f);
  await f.accounts.updateHandle(row.did, handle, { admin });
  await f.accounts.updateHandle(row.did, handle, { admin });
  assert.deepEqual(await recordsOf(f), [
    recordOf(row.did, await operation(f, row.did)),
  ]);
});
