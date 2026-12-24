import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import express from "express";
import { REPOSITORY_READS } from "../../dist/src/http/admin-repository-reads.js";
import {
  differentErrors,
  differentOutput,
  installProtocolConformance,
} from "../support/protocol-differences.mjs";
import {
  asSession,
  bearer,
  createProtocolWorld,
  otpIn,
  password,
  protocol,
  tokenIn,
} from "../support/protocol-world.mjs";

const conformance = await installProtocolConformance(express, "com.atproto.");

/** Every route the mounted application serves under `com.atproto.`. */
function servedMethods(app) {
  const served = new Map();
  for (const layer of app._router.stack) {
    const path = layer.route?.path;
    if (typeof path !== "string" || !path.startsWith("/xrpc/com.atproto."))
      continue;
    const nsid = path.slice("/xrpc/".length);
    for (const verb of Object.keys(layer.route.methods))
      served.set(nsid, [...(served.get(nsid) ?? []), verb]);
  }
  return served;
}

let world;
let succeeds;
let refused;
let signUp;
let signIn;
let mailAfter;
let expire;
let asAdmin;
before(async () => {
  world = await createProtocolWorld({ conformance });
  ({ succeeds, refused, signUp, signIn, mailAfter, expire, asAdmin } = world);
});
after(async () => {
  conformance.restore();
  await world?.close();
});

const accounts = {};
const cid = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
/** The methods whose answer was compared with what the PDS had sent. They do
 * not answer with `res.json`, which is what the conformance check sees. */
const forwarded = new Set();

test("a new account, its sessions and the server description", async () => {
  const alice = (accounts.alice = await signUp("alice"));
  assert.ok(world.stock.accounts.has(alice.did));
  const signedIn = await signIn(alice);
  await succeeds("com.atproto.server.getSession", asSession(signedIn));
  const refreshed = await succeeds("com.atproto.server.refreshSession", {
    method: "POST",
    authorization: bearer(signedIn.refreshJwt),
  });
  await succeeds("com.atproto.server.deleteSession", {
    method: "POST",
    authorization: bearer(refreshed.refreshJwt),
  });
  const described = await succeeds("com.atproto.server.describeServer");
  assert.deepEqual(described.availableUserDomains, [".example.test"]);
});

test("app passwords and invite codes", async () => {
  const { alice } = accounts;
  const session = await signIn(alice);
  const invite = await succeeds("com.atproto.server.createInviteCode", {
    ...asAdmin(),
    body: { useCount: 2, forAccount: alice.did },
  });
  const invites = await succeeds(
    "com.atproto.server.getAccountInviteCodes",
    asSession(session),
  );
  assert.deepEqual(
    invites.codes.map(({ code }) => code),
    [invite.code],
  );
  const created = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(session),
    body: { name: "contract-bot" },
  });
  const listed = await succeeds(
    "com.atproto.server.listAppPasswords",
    asSession(session),
  );
  assert.deepEqual(
    listed.passwords.map(({ name }) => name),
    [created.name],
  );
  await succeeds("com.atproto.server.revokeAppPassword", {
    ...asSession(session),
    body: { name: created.name },
  });
});

test("email confirmation and change", async () => {
  const erin = await signUp("erin");
  let since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailConfirmation", {
    method: "POST",
    ...asSession(erin),
  });
  await succeeds("com.atproto.server.confirmEmail", {
    ...asSession(erin),
    body: {
      email: erin.email,
      token: tokenIn(await mailAfter(since, erin.email)),
    },
  });
  since = world.mails.length;
  const pending = await succeeds("com.atproto.server.requestEmailUpdate", {
    method: "POST",
    ...asSession(erin),
  });
  assert.equal(pending.tokenRequired, true);
  const oldToken = tokenIn(await mailAfter(since, erin.email));
  since = world.mails.length;
  await succeeds("com.atproto.server.updateEmail", {
    ...asSession(erin),
    body: { email: "erin-new@example.com", token: oldToken },
  });
  await succeeds("com.atproto.server.confirmEmail", {
    ...asSession(erin),
    body: {
      email: "erin-new@example.com",
      token: tokenIn(await mailAfter(since, "erin-new@example.com")),
    },
  });
});

