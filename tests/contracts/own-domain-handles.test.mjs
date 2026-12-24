import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { createAccountPrimitives } from "../../dist/src/accounts/primitives.mjs";
import { createIncomingPreparation } from "../../dist/src/features/external-migration/prepare-arrival.js";
import {
  asSession,
  createProtocolWorld,
  password,
} from "../support/protocol-world.mjs";

// A user's own domain as handle, through the stock PDS API. Domain records and
// the PDS's view of them are stubbed in the world; the network is never used.

let world;
before(async () => {
  world = await createProtocolWorld();
});
after(async () => {
  await world?.close();
});

const own = (label) => `${label}.own-domain.test`;
const pdsHandle = (account) => world.stock.accounts.get(account.did).handle;
const operations = (account) => world.directory.get(account.did).length;
const change = (account, handle) => ({
  ...asSession(account),
  body: { handle },
});
const changeRefused = (account, handle) =>
  world.refused("com.atproto.identity.updateHandle", change(account, handle));
const changeSucceeds = (account, handle) =>
  world.succeeds("com.atproto.identity.updateHandle", change(account, handle));
/** The hosted handle the account left is free for another account. */
async function assertHostedHandleReleased(account) {
  const taker = await world.signUp(`take${account.handle.split(".")[0]}`);
  await changeSucceeds(taker, account.handle);
  assert.equal(pdsHandle(taker), account.handle);
}
/** Signs up and lets the domain name the new account. */
async function withDomain(label) {
  const account = await world.signUp(label);
  const domain = own(label);
  world.domains.records.set(domain, account.did);
  return { account, domain };
}

test("a domain that names the account becomes its handle", async () => {
  const { account, domain } = await withDomain("claimed");
  const before = operations(account);
  await changeSucceeds(account, domain.replace("claimed", "Claimed"));

  assert.equal(operations(account), before + 1);
  assert.equal(
    world.directory.get(account.did).at(-1).alsoKnownAs[0],
    `at://${domain}`,
  );
  assert.equal(pdsHandle(account), domain);
  assert.deepEqual(
    await world.succeeds("com.atproto.identity.resolveHandle", {
      query: { handle: domain },
    }),
    { did: account.did },
  );
  await world.succeeds("com.atproto.server.createSession", {
    body: { identifier: domain, password },
  });
  await assertHostedHandleReleased(account);
});

test("a domain that does not name the account changes nothing", async () => {
  const account = await world.signUp("unproven");
  const other = await world.signUp("another");
  const domain = own("unproven");
  const before = operations(account);
  const refusal = { status: 400, error: "InvalidRequest" };

  assert.deepEqual(await changeRefused(account, domain), refusal);
  world.domains.records.set(domain, other.did);
  assert.deepEqual(await changeRefused(account, domain), refusal);

  assert.equal(operations(account), before);
  assert.equal(pdsHandle(account), account.handle);
});

test("names that no record can prove are refused without a lookup", async () => {
  const account = await world.signUp("nameless");
  const looked = world.domains.lookups.length;
  for (const [handle, refusal] of [
    ["x.own-domain.local", { status: 400, error: "InvalidHandle" }],
    ["a.b.example.test", { status: 400, error: "InvalidHandle" }],
    ["admin.example.test", { status: 409, error: "HandleNotAvailable" }],
  ]) {
    world.domains.records.set(handle, account.did);
    assert.deepEqual(await changeRefused(account, handle), refusal, handle);
  }
  assert.deepEqual(world.domains.lookups.slice(looked), []);
});

test("the PDS must see the domain before anything is published", async () => {
  const { account, domain } = await withDomain("hidden");
  const before = operations(account);
  world.stock.hiddenDomains.add(domain);
  assert.deepEqual(await changeRefused(account, domain), {
    status: 400,
    error: "InvalidRequest",
  });
  assert.equal(operations(account), before);

  world.stock.hiddenDomains.delete(domain);
  world.stock.failNext("com.atproto.admin.updateAccountHandle");
  assert.equal((await changeRefused(account, domain)).status, 503);
  assert.equal(operations(account), before);

  // Neither refusal left the account pending.
  await changeSucceeds(account, domain);
  assert.equal(pdsHandle(account), domain);
});

