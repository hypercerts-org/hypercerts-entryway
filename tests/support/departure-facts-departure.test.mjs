import assert from "node:assert/strict";
import test from "node:test";
import { ACCOUNTS, ACCOUNT_STAGES } from "./helpers/departure-facts.mjs";
import { STEP_TABLE } from "./helpers/departure-facts-steps.mjs";
import {
  createGrantHolder,
  createTransport,
} from "./departure-facts-transport.mjs";
import {
  StageFailedError,
  cutover,
  observeAccounts,
  prepareDestination,
  readPlcData,
} from "./departure-facts-departure.mjs";
import {
  ACCESS,
  ORIGINS,
  PLC_TOKEN,
  claimsOf,
  createFakeClock,
  createFreshSandbox,
  createRestoredSandbox,
  readPlcTokenFake,
} from "./departure-facts-fakes.mjs";

const nsidOf = (url) => new URL(url).pathname.replace("/xrpc/", "");

function world(make = createFreshSandbox, options = {}) {
  const clock = createFakeClock();
  const sandbox = make({ clock, options });
  const transport = createTransport({
    fetchImpl: sandbox.fetch,
    access: ACCESS,
    clock,
    phase: "restored",
  });
  const holder = (account) =>
    createGrantHolder({
      transport,
      grant: sandbox.grantFor(account, "O"),
      clock,
    });
  const identity = (account) => ({
    did: sandbox.accounts[account].did,
    email: sandbox.accounts[account].email,
    destination: {
      email: `dest-${sandbox.accounts[account].email}`,
      password: `dest-${account}-secret`,
    },
  });
  return { clock, sandbox, transport, holder, identity };
}

test("the destination is prepared in MOOver's order with O for the source and the new session for pds3", async () => {
  const { sandbox, transport, holder, identity } = world();
  const { session, summary } = await prepareDestination({
    transport,
    account: "W",
    identity: identity("W"),
    o: holder("W"),
  });
  const calls = sandbox.requests
    .filter((request) => !/oauth|well-known/.test(request.url))
    .map(
      (request) =>
        `${new URL(request.url).origin === ORIGINS.pds3 ? "pds3" : "src"}:${nsidOf(request.url)}`,
    );
  const stepOrder = STEP_TABLE.filter((step) => step.phase === "build").map(
    (step) => step.call,
  );
  // Each table step with a build phase appears, in the table's order.
  let cursor = 0;
  for (const call of stepOrder) {
    if (call === "com.atproto.sync.getBlob") continue;
    const at = calls.findIndex(
      (entry, index) => index >= cursor && entry.endsWith(call),
    );
    assert.ok(at >= 0, call);
    cursor = at;
  }
  assert.ok(
    calls.indexOf("pds3:com.atproto.server.createAccount") >
      calls.indexOf("src:com.atproto.server.getServiceAuth"),
  );
  assert.ok(
    calls.indexOf("pds3:com.atproto.repo.importRepo") >
      calls.indexOf("src:com.atproto.sync.getRepo"),
  );
  assert.equal(typeof session.accessJwt, "string");
  assert.deepEqual(Object.keys(summary).sort(), [
    "expectedBlobs",
    "importedBlobs",
    "indexedRecords",
    "missingBlobs",
  ]);
  assert.equal(sandbox.accounts.W.destination, true);
  assert.equal(sandbox.accounts.W.destinationActive, false);
  assert.equal(sandbox.accounts.W.plcEndpoint, ORIGINS.pds1);
  // No Spaces call and no App View preference copy.
  assert.equal(
    calls.some((entry) => /space|Preferences/.test(entry)),
    false,
  );
});

test("the service-auth token is minted for the destination's did:web and for createAccount only", async () => {
  const { sandbox, transport, holder, identity } = world();
  await prepareDestination({
    transport,
    account: "A",
    identity: identity("A"),
    o: holder("A"),
  });
  const create = sandbox.requests.find(
    (r) => nsidOf(r.url) === "com.atproto.server.createAccount",
  );
  const claims = claimsOf(create.headers.authorization.split(" ")[1]);
  assert.equal(claims.aud, "did:web:pds3.atmosbox.test");
  assert.equal(claims.lxm, "com.atproto.server.createAccount");
});

test("an existing destination account stops the preparation before anything is created", async () => {
  const { sandbox, transport, holder, identity } = world(createFreshSandbox);
  sandbox.accounts.A.destination = true;
  await assert.rejects(
    prepareDestination({
      transport,
      account: "A",
      identity: identity("A"),
      o: holder("A"),
    }),
    (error) =>
      error instanceof StageFailedError && !/did:plc/.test(error.message),
  );
  assert.equal(
    sandbox.requests.some(
      (r) => nsidOf(r.url) === "com.atproto.server.createAccount",
    ),
    false,
  );
});