test("password reset", async () => {
  const frank = await signUp("frank");
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestPasswordReset", {
    body: { email: frank.email },
  });
  await succeeds("com.atproto.server.resetPassword", {
    body: {
      token: tokenIn(await mailAfter(since, frank.email)),
      password: `${password} again`,
    },
  });
});

test("deactivation, reactivation and account status", async () => {
  const grace = await signUp("grace");
  const session = await signIn(grace);
  await succeeds("com.atproto.server.checkAccountStatus", asSession(session));
  await succeeds("com.atproto.server.deactivateAccount", {
    ...asSession(session),
    body: {},
  });
  await succeeds("com.atproto.server.activateAccount", {
    method: "POST",
    ...asSession(await signIn(grace)),
  });
});

test("an account deletes itself with an emailed token", async () => {
  const heidi = await signUp("heidi");
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(heidi),
  });
  await succeeds("com.atproto.server.deleteAccount", {
    body: {
      did: heidi.did,
      password,
      token: tokenIn(await mailAfter(since, heidi.email)),
    },
  });
});

test("handles, PLC operations and signing keys", async () => {
  const ivan = await signUp("ivan");
  const session = await signIn(ivan);
  const resolved = await succeeds("com.atproto.identity.resolveHandle", {
    query: { handle: ivan.handle },
  });
  assert.equal(resolved.did, ivan.did);
  await succeeds("com.atproto.identity.updateHandle", {
    ...asSession(session),
    body: { handle: "ivan-two.example.test" },
  });
  const since = world.mails.length;
  await succeeds("com.atproto.identity.requestPlcOperationSignature", {
    method: "POST",
    ...asSession(session),
  });
  const { operation } = await succeeds(
    "com.atproto.identity.signPlcOperation",
    {
      ...asSession(session),
      body: { token: otpIn(await mailAfter(since, ivan.email)) },
    },
  );
  await succeeds("com.atproto.identity.submitPlcOperation", {
    ...asSession(session),
    body: { operation },
  });
  await succeeds("com.atproto.server.reserveSigningKey", { body: {} });
});

test("operator methods", async () => {
  const judy = await signUp("judy");
  await succeeds("com.atproto.admin.sendEmail", {
    ...asAdmin(),
    body: {
      recipientDid: judy.did,
      senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      content: "Your report was received",
    },
  });
  assert.deepEqual(
    await succeeds("com.atproto.admin.updateAccountEmail", {
      ...asAdmin(),
      body: { account: judy.did, email: "judy-new@example.com" },
    }),
    {
      did: judy.did,
      email: "judy-new@example.com",
      reauthenticationRequired: true,
    },
  );
  await succeeds("com.atproto.admin.updateAccountPassword", {
    ...asAdmin(),
    body: { did: judy.did, password: `${password} by an operator` },
  });
  const subject = { $type: "com.atproto.admin.defs#repoRef", did: judy.did };
  await succeeds("com.atproto.admin.updateSubjectStatus", {
    ...asAdmin(),
    body: { subject, takedown: { applied: true, ref: "case-1" } },
  });
  const status = await succeeds("com.atproto.admin.getSubjectStatus", {
    ...asAdmin(),
    query: { did: judy.did },
  });
  assert.equal(status.takedown.applied, true);
  await succeeds("com.atproto.admin.updateSubjectStatus", {
    ...asAdmin(),
    body: { subject, deactivated: { applied: true } },
  });
  const uri = `at://${judy.did}/app.bsky.feed.post/3jzfcijpj2z2a`;
  world.stock.accounts.get(judy.did).content = { [uri]: { cid }, [cid]: {} };
  for (const [content, query] of [
    [{ $type: "com.atproto.repo.strongRef", uri, cid }, { uri }],
    [
      { $type: "com.atproto.admin.defs#repoBlobRef", did: judy.did, cid },
      { did: judy.did, blob: cid },
    ],
  ])
    for (const takedown of [
      { applied: true, ref: "case-2" },
      { applied: false },
    ]) {
      const answer = { subject: content, takedown };
      assert.deepEqual(
        await succeeds("com.atproto.admin.updateSubjectStatus", {
          ...asAdmin(),
          body: answer,
        }),
        answer,
      );
      assert.deepEqual(
        await succeeds("com.atproto.admin.getSubjectStatus", {
          ...asAdmin(),
          query,
        }),
        answer,
      );
    }
  const leaver = await signUp("leaver");
  await succeeds("com.atproto.admin.deleteAccount", {
    ...asAdmin(),
    body: { did: leaver.did },
  });
});