test("a domain another account holds is refused", async () => {
  const { account, domain } = await withDomain("holder");
  await changeSucceeds(account, domain);
  const challenger = await world.signUp("challenger");
  world.domains.records.set(domain, challenger.did);
  const looked = world.domains.lookups.length;

  assert.deepEqual(await changeRefused(challenger, domain), {
    status: 409,
    error: "HandleNotAvailable",
  });
  assert.equal(world.domains.lookups.length, looked);
  assert.equal(pdsHandle(account), domain);
  assert.equal(pdsHandle(challenger), challenger.handle);
});

test("a handle keeps working after its domain stops answering", async () => {
  const { account, domain } = await withDomain("lapsing");
  await changeSucceeds(account, domain);
  world.domains.records.delete(domain);
  const looked = world.domains.lookups.length;
  const before = operations(account);

  await world.succeeds("com.atproto.server.createSession", {
    body: { identifier: domain, password },
  });
  await world.succeeds("com.atproto.identity.resolveHandle", {
    query: { handle: domain },
  });
  await changeSucceeds(account, domain);
  assert.equal(world.domains.lookups.length, looked);
  assert.equal(operations(account), before);
  await assertHostedHandleReleased(account);
});

test("a deactivated account can change its handle", async () => {
  const { account, domain } = await withDomain("dormancy");
  await world.succeeds("com.atproto.server.deactivateAccount", {
    ...asSession(account),
    body: {},
  });
  const dormant = { ...account, ...(await world.signIn(account)) };

  await changeSucceeds(dormant, domain);
  assert.equal(pdsHandle(account), domain);
  assert.equal(
    (await world.succeeds("com.atproto.server.getSession", asSession(dormant)))
      .active,
    false,
  );
});

test("lookups are limited per account", async () => {
  const account = await world.signUp("limited");
  const bystander = await world.signUp("bystander");
  const domain = own("limited");
  for (let attempt = 0; attempt < 10; attempt++)
    assert.equal((await changeRefused(account, domain)).status, 400);
  const looked = world.domains.lookups.length;

  assert.deepEqual(await changeRefused(account, domain), {
    status: 429,
    error: "RateLimitExceeded",
  });
  assert.equal(world.domains.lookups.length, looked);
  assert.equal((await changeRefused(bystander, domain)).status, 400);
});

/** The user publishes `domain` in the DID document themselves, signing with
 * Entryway's key, and with `delegated` false then drops that key. */
async function publishByUser(account, domain, { delegated }) {
  const key = await Secp256k1Keypair.import(world.config.plcRotationKeyHex);
  const log = world.directory.get(account.did);
  const named = await plc.updateHandleOp(log.at(-1), key, domain);
  const added = [named];
  if (!delegated)
    added.push(
      await plc.updateRotationKeysOp(named, key, [
        (await Secp256k1Keypair.create()).did(),
      ]),
    );
  world.directory.set(account.did, [...log, ...added]);
}

test("a domain the DID document already names is carried through without a new operation", async () => {
  const { account, domain } = await withDomain("preseen");
  await publishByUser(account, domain, { delegated: true });
  const before = operations(account);

  await changeSucceeds(account, domain);
  assert.equal(operations(account), before);
  assert.equal(pdsHandle(account), domain);
  await world.succeeds("com.atproto.server.createSession", {
    body: { identifier: domain, password },
  });
  await assertHostedHandleReleased(account);
});

