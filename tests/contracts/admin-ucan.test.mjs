import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import {
  commandOf,
  GATEWAY_METHODS,
} from "../../dist/src/http/admin-gateway-commands.js";
import { MAX_CONTAINER_LENGTH } from "../../dist/src/http/ucan/container.js";
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";
import { createChangeProbes } from "../support/change-probes.mjs";
import { createProtocolWorld } from "../support/protocol-world.mjs";
import { newDelegate, openGrant, pack } from "../support/ucan-client.mjs";

// Admin keys for a `did:key` on the real application, used by a client of
// iso-ucan. That such a key does what one with a secret does, and ends when that
// ends, is in `admin-key-gateway.test.mjs`.

const ADMIN = "org.hypercerts.entryway.admin.";
const INFO = "com.atproto.admin.getAccountInfo";
const INFOS = "com.atproto.admin.getAccountInfos";
const UPDATE = "com.atproto.admin.updateSubjectStatus";
const [HERE, ELSEWHERE] = ["pds1", "pds2"];
const DAY = 24 * 60 * 60_000;
const REFUSED = [401, "AuthRequired", "Administrator credentials required"];
const METHOD = [403, "Forbidden", "This key does not allow that method"];
const REQUEST = [403, "Forbidden", "This key does not allow that request"];
const NOT_YOURS = [
  403,
  "Forbidden",
  "This account is not on a PDS you administer",
];
const DONE = [200, undefined, undefined];

const signer = await UcanRootSigner.fromHex(randomBytes(32).toString("hex"));
let world, groups, one, two, elsewhere;
let forgetRequests, everything, watchPds, place, interrupted;
before(async () => {
  world = await createProtocolWorld({ adminUcanSigner: signer });
  ({ forgetRequests, everything, watchPds, place, interrupted } =
    createChangeProbes(world));
  groups = createOperatorGroupStore(world.db);
  one = await world.signUp("one");
  two = await world.signUp("two");
  elsewhere = await world.signUp("elsewhere");
  await place(elsewhere.did, ELSEWHERE);
});
after(() => world?.close());
beforeEach(() => forgetRequests());

const outcomeOf = ({ status, body }) => [status, body?.error, body?.message];
const createKey = (audienceDid, overrides = {}) =>
  world.succeeds(`${ADMIN}createAdminKey`, {
    ...world.asAdmin(),
    body: {
      hostId: HERE,
      label: "a tool",
      preset: "full",
      expiresAt: Date.now() + DAY,
      audienceDid,
      ...overrides,
    },
  });
const newGrant = async (overrides) => {
  const delegate = await newDelegate();
  const created = await createKey(delegate.did, overrides);
  return { ...created, holder: await openGrant(delegate, created) };
};
/** Signs the request as it is sent, unless `signed` says otherwise. */
const ask = async (holder, nsid, { signed = {}, ...request }) =>
  outcomeOf(
    await world.call(nsid, {
      ...request,
      authorization: await holder.authorize({
        command: commandOf(nsid),
        input: request.body ?? request.query ?? {},
        ...signed,
      }),
    }),
  );
const takedown = (did, applied = true) => ({
  body: {
    subject: { $type: "com.atproto.admin.defs#repoRef", did },
    takedown: { applied },
  },
});
const updateRow = (id, fields) =>
  world.db.update(
    "delegated_admin_keys",
    fields,
    eq(world.db.tables.delegated_admin_keys.id, id),
  );
const compressed = (authorization) => {
  const tokens = Buffer.from(
    authorization.slice("Bearer C".length),
    "base64url",
  );
  return `Bearer P${gzipSync(tokens).toString("base64url")}`;
};
/** The codes that refused keys are logged with, from now on. */
const refusals = (t) => {
  const lines = [];
  t.mock.method(console, "info", (line) => {
    const { event, operationId, ...refused } = JSON.parse(line);
    if (event !== "admin.key_refused") return;
    assert.ok(operationId);
    lines.push(refused);
  });
  return lines;
};