test("operator methods that Entryway answers from its own data", async () => {
  const kate = await signUp("kate");
  const { codes } = await succeeds("com.atproto.server.createInviteCodes", {
    ...asAdmin(),
    body: { codeCount: 1, useCount: 2, forAccounts: [kate.did] },
  });
  const [code] = codes[0].codes;
  // A code as the one that kate signed up with, used by kate.
  const invite = await world.db.get("entryway:invites", code);
  await world.db.set("entryway:invites", code, {
    ...invite,
    uses: [{ usedBy: kate.did, usedAt: new Date().toISOString() }],
  });
  const listed = await succeeds("com.atproto.admin.getInviteCodes", {
    ...asAdmin(),
    query: { sort: "usage", limit: 1 },
  });
  assert.deepEqual(
    listed.codes.map((found) => found.code),
    [code],
  );
  assert.ok(listed.cursor);
  await succeeds("com.atproto.admin.disableAccountInvites", {
    ...asAdmin(),
    body: { account: kate.did, note: "a note" },
  });
  const info = await succeeds("com.atproto.admin.getAccountInfo", {
    ...asAdmin(),
    query: { did: kate.did },
  });
  assert.equal(info.invitedBy.code, code);
  assert.equal(info.invites.length, 1);
  assert.equal(info.invitesDisabled, true);
  await succeeds("com.atproto.admin.enableAccountInvites", {
    ...asAdmin(),
    body: { account: kate.did },
  });
  const { infos } = await succeeds("com.atproto.admin.getAccountInfos", {
    ...asAdmin(),
    query: [
      ["dids", kate.did],
      ["dids", accounts.alice.did],
    ],
  });
  assert.equal(infos.length, 2);
  const found = await succeeds("com.atproto.admin.searchAccounts", {
    ...asAdmin(),
    query: { email: "k", limit: 1 },
  });
  assert.equal(found.accounts.length, 1);
  await succeeds("com.atproto.admin.disableInviteCodes", {
    ...asAdmin(),
    body: { codes: [code], accounts: [kate.did] },
  });
  await succeeds("com.atproto.admin.updateAccountHandle", {
    ...asAdmin(),
    body: { did: kate.did, handle: "kate-two.example.test" },
  });
  assert.equal(
    world.stock.accounts.get(kate.did).handle,
    "kate-two.example.test",
  );
});

test("the repository reads pass on what the PDS sends, which its lexicon describes", async (t) => {
  const { did } = accounts.alice;
  const rev = "3jzfcijpj2z2a";
  const space =
    "at:space/did:plc:zzzzzzzzzzzzzzzzzzzzzzzz/com.example.space/main";
  const record = { collection: "app.bsky.feed.post", rkey: rev };
  const inSpace = { space, repo: did };
  const commit = (data) => ({
    commit: { ver: 1, repo: did, space, rev, data },
  });
  const [car, star] = ["application/vnd.ipld.car", "application/vnd.dasl.star"];
  const bytes = Buffer.from([0, 255, 128, 10, 13]);
  const answers = {
    "sync.getRepo": [{ did }, bytes, car],
    "sync.getBlob": [{ did, cid }, bytes, "image/png"],
    "sync.getBlocks": [{ did, cids: cid }, bytes, car],
    "sync.getLatestCommit": [{ did }, { cid, rev }],
    "sync.getRecord": [{ did, ...record }, bytes, car],
    "sync.listBlobs": [
      { did, limit: 1 },
      { cursor: cid, cids: [cid] },
    ],
    "sync.getCheckout": [{ did }, bytes, car],
    "sync.getHead": [{ did }, { root: cid }],
    "space.getRepo": [inSpace, bytes, star],
    "space.getBlob": [{ ...inSpace, cid }, bytes, "image/png"],
    "space.getLatestCommit": [inSpace, commit({ $bytes: "AP+ACg0" })],
    "space.getRecord": [
      { ...inSpace, ...record },
      { uri: `${space}/${did}/${record.collection}/${rev}`, cid, value: {} },
    ],
    "space.listBlobs": [inSpace, { cids: [] }],
    "space.listRecords": [
      { ...inSpace, excludeValues: true },
      { records: [{ ...record, cid }] },
    ],
    "space.listRepoOps": [
      { ...inSpace, since: rev, limit: 1 },
      {
        ops: [{ rev, ...record, cid, prev: null, value: {} }],
        cursor: `${rev}/0`,
        ...commit({ $bytes: "AP+ACg0" }),
      },
    ],
  };
  const { answer } = world.stock;
  t.after(() => {
    world.stock.answer = answer;
  });
  for (const [name, [query, body, type = "application/json"]] of Object.entries(
    answers,
  )) {
    const nsid = `com.atproto.${name}`;
    protocol.assertValidXrpcParams(nsid, query);
    // The lexicon describes bytes, and JSON has a text for them.
    protocol.assertValidXrpcOutput(
      nsid,
      body.commit ? { ...body, ...commit(bytes) } : body,
    );
    world.stock.answer = async () => ({ body, type });
    const { status, headers, text } = await world.request(
      `/xrpc/${nsid}?${new URLSearchParams(query)}`,
      { headers: asAdmin() },
    );
    assert.equal(status, 200, nsid);
    assert.equal(headers["content-type"], type, nsid);
    const sent = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    assert.equal(text, sent.toString("utf8"), nsid);
    forwarded.add(nsid);
  }
  assert.deepEqual([...forwarded], Object.keys(REPOSITORY_READS));
});