test("a pre-published domain the PDS cannot see yet is refused before local state changes", async () => {
  const { account, domain } = await withDomain("preseenhidden");
  await publishByUser(account, domain, { delegated: true });
  const before = operations(account);

  world.stock.hiddenDomains.add(domain);
  assert.deepEqual(await changeRefused(account, domain), {
    status: 400,
    error: "InvalidRequest",
  });
  assert.equal(operations(account), before);
  assert.equal(pdsHandle(account), account.handle);

  world.stock.hiddenDomains.delete(domain);
  world.stock.failNext("com.atproto.identity.resolveHandle");
  assert.equal((await changeRefused(account, domain)).status, 503);
  assert.equal(operations(account), before);
  assert.equal(pdsHandle(account), account.handle);

  // Neither refusal stranded the account or reserved the domain; retry succeeds.
  await changeSucceeds(account, domain);
  assert.equal(operations(account), before);
  assert.equal(pdsHandle(account), domain);
});

test("a PDS that refuses the domain chooses neither the name nor the text of the answer", async () => {
  const marker = "private text of the PDS";
  const refused = {
    message: "The data server refused this handle. Nothing was changed.",
  };
  const unseen = {
    error: "InvalidRequest",
    message:
      "Your data server cannot see the domain's record yet. Nothing was changed. Try again later.",
  };
  const ask = async (account, domain) => {
    const { status, body } = await world.call(
      "com.atproto.identity.updateHandle",
      change(account, domain),
    );
    return { status, body };
  };
  for (const [label, method, badRequest] of [
    [
      "refusedprobe",
      "com.atproto.admin.updateAccountHandle",
      { error: "InvalidRequest", ...refused },
    ],
    ["refusedlookup", "com.atproto.identity.resolveHandle", unseen],
  ]) {
    const { account, domain } = await withDomain(label);
    if (label === "refusedlookup")
      await publishByUser(account, domain, { delegated: true });
    const before = operations(account);
    for (const [status, body] of [
      [400, badRequest],
      [409, { error: "AccountUnavailable", ...refused }],
    ])
      // The second is a name that Entryway gives advice for.
      for (const error of [marker, "OperationRecoveryRequired"]) {
        world.stock.failNext(method, {
          status,
          body: { error, message: marker },
        });
        assert.deepEqual(await ask(account, domain), { status, body }, label);
      }
    // The one refusal of the reference PDS that has an advice of its own.
    world.stock.hiddenDomains.add(domain);
    assert.deepEqual(await ask(account, domain), { status: 400, body: unseen });
    world.stock.hiddenDomains.delete(domain);
    assert.equal(operations(account), before);
    assert.equal(pdsHandle(account), account.handle);
    await changeSucceeds(account, domain);
  }
});

/** The proof of an own domain alone, for an account on a data server that is
 * found with `currentPds` and asked through `registryTransport`. */
function domainProof({ currentPds, registryTransport }) {
  const pds = {
    url: "https://pds.example.test",
    internalUrl: "https://pds.example.test",
    revision: 1,
  };
  const { proveOwnDomain } = createAccountPrimitives({
    config: {},
    db: {
      transact: (operation) => operation(),
      get: async () => null,
      set: async () => {},
    },
    ownership: { assertActive: async () => {} },
    placement: {
      resolveAuthenticatedCurrent: async () => currentPds(pds),
      resolveMigration: async () => ({ ...pds, adminPassword: "secret" }),
    },
    registryTransport,
  });
  const row = {
    did: arriver,
    pdsId: "pds1",
    pdsRevision: 1,
    pdsUrl: pds.url,
  };
  return (domain, options) => proveOwnDomain(row, domain, options);
}

test("Entryway's own refusal of a data server that changed meanwhile is told as it is", async () => {
  const domain = own("replaced");
  world.domains.records.set(domain, arriver);
  for (const probePds of [true, false]) {
    let reads = 0;
    const prove = domainProof({
      // It is replaced after the credentials were read.
      currentPds: (pds) => ((reads += 1) === 1 ? pds : null),
      registryTransport: async () => assert.fail("the PDS is not asked"),
    });
    await assert.rejects(prove(domain, { probePds }), {
      status: 409,
      error: "AccountUnavailable",
      message: "The saved data server is unavailable",
    });
    assert.equal(reads, 2);
  }
});