test("a delegate of the holder can do what every link allows, and no more", async (t) => {
  const { holder } = await newGrant();
  const reader = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin/read",
    pol: [["==", ".input.did", one.did]],
  });
  const info = (did) => ({ query: { did } });
  assert.deepEqual(await ask(reader, INFO, info(one.did)), DONE);
  assert.deepEqual(await ask(reader, INFO, info(two.did)), REQUEST);
  const calls = watchPds(t);
  const before = await everything();
  assert.deepEqual(await ask(reader, UPDATE, takedown(one.did)), METHOD);
  assert.deepEqual(calls, []);
  assert.deepEqual(await everything(), before);

  const wide = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin/read",
  });
  assert.deepEqual(await ask(wide, INFO, info(two.did)), DONE);
  for (const did of [elsewhere.did, "did:plc:nobodynobodynobodynobody"])
    assert.deepEqual(await ask(wide, INFO, info(did)), NOT_YOURS);
});

test("a read is logged with the id of the root, also one beyond the chain", async (t) => {
  const { holder, keys } = await newGrant();
  const reader = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin/read",
    pol: [["==", ".input.did", one.did]],
  });
  const lines = [];
  t.mock.method(console, "info", (line) => lines.push(JSON.parse(line)));
  await ask(reader, INFO, { query: { did: one.did } });
  await ask(reader, INFO, { query: { did: two.did } });
  assert.deepEqual(
    lines.map(({ operationId: _, ...line }) => line),
    ["ok", "Forbidden"].map((outcome) => ({
      event: "admin.read",
      action: INFO,
      actorDid: null,
      actorRole: "delegated-key",
      keyId: keys[0].id,
      hostId: HERE,
      outcome,
    })),
  );
});

test("one key is made for each command, and each is revoked on its own", async () => {
  const { keys, delegations, holder } = await newGrant({
    preset: "moderation",
  });
  assert.deepEqual(
    keys.map(({ capabilities, audienceDid }) => [capabilities, audienceDid]),
    [
      [["/atproto/admin/moderation"], holder.did],
      [["/atproto/admin/read/get-subject-status"], holder.did],
    ],
  );
  const STATUS = "com.atproto.admin.getSubjectStatus";
  const status = { query: { did: one.did } };
  assert.deepEqual(await ask(holder, UPDATE, takedown(one.did)), DONE);
  assert.deepEqual(await ask(holder, UPDATE, takedown(one.did, false)), DONE);
  assert.deepEqual(await ask(holder, STATUS, status), DONE);
  const { body } = await world.call(`${ADMIN}listAdminKeys`, {
    ...world.asAdmin(),
    query: { hostId: HERE },
  });
  for (const { id } of keys) {
    const listed = body.keys.find((key) => key.id === id);
    assert.equal(listed.audienceDid, holder.did);
    assert.ok(listed.lastUsedAt);
  }
  assert.ok(!JSON.stringify(body).includes(delegations));
  const [{ id: keyId }] = keys;
  await world.succeeds(`${ADMIN}revokeAdminKey`, {
    ...world.asAdmin(),
    body: { keyId },
  });
  assert.deepEqual(await ask(holder, UPDATE, takedown(one.did)), REFUSED);
  assert.deepEqual(await ask(holder, STATUS, status), DONE);
});

test("the holder learns from Entryway whom to name and which commands there are", async () => {
  const service = await world.succeeds(
    `${ADMIN}getAdminKeyService`,
    world.asAdmin(),
  );
  assert.equal(service.did, signer.did());
  for (const nsid of [INFO, UPDATE, `${ADMIN}revokeAccountSessions`])
    assert.ok(service.commands.includes(commandOf(nsid)));
});

test("an Invocation is accepted once, on whichever node it arrives", async (t) => {
  const lines = refusals(t);
  const { holder, keys } = await newGrant();
  const port = await world.addNode();
  const request = {
    query: { did: one.did },
    authorization: await holder.authorize({
      command: commandOf(INFO),
      input: { did: one.did },
    }),
  };
  assert.deepEqual(outcomeOf(await world.call(INFO, request)), DONE);
  assert.deepEqual(outcomeOf(await world.call(INFO, request)), REFUSED);
  assert.deepEqual(
    outcomeOf(await world.call(INFO, { ...request, port })),
    REFUSED,
  );
  const refused = { code: "ucan_replay", rootCid: keys[0].id };
  assert.deepEqual(lines, [refused, refused]);

  // Two nodes at once: one of them gets it.
  const raced = {
    ...request,
    authorization: await holder.authorize({
      command: commandOf(INFO),
      input: { did: one.did },
    }),
  };
  const answers = await Promise.all(
    [world.port, port, world.port, port].map((to) =>
      world.call(INFO, { ...raced, port: to }),
    ),
  );
  assert.deepEqual(
    answers.map(({ status }) => status).sort(),
    [200, 401, 401, 401],
  );
});

