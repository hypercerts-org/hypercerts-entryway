import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import {
  asSession,
  bearer,
  createProtocolWorld,
  password,
  tokenIn,
} from "../support/protocol-world.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

// An operator deletes an account at Entryway and the PDS follows. The method's
// lexicon conformance is `protocol-lexicons.test.mjs`.

const METHOD = "com.atproto.admin.deleteAccount";
const RECONCILE = "org.hypercerts.entryway.admin.reconcile";

let world;
let counter = 0;
before(async () => {
  world = await createProtocolWorld();
});
after(async () => {
  await world?.close();
});

const newAccount = () => world.signUp(`leaver${(counter += 1)}`);
const remove = (did, options) =>
  world.refused(METHOD, { ...world.asAdmin(), body: { did }, ...options });
const stockHas = (did) => world.stock.accounts.has(did);
const auditOf = async (did) =>
  (await world.db.list("security:events"))
    .map(({ value }) => value)
    .filter((event) => event.type === "admin-delete" && event.did === did);
const attemptsOf = async (did) => {
  const journal = await world.db.get("operations", `delete:${did}`);
  return (await world.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.operation_id === journal.authorityOperationId,
  );
};
const operationCount = async () =>
  (await world.db.read("authority_operations")).length;
const post = (path, body) =>
  world.request(path, {
    method: "POST",
    headers: { ...world.asAdmin(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const recover = async (did, action) => {
  const status = JSON.parse(
    (await post("/_operations/status", { resource: did })).text,
  );
  assert.equal(status.status, "recovery-required");
  const { operationId, externalAttemptId, executionAttemptId, target } =
    status.attempt;
  const approved = await post("/_operations/recovery", {
    operationId,
    externalAttemptId,
    executionAttemptId,
    target,
    action,
    dispatcherIsolationReference: "test/isolated",
    upstreamDrainReference: "test/drained",
  });
  assert.equal(approved.status, 200, approved.text);
};
const reconcile = async () =>
  (await world.succeeds(RECONCILE, { ...world.asAdmin(), body: {} })).results;
const scheduleDeletion = async (account, deleteAfter) => {
  await world.succeeds("com.atproto.server.deactivateAccount", {
    ...asSession(account),
    body: {},
  });
  const where = eq(world.db.tables.accounts.did, account.did);
  const [row] = await world.db.read("accounts", { where, limit: 1 });
  await world.db.update(
    "accounts",
    { data: JSON.stringify({ ...JSON.parse(row.data), deleteAfter }) },
    where,
  );
};
const basic = (secret) =>
  `Basic ${Buffer.from(`admin:${secret}`).toString("base64")}`;

test("only Entryway's operator credential deletes an account", async () => {
  const account = await newAccount();
  const credentials = [
    {},
    { authorization: basic(world.hosts[0].adminPassword) },
    asSession(account),
    {
      authorization: bearer(await world.serviceToken(account.did, METHOD)),
    },
  ];
  for (const headers of credentials)
    assert.deepEqual(
      await world.refused(METHOD, { ...headers, body: { did: account.did } }),
      {
        status: 401,
        error: "AuthRequired",
      },
    );
  assert.ok(stockHas(account.did));
  await world.succeeds("com.atproto.server.getSession", asSession(account));
  assert.deepEqual(await remove("not a did"), {
    status: 400,
    error: "InvalidRequest",
  });
});

test("one call deletes the account at both servers", async () => {
  const account = await newAccount();
  const bystander = await newAccount();
  const operations = world.directory.get(account.did).length;
  const mails = world.mails.length;
  assert.deepEqual(
    await world.succeeds(METHOD, {
      ...world.asAdmin(),
      body: { did: account.did },
    }),
    {},
  );
  assert.equal(stockHas(account.did), false);
  assert.ok(stockHas(bystander.did));
  assert.equal(
    (await world.call("com.atproto.server.getSession", asSession(account)))
      .status,
    401,
  );
  assert.equal(
    (
      await world.call("com.atproto.server.createSession", {
        body: { identifier: account.email, password },
      })
    ).status,
    403,
  );
  assert.deepEqual(
    await world.refused("com.atproto.identity.resolveHandle", {
      query: { handle: account.handle },
    }),
    { status: 400, error: "HandleNotFound" },
  );
  assert.equal(world.directory.get(account.did).length, operations);
  await world.mail.retryPending();
  assert.equal(world.mails.length, mails);
  const [record, ...extra] = await auditOf(account.did);
  assert.equal(extra.length, 0);
  const [attempt, ...more] = await attemptsOf(account.did);
  assert.equal(more.length, 0);
  assert.equal(record.operationId, attempt.operation_id);
  // The shared password names no person; the deleted account is not the actor.
  assert.equal(record.actorDid, null);
  assert.equal(record.actorRole, "fleet-admin");

  assert.deepEqual(await remove(account.did), {
    status: 200,
    error: undefined,
  });
  assert.equal((await auditOf(account.did)).length, 1);
  assert.equal((await attemptsOf(account.did)).length, 1);
});

test("a takedown or a scheduled deletion does not stop the operator", async () => {
  const account = await newAccount();
  await scheduleDeletion(
    account,
    new Date(Date.now() + 86_400_000).toISOString(),
  );
  world.stock.failNext("com.atproto.admin.updateSubjectStatus");
  assert.deepEqual(
    await world.refused("com.atproto.admin.updateSubjectStatus", {
      ...world.asAdmin(),
      body: {
        subject: { $type: "com.atproto.admin.defs#repoRef", did: account.did },
        takedown: { applied: true, ref: "case-1" },
      },
    }),
    { status: 503, error: "PdsTakedownPending" },
  );
  assert.equal((await remove(account.did)).status, 200);
  assert.equal(stockHas(account.did), false);
  const items = await reconcile();
  assert.deepEqual(
    items.find((item) => item.id === `takedown:${account.did}`),
    { id: `takedown:${account.did}`, status: "complete" },
  );
});

test("it repairs an account deleted directly on the PDS", async () => {
  const account = await newAccount();
  world.stock.accounts.delete(account.did);
  assert.equal((await remove(account.did)).status, 200);
  assert.equal(
    (
      await world.call("com.atproto.server.createSession", {
        body: { identifier: account.email, password },
      })
    ).status,
    403,
  );
});

test("a lost reply from the PDS stays pending until recovery", async () => {
  const account = await newAccount();
  world.stock.loseReply(METHOD);
  assert.deepEqual(await remove(account.did), {
    status: 503,
    error: "PdsDeletionPending",
  });
  assert.equal(
    (await world.call("com.atproto.server.getSession", asSession(account)))
      .status,
    401,
  );
  assert.deepEqual(await remove(account.did), {
    status: 409,
    error: "OperationRecoveryRequired",
  });
  await recover(account.did, "observe");
  assert.ok(
    (await reconcile()).some(
      ({ did, status }) => did === account.did && status === "complete",
    ),
  );
  assert.equal((await remove(account.did)).status, 200);
  assert.equal((await auditOf(account.did)).length, 1);
});

test("a PDS that refuses Entryway's password is not the operator's fault", async () => {
  const account = await newAccount();
  world.stock.failNext(METHOD, {
    status: 401,
    body: { error: "AuthRequired" },
  });
  assert.deepEqual(await remove(account.did), {
    status: 503,
    error: "PdsDeletionPending",
  });
  assert.ok(stockHas(account.did));
  await recover(account.did, "retry-if-safe");
  assert.equal((await remove(account.did)).status, 200);
  assert.equal(stockHas(account.did), false);
  assert.equal((await remove(account.did)).status, 200);
  assert.equal((await auditOf(account.did)).length, 1);
});

test("refusals change nothing", async () => {
  const where = (did) => eq(world.db.tables.accounts.did, did);
  const setStatus = async (did, status) => {
    const [row] = await world.db.read("accounts", {
      where: where(did),
      limit: 1,
    });
    await world.db.update(
      "accounts",
      { status, data: JSON.stringify({ ...JSON.parse(row.data), status }) },
      where(did),
    );
    return row;
  };
  const stranger = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const unchanged = async (did, expected) => {
    const before = await operationCount();
    assert.deepEqual(await remove(did), expected);
    if (did !== stranger) assert.ok(stockHas(did));
    assert.equal((await auditOf(did)).length, 0);
    assert.equal(
      await world.db.get("security:deletion-authorizations", did),
      null,
    );
    assert.equal(await operationCount(), before);
  };

  const moving = await newAccount();
  await world.db.set("migration:operations", `migrate:${moving.did}`, {
    id: `migrate:${moving.did}`,
    did: moving.did,
    phase: "authorized",
  });
  await unchanged(moving.did, { status: 409, error: "MigrationPending" });
  await world.db.delete("migration:operations", `migrate:${moving.did}`);

  await world.db.insert("migration_reservations", {
    workflow_id: "reserved-arrival",
    did: stranger,
    handle: "arriving.example.test",
    email: "arriving@example.com",
    user_id: "arriving-user",
    session_id: "arriving-session",
    target_pds_id: world.hosts[0].id,
    target_pds_url: world.hosts[0].url,
    target_pds_revision: 1,
    state: "reserved",
    created_at: new Date().toISOString(),
  });
  await unchanged(stranger, { status: 409, error: "MigrationPending" });
  await world.db.remove(
    "migration_reservations",
    eq(world.db.tables.migration_reservations.workflow_id, "reserved-arrival"),
  );

  const departed = await newAccount();
  await setStatus(departed.did, "departed");
  await unchanged(departed.did, { status: 404, error: "AccountNotFound" });

  const provisioning = await newAccount();
  await setStatus(provisioning.did, "provisioning");
  await unchanged(provisioning.did, {
    status: 409,
    error: "AccountUnavailable",
  });

  const held = await newAccount();
  const row = (
    await world.db.read("accounts", { where: where(held.did), limit: 1 })
  )[0];
  await world.db.insert(
    "account_departure_holds",
    await departureHold(world.db, {
      did: held.did,
      source: row.pds_id,
      now: await world.db.databaseTime(),
      hostingGeneration: row.hosting_generation,
    }),
  );
  await unchanged(held.did, { status: 409, error: "DepartureHeld" });

  const busy = await newAccount();
  world.stock.failNext("com.atproto.admin.updateSubjectStatus");
  await world.call("com.atproto.server.deactivateAccount", {
    ...asSession(busy),
    body: {},
  });
  await unchanged(busy.did, { status: 409, error: "OperationPending" });
});

test("an operator joins a deletion that the owner confirmed", async () => {
  const account = await newAccount();
  const since = world.mails.length;
  await world.succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(account),
  });
  const token = tokenIn(await world.mailAfter(since, account.email));
  world.stock.loseReply(METHOD);
  assert.deepEqual(
    await world.refused("com.atproto.server.deleteAccount", {
      body: { did: account.did, password, token },
    }),
    { status: 503, error: "RequestFailed" },
  );
  assert.deepEqual(await remove(account.did), {
    status: 409,
    error: "OperationRecoveryRequired",
  });
  await recover(account.did, "observe");
  assert.equal((await remove(account.did)).status, 200);
  assert.equal((await attemptsOf(account.did)).length, 1);
  assert.equal((await auditOf(account.did)).length, 0);
});

test("an operator who meets a started scheduled deletion changes nothing until recovery", async () => {
  const account = await newAccount();
  await scheduleDeletion(account, new Date(Date.now() - 1000).toISOString());
  world.stock.failNext(METHOD, {
    status: 401,
    body: { error: "AuthRequired" },
  });
  const scheduled = (await reconcile()).find(
    ({ id }) => id === `scheduled-delete:${account.did}`,
  );
  assert.equal(scheduled?.status, "pending");
  const session = await world.signIn(account);

  assert.deepEqual(await remove(account.did), {
    status: 409,
    error: "OperationRecoveryRequired",
  });
  assert.equal((await auditOf(account.did)).length, 0);
  assert.equal(
    await world.db.get("security:deletion-authorizations", account.did),
    null,
  );
  assert.equal(
    (await world.call("com.atproto.server.getSession", asSession(session)))
      .status,
    200,
  );

  // Once recovery is approved the operator joins it. A PDS that then refuses
  // Entryway's password is still the PDS's failure, not the operator's.
  await recover(account.did, "retry-if-safe");
  world.stock.failNext(METHOD, {
    status: 401,
    body: { error: "AuthRequired" },
  });
  assert.deepEqual(await remove(account.did), {
    status: 503,
    error: "PdsDeletionPending",
  });
  await recover(account.did, "retry-if-safe");
  assert.equal((await remove(account.did)).status, 200);
  assert.equal(stockHas(account.did), false);
  assert.equal((await attemptsOf(account.did)).length, 3);
  assert.equal((await auditOf(account.did)).length, 0);
});

test("a hold that lands while the deletion is queued still refuses it", async () => {
  const account = await newAccount();
  const where = eq(world.db.tables.accounts.did, account.did);
  const [row] = await world.db.read("accounts", { where, limit: 1 });
  // The owner's deactivation is held at the PDS, so the deletion queues behind it.
  const releases = [];
  const answer = world.stock.answer;
  world.stock.answer = async (request) => {
    if (request.method === "com.atproto.admin.updateSubjectStatus")
      await new Promise((release) => releases.push(release));
    return await answer(request);
  };
  const holdReads = [];
  const read = world.db.read;
  world.db.read = (table, ...rest) => {
    if (table === "account_departure_holds") holdReads.push(table);
    return read.call(world.db, table, ...rest);
  };
  try {
    const deactivation = world.call("com.atproto.server.deactivateAccount", {
      ...asSession(account),
      body: {},
    });
    while (releases.length === 0) await new Promise((r) => setTimeout(r, 10));
    const deletion = remove(account.did);
    // The check before admission has run once the hold table was read; the
    // deletion then waits for the deactivation.
    while (holdReads.length === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 200));
    await world.db.insert(
      "account_departure_holds",
      await departureHold(world.db, {
        did: account.did,
        source: row.pds_id,
        now: await world.db.databaseTime(),
        hostingGeneration: row.hosting_generation,
      }),
    );
    for (const release of releases) release();
    await deactivation;
    assert.deepEqual(await deletion, { status: 409, error: "DepartureHeld" });
  } finally {
    world.stock.answer = answer;
    world.db.read = read;
  }
  assert.ok(stockHas(account.did));
  assert.equal((await auditOf(account.did)).length, 0);
  assert.equal(
    await world.db.get("security:deletion-authorizations", account.did),
    null,
  );
});

test("an operator who meets a scheduled deletion the PDS confirmed changes nothing", async () => {
  const account = await newAccount();
  await scheduleDeletion(account, new Date(Date.now() - 1000).toISOString());
  // The PDS deletes the account, but the local save that ends the operation fails.
  const set = world.db.set;
  world.db.set = (table, key, value, ...rest) => {
    if (
      table === "operations" &&
      key === `delete:${account.did}` &&
      value.phase === "complete"
    )
      throw new Error("the final save failed");
    return set.call(world.db, table, key, value, ...rest);
  };
  try {
    const scheduled = (await reconcile()).find(
      ({ id }) => id === `scheduled-delete:${account.did}`,
    );
    assert.equal(scheduled?.status, "pending");
  } finally {
    world.db.set = set;
  }
  assert.equal(stockHas(account.did), false);

  assert.equal((await remove(account.did)).status, 200);
  assert.equal((await attemptsOf(account.did)).length, 1);
  assert.equal((await auditOf(account.did)).length, 0);
  assert.equal(
    await world.db.get("security:deletion-authorizations", account.did),
    null,
  );
});

test("a local save failure after PDS confirmation is not reported as PdsDeletionPending", async () => {
  const account = await newAccount();
  const set = world.db.set;
  world.db.set = (table, key, value, ...rest) => {
    if (
      table === "operations" &&
      key === `delete:${account.did}` &&
      value.phase === "complete"
    )
      throw new Error("local completion save failed");
    return set.call(world.db, table, key, value, ...rest);
  };
  try {
    const refused = await remove(account.did);
    assert.notEqual(refused.error, "PdsDeletionPending");
    assert.equal(refused.status, 500);
  } finally {
    world.db.set = set;
  }
  assert.equal(stockHas(account.did), false);
  // Repeating the call finishes the acknowledged deletion without a second PDS call.
  assert.equal((await remove(account.did)).status, 200);
  assert.equal((await attemptsOf(account.did)).length, 1);
});