test("temporary methods", async () => {
  const session = await signIn(accounts.alice);
  await succeeds("com.atproto.temp.checkSignupQueue", asSession(session));
  const { ref } = await succeeds(
    "org.hypercerts.entryway.admin.registerScopeReference",
    { ...asAdmin(), body: { scope: "atproto transition:generic" } },
  );
  await succeeds("com.atproto.temp.dereferenceScope", {
    query: { scope: ref },
  });
  await succeeds("com.atproto.temp.requestPhoneVerification", {
    body: { phoneNumber: "+15555550100" },
  });
});

test("error names no other test asserted reach the client through the application's error handler", async () => {
  const karl = await signUp("karl");
  const session = await signIn(karl);
  assert.deepEqual(
    await refused("com.atproto.server.confirmEmail", {
      ...asSession(session),
      body: { email: "other@example.com", token: "id.12345678" },
    }),
    { status: 400, error: "InvalidEmail" },
  );

  let since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailUpdate", {
    method: "POST",
    ...asSession(session),
  });
  const update = (token) => ({
    ...asSession(session),
    body: { email: "karl-new@example.com", token },
  });
  assert.deepEqual(
    await refused(
      "com.atproto.server.updateEmail",
      update("unknown-challenge.12345678"),
    ),
    { status: 400, error: "InvalidToken" },
  );
  const emailToken = tokenIn(await mailAfter(since, karl.email));
  await expire(emailToken);
  assert.deepEqual(
    await refused("com.atproto.server.updateEmail", update(emailToken)),
    { status: 400, error: "ExpiredToken" },
  );

  since = world.mails.length;
  await succeeds("com.atproto.server.requestPasswordReset", {
    body: { email: karl.email },
  });
  const resetToken = tokenIn(await mailAfter(since, karl.email));
  await expire(resetToken);
  assert.deepEqual(
    await refused("com.atproto.server.resetPassword", {
      body: { token: resetToken, password: `${password} once more` },
    }),
    { status: 400, error: "ExpiredToken" },
  );

  since = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(session),
  });
  const deleteToken = tokenIn(await mailAfter(since, karl.email));
  await expire(deleteToken);
  assert.deepEqual(
    await refused("com.atproto.server.deleteAccount", {
      body: { did: karl.did, password, token: deleteToken },
    }),
    { status: 400, error: "ExpiredToken" },
  );
});