test("an Invocation is used up before the change, also by one that fails", async () => {
  const { holder } = await newGrant();
  const { body } = takedown(elsewhere.did);
  const request = {
    body,
    authorization: await holder.authorize({
      command: commandOf(UPDATE),
      input: body,
    }),
  };
  assert.deepEqual(outcomeOf(await world.call(UPDATE, request)), NOT_YOURS);
  assert.deepEqual(outcomeOf(await world.call(UPDATE, request)), REFUSED);
});

test("a delegate ends with the root: revoked, without its group, or on a retired PDS", async (t) => {
  const { lifecycle } = world.seeded;
  const operator = "did:plc:operatorofthegroup";
  const admins = createAdminStore(world.db);
  const group = await groups.create(
    { name: "keepers", description: null },
    null,
  );
  await groups.addMember(group.id, operator, null);
  await groups.grantHost(group.id, HERE, null);
  const session = await admins.createSession({
    did: operator,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
  const asOperator = {
    cookie: `entryway_admin_session=${session.id}`,
    "x-admin-csrf": session.csrf,
  };
  const delegateOf = async (create) => {
    const delegate = await newDelegate();
    const created = await create(delegate.did);
    const holder = await openGrant(delegate, created);
    const reader = await holder.delegate(await newDelegate(), {
      cmd: "/atproto/admin/read",
    });
    return { id: created.keys[0].id, reader };
  };
  const ends = {
    revoked: [
      () => delegateOf((did) => createKey(did)),
      one.did,
      (keyId) =>
        world.succeeds(`${ADMIN}revokeAdminKey`, {
          ...world.asAdmin(),
          body: { keyId },
        }),
    ],
    "without its group": [
      () =>
        delegateOf((audienceDid) =>
          world.succeeds(`${ADMIN}createAdminKey`, {
            headers: asOperator,
            body: {
              hostId: HERE,
              label: "of a group",
              preset: "full",
              expiresAt: Date.now() + DAY,
              audienceDid,
            },
          }),
        ),
      one.did,
      () => groups.remove(group.id, null),
    ],
  };
  for (const [name, [make, did, end]] of Object.entries(ends))
    await t.test(name, async () => {
      const { id, reader } = await make();
      const read = () => ask(reader, INFO, { query: { did } });
      assert.deepEqual(await read(), DONE);
      await end(id);
      assert.deepEqual(await read(), REFUSED);
    });
  await t.test("on a retired PDS", async () => {
    // Without an account, as only such a PDS can be retired.
    const { reader } = await delegateOf((did) =>
      createKey(did, { hostId: ELSEWHERE }),
    );
    const read = () => ask(reader, INFOS, { query: { dids: one.did } });
    assert.deepEqual(await read(), DONE);
    await place(elsewhere.did, HERE);
    try {
      await lifecycle.transition(ELSEWHERE, "drain", 1, 1, "drain");
      assert.deepEqual(await read(), DONE);
      await lifecycle.transition(ELSEWHERE, "retire", 1, 2, "retire");
      assert.deepEqual(await read(), REFUSED);
    } finally {
      await place(elsewhere.did, ELSEWHERE);
    }
  });
});

test("a grant that is revoked during the request of a delegate changes nothing", async (t) => {
  const calls = watchPds(t);
  const before = await everything();
  let refused = 0;
  for (let position = 1; ; position += 1) {
    const { holder, keys } = await newGrant();
    const moderator = await holder.delegate(await newDelegate(), {
      cmd: "/atproto/admin/moderation",
    });
    let made = false;
    const answer = await interrupted(
      position,
      async () => {
        const { takedown_ref } = (
          await world.db.read("accounts", {
            where: eq(world.db.tables.accounts.did, two.did),
          })
        )[0];
        made = takedown_ref !== null;
        if (!made) await updateRow(keys[0].id, { revoked_at: 1 });
      },
      () => ask(moderator, UPDATE, takedown(two.did)),
    );
    if (answer === undefined || made) break;
    assert.deepEqual(answer, REFUSED, `before transaction ${position}`);
    assert.deepEqual(calls, []);
    assert.deepEqual(await everything(), before);
    refused += 1;
  }
  // Before the use of the Invocation, that of the key, and the change.
  assert.ok(refused >= 3, `${refused} refusals`);
  const { holder } = await newGrant();
  assert.deepEqual(await ask(holder, UPDATE, takedown(two.did, false)), DONE);
});

test("the stored grant decides, whatever the root key signed", async (t) => {
  const lines = refusals(t);
  const query = { did: one.did };
  const refusedAs = async (holder, code, rootCid) => {
    lines.length = 0;
    assert.deepEqual(await ask(holder, INFO, { query }), REFUSED);
    assert.deepEqual(lines, [{ code, rootCid }]);
  };

  // Signed by the root key, and never issued.
  const thief = await newDelegate();
  const root = await signer.signRootDelegation({
    audienceDid: thief.did,
    command: "/atproto/admin",
    hostId: HERE,
    expiresAt: Date.now() + DAY,
  });
  const stolen = await openGrant(thief, {
    keys: [{ hostId: HERE }],
    delegations: pack([root]),
  });
  await refusedAs(stolen, "ucan_grant", root.cid);

  const { holder, keys } = await newGrant();
  const [{ id }] = keys;
  assert.deepEqual(await ask(holder, INFO, { query }), DONE);
  const audience_did = holder.did;
  for (const [name, changed, restored] of [
    [
      "a row with a secret",
      { audience_did: null, secret_hash: "digest" },
      { audience_did, secret_hash: null },
    ],
    ["another delegate", { audience_did: thief.did }, { audience_did }],
    [
      "another command",
      { capabilities: '["/atproto/admin/moderation"]' },
      { capabilities: '["/atproto/admin"]' },
    ],
    ["another PDS", { host_id: ELSEWHERE }, { host_id: HERE }],
    ["an ended row", { expires_at: 1 }, { expires_at: Date.now() + DAY }],
  ])
    await t.test(name, async () => {
      await updateRow(id, changed);
      await refusedAs(holder, "ucan_grant", id);
      await updateRow(id, restored);
      assert.deepEqual(await ask(holder, INFO, { query }), DONE);
    });
  // A chain that does not reach the request is told so of a live grant only.
  const narrow = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin/read",
    pol: [["==", ".input.did", two.did]],
  });
  assert.deepEqual(await ask(narrow, INFO, { query }), REQUEST);
  await updateRow(id, { revoked_at: 1 });
  await refusedAs(narrow, "ucan_policy", id);
});