test("a cutover runs MOOver's order, reads the token from the mailbox and forwards pds3's credentials whole", async () => {
  const { sandbox, clock, transport, holder, identity } = world();
  const o = holder("B");
  const { session } = await prepareDestination({
    transport,
    account: "B",
    identity: identity("B"),
    o,
  });
  const seen = [];
  const { completedAtMs } = await cutover({
    transport,
    account: "B",
    identity: identity("B"),
    o,
    session,
    clock,
    readPlcToken: async (request) => {
      seen.push(request);
      return PLC_TOKEN;
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].recipient, sandbox.accounts.B.email);
  assert.ok(Number.isFinite(seen[0].since));
  const order = sandbox.requests
    .map((request) => nsidOf(request.url))
    .filter((nsid) =>
      [
        "com.atproto.identity.requestPlcOperationSignature",
        "com.atproto.identity.getRecommendedDidCredentials",
        "com.atproto.identity.signPlcOperation",
        "com.atproto.identity.submitPlcOperation",
        "com.atproto.server.activateAccount",
      ].includes(nsid),
    );
  assert.deepEqual(order, [
    "com.atproto.identity.requestPlcOperationSignature",
    "com.atproto.identity.getRecommendedDidCredentials",
    "com.atproto.identity.signPlcOperation",
    "com.atproto.identity.submitPlcOperation",
    "com.atproto.server.activateAccount",
  ]);
  assert.equal(sandbox.accounts.B.plcEndpoint, ORIGINS.pds3);
  assert.equal(sandbox.accounts.B.destinationActive, true);
  assert.ok(completedAtMs >= clock.now() - 1000);
  assert.deepEqual(
    sandbox.signBodies.map((body) => Object.keys(body).sort()),
    [
      [
        "alsoKnownAs",
        "rotationKeys",
        "services",
        "token",
        "verificationMethods",
      ],
    ],
  );
  assert.deepEqual(
    sandbox.signBodies[0].rotationKeys,
    sandbox.recommendedAtDestination.rotationKeys,
  );
  assert.deepEqual(
    sandbox.signBodies[0].verificationMethods,
    sandbox.recommendedAtDestination.verificationMethods,
  );
});

test("a cutover whose PLC operation is refused fails the stage and never activates the destination", async () => {
  const { sandbox, clock, transport, holder, identity } = world(
    createFreshSandbox,
    { submitRefused: ["A"] },
  );
  const o = holder("A");
  const { session } = await prepareDestination({
    transport,
    account: "A",
    identity: identity("A"),
    o,
  });
  await assert.rejects(
    cutover({
      transport,
      account: "A",
      identity: identity("A"),
      o,
      session,
      clock,
      readPlcToken: readPlcTokenFake,
    }),
    StageFailedError,
  );
  assert.equal(sandbox.accounts.A.destinationActive, false);
  assert.equal(
    sandbox.requests.some(
      (r) => nsidOf(r.url) === "com.atproto.server.activateAccount",
    ),
    false,
  );
});

test("the PLC data read returns key tokens and the endpoint, and the head names the latest operation", async () => {
  const { transport } = world(createRestoredSandbox);
  const data = await readPlcData({
    transport,
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(data.endpoint, ORIGINS.pds3);
  assert.match(data.headCid, /^baf/);
  assert.equal(typeof data.atproto, "string");
});

test("observing the restored project reports each account's stage from the project itself", async () => {
  const { transport } = world(createRestoredSandbox);
  const dids = {
    A: "a",
    B: "b",
    W: "w",
    C: "c",
    F4i: "d",
    F4ii: "e",
    F4iii: "f",
  };
  const accounts = Object.fromEntries(
    ACCOUNTS.map((key) => [key, { did: `did:plc:${dids[key].repeat(24)}` }]),
  );
  const facts = await observeAccounts({ transport, accounts });
  assert.deepEqual(
    facts.accountStages,
    Object.fromEntries(ACCOUNTS.map((key) => [key, ACCOUNT_STAGES[key].stage])),
  );
  for (const key of ACCOUNTS) {
    assert.match(facts.dids[key].plcHeadCid, /^baf[a-z2-7]{20,}$/);
    assert.match(facts.dids[key].repoCid, /^baf[a-z2-7]{20,}$/);
    assert.match(facts.dids[key].repoRev, /^[2-7a-z]{13}$/);
  }
  assert.deepEqual(Object.keys(facts).sort(), ["accountStages", "dids"]);
});

test("an account in none of the three stages is reported as unknown, not guessed", async () => {
  const { sandbox, transport } = world(createRestoredSandbox);
  sandbox.accounts.C.plcEndpoint = "https://elsewhere.test";
  const dids = {
    A: "a",
    B: "b",
    W: "w",
    C: "c",
    F4i: "d",
    F4ii: "e",
    F4iii: "f",
  };
  const accounts = Object.fromEntries(
    ACCOUNTS.map((key) => [key, { did: `did:plc:${dids[key].repeat(24)}` }]),
  );
  const facts = await observeAccounts({ transport, accounts });
  assert.equal(facts.accountStages.C, "unknown");
  assert.equal(facts.accountStages.A, "departed");
});