test("a data server that cannot be reached is told as one that did not answer", async () => {
  const domain = own("unreachable");
  world.domains.records.set(domain, arriver);
  for (const [probePds, method] of [
    [true, "com.atproto.admin.updateAccountHandle"],
    [false, "com.atproto.identity.resolveHandle"],
  ]) {
    const asked = [];
    const prove = domainProof({
      currentPds: (pds) => pds,
      registryTransport: async (url) => {
        asked.push(new URL(url).pathname);
        throw new Error("connect ECONNREFUSED 10.0.0.1:443");
      },
    });
    await assert.rejects(prove(domain, { probePds }), {
      status: 503,
      error: "UpstreamUnavailable",
      message: "The data server did not answer",
    });
    assert.deepEqual(asked, [`/xrpc/${method}`]);
  }
});

test("a domain Entryway cannot sign for is refused before the PDS is asked", async () => {
  const { account, domain } = await withDomain("undelegated");
  await publishByUser(account, domain, { delegated: false });

  assert.deepEqual(await changeRefused(account, domain), {
    status: 409,
    error: "AuthorityNotDelegated",
  });
  assert.equal(pdsHandle(account), account.handle);
});

// Arriving accounts (migrating in from another host) meet the same rules.

const arriver = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const arrivalRules = (claim, { foreignReservation = false } = {}) =>
  createAccountPrimitives({
    config: {},
    storage: {
      getHandleClaim: async () => claim,
      getByHandle: async () => null,
      hasForeignHandleReservation: async () => foreignReservation,
    },
    handleDomains: async () => [".example.test"],
    reservedHandles: async () => [],
  }).assertArrivalHandle;

test("an arriving account must prove its domain", async () => {
  const domain = own("arriving");
  await assert.rejects(arrivalRules(null)(domain, arriver), {
    status: 400,
    error: "InvalidRequest",
  });
  world.domains.records.set(domain, arriver);
  await arrivalRules(null)(domain, arriver);
});

test("an arriving account asks no domain about a hosted handle or one it holds", async () => {
  const looked = world.domains.lookups.length;
  await arrivalRules(null)("hosted.example.test", arriver);
  await arrivalRules(arriver)(own("held"), arriver);
  assert.equal(world.domains.lookups.length, looked);
});

test("an arriving account cannot take a handle another DID holds", async () => {
  const looked = world.domains.lookups.length;
  await assert.rejects(
    arrivalRules("did:plc:bbbbbbbbbbbbbbbbbbbbbbbb")(own("taken"), arriver),
    { status: 409, error: "HandleNotAvailable" },
  );
  await assert.rejects(
    arrivalRules(null, { foreignReservation: true })(own("reserved"), arriver),
    { status: 409, error: "HandleNotAvailable" },
  );
  assert.equal(world.domains.lookups.length, looked);
});

test("an arriving user's own claimed arrival is returned before the handle is checked", async () => {
  const principal = {
    userId: "user-a",
    email: "a@example.com",
    emailVerified: true,
  };
  const prepare = createIncomingPreparation({
    arrivals: {
      readArrivalAccess: async () => ({
        userId: principal.userId,
        operationId: "operation-1",
      }),
      readArrival: async () => ({
        operationId: "operation-1",
        version: 3,
        claimOperationId: "claim-1",
      }),
      createArrival: async () => assert.fail("nothing is prepared"),
    },
    authentication: {
      requireSession: async () => principal,
      verifySignInCode: async () => ({ ok: true, principal }),
    },
    checkCsrf() {},
    loadBrowser: async () => ({}),
    rateLimit: async () => {},
    offerPds: async () => assert.fail("no data server is offered"),
    assertArrivalHandle: arrivalRules(null),
    plcClient: {},
    entrywayKey: "did:key:unused",
    entrywayDid: "did:web:unused.example.test",
  });
  // The domain has no record, so a handle check first would refuse with 400.
  await assert.rejects(
    prepare({}, "12345678", { did: arriver, handle: own("lostid") }),
    (error) =>
      error.code === "OperationPending" &&
      error.existing.operationId === "operation-1" &&
      error.existing.version === 3,
  );
});