test("neither the id of a key for a did:key nor its delegation works as a password", async () => {
  const { keys, delegations } = await newGrant();
  for (const secret of [
    keys[0].id,
    delegations,
    `ewk1.${keys[0].id}.${"A".repeat(43)}`,
  ]) {
    const credentials = Buffer.from(`admin:${secret}`).toString("base64");
    const answer = await world.call(INFO, {
      query: { did: one.did },
      authorization: `Basic ${credentials}`,
    });
    assert.deepEqual(outcomeOf(answer), REFUSED);
  }
});

test("everything in the request that can take effect is signed", async (t) => {
  const lines = refusals(t);
  const { holder } = await newGrant();
  const refusedInput = async (nsid, request) => {
    lines.length = 0;
    assert.deepEqual(await ask(holder, nsid, request), REFUSED);
    assert.deepEqual(
      lines.map(({ code }) => code),
      ["ucan_input"],
      JSON.stringify(request),
    );
  };
  const calls = watchPds(t);
  const { body } = takedown(one.did);
  await refusedInput(UPDATE, {
    body,
    signed: { input: takedown(two.did).body },
  });
  // A query of a procedure is not in its Invocation.
  await refusedInput(UPDATE, { body, query: { did: two.did } });
  assert.deepEqual(calls, []);

  const { did } = one;
  await refusedInput(INFO, { query: { did }, signed: { input: {} } });
  // The methods take an empty value for none, and could read a repeated one in
  // two ways, so a policy could be asked about something else.
  await refusedInput(INFO, { query: { did, cursor: "" } });
  await refusedInput(INFO, {
    query: [
      ["did", did],
      ["did", two.did],
    ],
    signed: { input: { did: [did, two.did] } },
  });
  await refusedInput(INFO, {
    query: { "did[a]": did },
    signed: { input: { did: { a: did } } },
  });
  const names = new Array(3000).fill().map((_, index) => index.toString(36));
  await refusedInput(INFO, {
    query: names.map((name) => [name, ""]),
    signed: { input: {} },
  });
  // A list is signed as one.
  const several = { query: [did, two.did].map((value) => ["dids", value]) };
  assert.deepEqual(
    await ask(holder, INFOS, {
      ...several,
      signed: { input: { dids: [did, two.did] } },
    }),
    DONE,
  );
  // Without a body, the input is an empty map.
  const codes = "com.atproto.admin.getInviteCodes";
  assert.deepEqual(await ask(holder, codes, {}), DONE);
});