test("refusals, declared by the lexicons or listed as differences", async () => {
  const { alice } = accounts;
  const session = await signIn(alice);
  const since = world.mails.length;
  await succeeds("org.hypercerts.entryway.signup.requestCode", {
    body: { email: "newcomer@example.com" },
  });
  const code = otpIn(await mailAfter(since, "newcomer@example.com"));
  const newcomer = (extra) => ({
    body: {
      email: "newcomer@example.com",
      handle: "newcomer.example.test",
      password,
      verificationCode: code,
      ...extra,
    },
  });
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(session),
    body: { name: "refusals" },
  });
  const appSession = await succeeds("com.atproto.server.createSession", {
    body: { identifier: alice.email, password: appPassword.password },
  });
  const mallory = await signUp("mallory");
  const takedown = {
    subject: { $type: "com.atproto.admin.defs#repoRef", did: mallory.did },
    takedown: { applied: true },
  };
  // The PDS is down for the one call that carries the takedown to it.
  world.stock.failNext("com.atproto.admin.updateSubjectStatus");
  const olga = await signUp("olga");
  world.stock.failNext("com.atproto.admin.deleteAccount");
  world.stock.failNext("com.atproto.admin.getAccountInfos");
  const unknown = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
  const refusals = [
    [
      "server.createAccount",
      newcomer({ verificationCode: "00000000" }),
      400,
      "InvalidToken",
    ],
    [
      "server.createAccount",
      newcomer({ email: "not an email" }),
      400,
      "InvalidEmail",
    ],
    [
      "server.createAccount",
      newcomer({ handle: alice.handle }),
      409,
      "HandleNotAvailable",
    ],
    [
      "server.createSession",
      { body: { identifier: alice.email, password: "wrong wrong wrong" } },
      401,
      "AuthenticationRequired",
    ],
    ["server.getSession", {}, 401, "AuthRequired"],
    [
      "server.getSession",
      { authorization: "Bearer nonsense" },
      401,
      "InvalidToken",
    ],
    ["server.createInviteCode", { body: { useCount: 1 } }, 401, "AuthRequired"],
    [
      "server.createAppPassword",
      { ...asSession(appSession), body: { name: "escalation" } },
      403,
      "InsufficientScope",
    ],
    [
      "server.resetPassword",
      { body: { token: "id.12345678", password: "short" } },
      400,
      "InvalidPassword",
    ],
    [
      "server.reserveSigningKey",
      { body: { pdsId: "untrusted" } },
      409,
      "AccountUnavailable",
    ],
    [
      "identity.resolveHandle",
      { query: { handle: "nobody.example.test" } },
      400,
      "HandleNotFound",
    ],
    [
      "identity.updateHandle",
      { ...asSession(session), body: { handle: "grace.example.test" } },
      409,
      "HandleNotAvailable",
    ],
    [
      "identity.signPlcOperation",
      { ...asSession(session), body: { token: "00000000" } },
      400,
      "InvalidToken",
    ],
    [
      "admin.updateAccountPassword",
      { ...asAdmin(), body: { did: alice.did, password: "short" } },
      400,
      "InvalidPassword",
    ],
    [
      "admin.getSubjectStatus",
      { ...asAdmin(), query: { did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz" } },
      404,
      "AccountNotFound",
    ],
    [
      "temp.requestPhoneVerification",
      { body: { phoneNumber: "nope" } },
      400,
      "InvalidPhoneNumber",
    ],
    [
      "temp.dereferenceScope",
      { query: { scope: "ref:unknown" } },
      400,
      "InvalidScopeReference",
    ],
    ["admin.updateSubjectStatus", { body: takedown }, 401, "AuthRequired"],
    [
      "admin.updateSubjectStatus",
      {
        ...asAdmin(),
        body: {
          ...takedown,
          subject: {
            $type: "com.atproto.admin.defs#repoBlobRef",
            did: unknown,
            cid,
          },
        },
      },
      400,
      "NotFound",
    ],
    [
      "admin.getSubjectStatus",
      { ...asAdmin(), query: { did: alice.did, blob: cid } },
      400,
      "NotFound",
    ],
    ...Object.entries(REPOSITORY_READS).flatMap(([nsid, { account }]) => {
      const name = nsid.slice("com.atproto.".length);
      return [[name, { query: { [account]: alice.did } }, 401, "AuthRequired"]];
    }),
    ...["sync.getCheckout", "sync.getHead"].map((name) => [
      name,
      { ...asAdmin(), query: { did: unknown } },
      400,
      "RepoNotFound",
    ]),
    [
      "admin.getSubjectStatus",
      { query: { did: mallory.did } },
      401,
      "AuthRequired",
    ],
    [
      "admin.updateSubjectStatus",
      { ...asAdmin(), body: takedown },
      503,
      "PdsTakedownPending",
    ],
    [
      "admin.getAccountInfo",
      { ...asAdmin(), query: { did: alice.did } },
      503,
      "UpstreamUnavailable",
    ],
    [
      "admin.getAccountInfo",
      { ...asAdmin(), query: { did: unknown } },
      400,
      "NotFound",
    ],
    [
      "admin.getAccountInfo",
      { query: { did: alice.did } },
      401,
      "AuthRequired",
    ],
    ["admin.getAccountInfos", {}, 401, "AuthRequired"],
    ["admin.searchAccounts", {}, 401, "AuthRequired"],
    ["admin.getInviteCodes", {}, 401, "AuthRequired"],
    ["server.createInviteCodes", { body: {} }, 401, "AuthRequired"],
    [
      "server.createInviteCodes",
      {
        ...asAdmin(),
        body: { codeCount: 1, useCount: 1, forAccounts: [unknown] },
      },
      400,
      "AccountNotFound",
    ],
    ["admin.disableInviteCodes", { body: {} }, 401, "AuthRequired"],
    ["admin.disableAccountInvites", { body: {} }, 401, "AuthRequired"],
    [
      "admin.disableAccountInvites",
      { ...asAdmin(), body: { account: unknown } },
      404,
      "AccountNotFound",
    ],
    ["admin.enableAccountInvites", { body: {} }, 401, "AuthRequired"],
    [
      "admin.enableAccountInvites",
      { ...asAdmin(), body: { account: unknown } },
      404,
      "AccountNotFound",
    ],
    ["admin.updateAccountHandle", { body: {} }, 401, "AuthRequired"],
    [
      "admin.updateAccountHandle",
      { ...asAdmin(), body: { did: unknown, handle: "x.example.test" } },
      404,
      "AccountNotFound",
    ],
    [
      "admin.updateAccountHandle",
      { ...asAdmin(), body: { did: alice.did, handle: "ab.example.test" } },
      400,
      "InvalidHandle",
    ],
    [
      "admin.updateAccountHandle",
      { ...asAdmin(), body: { did: alice.did, handle: "grace.example.test" } },
      409,
      "HandleNotAvailable",
    ],
    ["admin.deleteAccount", { body: { did: olga.did } }, 401, "AuthRequired"],
    [
      "admin.deleteAccount",
      { ...asAdmin(), body: { did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz" } },
      404,
      "AccountNotFound",
    ],
    [
      "admin.deleteAccount",
      { ...asAdmin(), body: { did: olga.did } },
      503,
      "PdsDeletionPending",
    ],
  ];
  for (const [name, options, status, error] of refusals)
    assert.deepEqual(
      await refused(`com.atproto.${name}`, options),
      { status, error },
      name,
    );
});

test("every served com.atproto method has a lexicon and a checked success answer", () => {
  const served = servedMethods(world.app);
  assert.ok(served.size > 0);
  const lexiconType = { get: "query", post: "procedure" };
  const problems = [];
  for (const [nsid, verbs] of served) {
    const type = protocol.getDef(nsid)?.type;
    if (!type)
      problems.push(`${nsid}: no lexicon in @atproto/pds ${protocol.version}`);
    else if (verbs.some((verb) => lexiconType[verb] !== type))
      problems.push(`${nsid}: served as ${verbs} but the lexicon is a ${type}`);
    if (!conformance.exercised.has(nsid) && !forwarded.has(nsid))
      problems.push(`${nsid}: no success answer was checked`);
  }
  assert.deepEqual(problems, []);
});

test("every difference from the lexicons is listed, and every listed one still happens", () => {
  const observed = new Set(conformance.violations);
  assert.deepEqual(conformance.unexplained(), []);
  assert.deepEqual(
    [...differentErrors.keys()].filter((violation) => !observed.has(violation)),
    [],
    "listed differences no request produces",
  );
  assert.deepEqual(
    [...differentOutput.keys()].filter(
      (nsid) => !conformance.unlistedOutput.has(nsid),
    ),
    [],
    "listed answers no request produces",
  );
});

// The stand-in PDS answers every method itself, so checkAccountStatus and
// reserveSigningKey above relay what it says and show only that Entryway passes
// a conforming answer on. What this checks is what Entryway sends the PDS.
test("Entryway's requests to the PDS conform to the PDS's lexicons", () => {
  assert.deepEqual(world.stock.violations, []);
});