test("a policy holds for the account that the request is about", async () => {
  const UPDATE_EMAIL = "com.atproto.admin.updateAccountEmail";
  const STATUS = "com.atproto.admin.getSubjectStatus";
  const [mine, other] = [one.did, two.did];
  const { holder } = await newGrant();
  const limited = async (selector) =>
    holder.delegate(await newDelegate(), {
      cmd: "/atproto/admin",
      pol: [["==", selector, mine]],
    });
  const byDid = await limited(".input.did");
  const bySubject = await limited(".input.subject.did");
  const record = `at://${other}/app.bsky.feed.post/3kabcdefghi2a`;
  const cid = "bafyreihffx5a2e7k5uwrmmgofbvzujc5cmw5h4espouwuxt3liqoflx3ee";
  const before = await everything();
  for (const [reader, nsid, request] of [
    [byDid, INFOS, { query: { did: mine, dids: other } }],
    [
      byDid,
      UPDATE_EMAIL,
      { body: { account: other, email: "new@example.com", did: mine } },
    ],
    [byDid, STATUS, { query: { did: mine, uri: record } }],
    [
      bySubject,
      UPDATE,
      {
        body: {
          subject: {
            $type: "com.atproto.repo.strongRef",
            uri: record,
            cid,
            did: mine,
          },
          takedown: { applied: true },
        },
      },
    ],
  ])
    assert.deepEqual(await ask(reader, nsid, request), REQUEST, nsid);
  // A policy that forbids one account is not passed with its handle.
  const spared = await holder.delegate(await newDelegate(), {
    cmd: "/atproto/admin",
    pol: [["!=", ".input.account", other]],
  });
  for (const account of [other, two.handle])
    assert.deepEqual(
      await ask(spared, UPDATE_EMAIL, {
        body: { account, email: "new@example.com" },
      }),
      REQUEST,
      account,
    );
  assert.deepEqual(await everything(), before);

  // Express reads only the first 1000 parameters, and `[did]` as `did`.
  const fillers = new Array(999).fill().map((_, index) => index.toString(36));
  for (const [nsid, name, given, hidden] of [
    [INFO, "did", mine, other],
    ["com.atproto.admin.searchAccounts", "email", mine, "two"],
  ]) {
    const query = [
      [`[${name}]`, hidden],
      ...fillers.map((filler) => [filler, "1"]),
      [name, given],
    ];
    const reader = await limited(`.input.${name}`);
    const plain = await reader.authorize({
      command: commandOf(nsid),
      input: Object.fromEntries(query),
    });
    const answer = await world.call(nsid, {
      query,
      authorization: compressed(plain),
    });
    assert.deepEqual(outcomeOf(answer), REQUEST, nsid);
  }
});

test("a grant opens no method to a field that the method does not use", async () => {
  const { holder } = await newGrant();
  const { secret } = await createKey(undefined);
  const before = await everything();
  for (const [nsid] of GATEWAY_METHODS) {
    const isQuery = /\.(get|list|search)[A-Z]/.test(nsid);
    const request = { [isQuery ? "query" : "body"]: { unknown: "x" } };
    assert.deepEqual(await ask(holder, nsid, request), REQUEST, nsid);
  }
  assert.deepEqual(await everything(), before);

  // A key with a secret is answered as the stock PDS answers.
  const query = { did: two.did, dids: one.did };
  const basic = Buffer.from(`admin:${secret}`).toString("base64");
  const answer = await world.call(INFOS, {
    query,
    authorization: `Basic ${basic}`,
  });
  assert.deepEqual(outcomeOf(answer), DONE);
});

test("grants of another signing key do not count as refused keys", async (t) => {
  const { holder } = await newGrant();
  const request = { query: { did: one.did } };
  const lines = refusals(t);
  const signed = { sub: holder.did };
  for (let turn = 0; turn < 61; turn += 1)
    assert.deepEqual(await ask(holder, INFO, { ...request, signed }), REFUSED);
  assert.deepEqual(lines, new Array(61).fill({ code: "ucan_subject" }));
  assert.deepEqual(await ask(holder, INFO, request), DONE);

  // Reading a compressed one can cost much more than sending it.
  const authorization = compressed(
    await holder.authorize({
      command: commandOf(INFO),
      input: request.query,
      ...signed,
    }),
  );
  for (let turn = 0; turn < 60; turn += 1)
    await world.call(INFO, { ...request, authorization });
  const [status] = await ask(holder, INFO, request);
  assert.equal(status, 429);
});

test("refused grants count as refused keys, and are not verified over the limit", async (t) => {
  const { holder } = await newGrant();
  const request = { query: { did: one.did } };
  const lines = refusals(t);
  for (let turn = 0; turn < 60; turn += 1)
    await world.call(INFO, { ...request, authorization: "Bearer Cnothing" });
  assert.equal(lines.length, 60);
  const [status, error] = await ask(holder, INFO, request);
  assert.deepEqual([status, error], [429, "RateLimitExceeded"]);
  assert.equal(lines.length, 60);
});

test("a request that the limit of the PDS stops does not use up its Invocation", async (t) => {
  const { holder } = await newGrant();
  const query = { did: one.did };
  const authorization = await holder.authorize({
    command: commandOf(INFO),
    input: query,
  });
  const send = () => world.call(INFO, { query, authorization });
  for (let sent = 0; sent < 600; sent += 50)
    await Promise.all(
      Array.from({ length: 50 }, () => ask(holder, UPDATE, { body: {} })),
    );
  t.after(forgetRequests);
  assert.equal((await send()).status, 429);
  await forgetRequests();
  assert.deepEqual(outcomeOf(await send()), DONE);
  assert.deepEqual(outcomeOf(await send()), REFUSED);
});

test("a refusal says one thing to the caller, and to the log nothing of the token", async (t) => {
  const written = [];
  for (const level of ["log", "info", "warn", "error"])
    t.mock.method(console, level, (...args) => written.push(args.join(" ")));
  const { holder } = await newGrant();
  const input = { did: one.did };
  const command = commandOf(INFO);
  const good = await holder.authorize({ command, input });
  for (const authorization of [
    `${good.slice(0, -4)}AAAA`,
    await holder.authorize({ command, input, exp: 1 }),
    await holder.authorize({ command, input, aud: holder.did }),
    await holder.authorize({ command: commandOf(INFOS), input }),
    good.replace("Bearer C", "Bearer P"),
    good.replace("Bearer C", "Bearer M"),
    `Bearer C${"A".repeat(MAX_CONTAINER_LENGTH)}`,
  ]) {
    written.length = 0;
    const answer = await world.call(INFO, { query: input, authorization });
    assert.deepEqual(outcomeOf(answer), REFUSED);
    const text = written.join("\\n");
    assert.ok(!text.includes(authorization.slice(8, 40)));
    assert.doesNotMatch(text, /did:/);
  }
  // Node itself refuses what is longer than its limit for all headers.
  const { status } = await world.request(`/xrpc/${INFO}`, {
    headers: { authorization: `Bearer C${"A".repeat(16 * 1024)}` },
  });
  assert.equal(status, 431);
});

test("without a signing key no grant is made or accepted, and a key with a secret works", async (t) => {
  const lines = refusals(t);
  const { holder } = await newGrant();
  const plain = await createProtocolWorld();
  t.after(() => plain.close());
  const body = {
    hostId: HERE,
    label: "a tool",
    preset: "read",
    expiresAt: Date.now() + DAY,
  };
  const create = `${ADMIN}createAdminKey`;
  assert.deepEqual(
    await plain.refused(create, {
      ...plain.asAdmin(),
      body: { ...body, audienceDid: holder.did },
    }),
    { status: 409, error: "ConfigurationRequired" },
  );
  assert.deepEqual(await plain.db.read("delegated_admin_keys"), []);
  const service = await plain.succeeds(
    `${ADMIN}getAdminKeyService`,
    plain.asAdmin(),
  );
  assert.equal(service.did, null);
  const { did } = await plain.signUp("plain");
  const { secret } = await plain.succeeds(create, { ...plain.asAdmin(), body });
  const authorization = await holder.authorize({
    command: commandOf(INFO),
    input: { did },
  });
  for (let turn = 0; turn < 61; turn += 1) {
    const answer = await plain.call(INFO, { query: { did }, authorization });
    assert.deepEqual(outcomeOf(answer), REFUSED);
  }
  assert.deepEqual(lines, new Array(61).fill({ code: "ucan_unconfigured" }));
  // These requests did not count as refused keys.
  await plain.succeeds(INFO, {
    query: { did },
    authorization: `Basic ${Buffer.from(`admin:${secret}`).toString("base64")}`,
  });
});
