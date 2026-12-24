import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { newAdminKey } from "../../dist/src/database/admin-key-digest.js";
import { SHARED_PASSWORD_ACTOR } from "../../dist/src/accounts/admin-audit.js";
import {
  commandOf,
  GATEWAY_METHODS,
} from "../../dist/src/http/admin-gateway-commands.js";
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";
import { createAdminKeyStore } from "../../dist/src/database/drizzle/admin-keys.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { createChangeProbes } from "../support/change-probes.mjs";
import { loadInputShapes } from "../support/lexicons.mjs";
import {
  bearer,
  createProtocolWorld,
  password as userPassword,
} from "../support/protocol-world.mjs";
import { newDelegate, openGrant } from "../support/ucan-client.mjs";

// Delegated admin keys on the stock methods of the real application, with a
// secret and for a `did:key`. What only the second kind has is in
// `admin-ucan.test.mjs`. What the store decides is in `admin-keys.test.mjs`, and that no other route takes a
// key is in `xrpc-security.test.mjs`.

const ADMIN = "org.hypercerts.entryway.admin.";
const FLEET = "did:plc:administratoraaaaaaaaaaa";
const UNKNOWN = "did:plc:nobodynobodynobodynobody";
const [HERE, ELSEWHERE] = ["pds1", "pds2"];
const DAY = 24 * 60 * 60_000;

const NOT_YOURS = {
  status: 403,
  body: {
    error: "Forbidden",
    message: "This account is not on a PDS you administer",
  },
};
const HAS_ROLE = {
  status: 403,
  body: {
    error: "Forbidden",
    message:
      "This account has a role in the admin console, so this needs a fleet administrator",
  },
};
const REFUSED = {
  status: 401,
  body: {
    error: "AuthRequired",
    message: "Administrator credentials required",
  },
};
const NOT_THAT_REQUEST = {
  status: 403,
  body: {
    error: "Forbidden",
    message: "This key does not allow that request",
  },
};
const NOT_ALLOWED = {
  status: 403,
  body: {
    error: "Forbidden",
    message: "This key does not allow that method",
  },
};

let world, admins, groups, keys;
let forgetRequests, auditOf, everything, watchPds, place, interrupted;
let counter = 0;
before(async () => {
  world = await createProtocolWorld({
    adminUcanSigner: await UcanRootSigner.fromHex(
      randomBytes(32).toString("hex"),
    ),
  });
  ({ forgetRequests, auditOf, everything, watchPds, place, interrupted } =
    createChangeProbes(world));
  admins = createAdminStore(world.db);
  groups = createOperatorGroupStore(world.db);
  keys = createAdminKeyStore(world.db);
  await admins.addAdmin(FLEET, null);
});
after(async () => {
  await world?.close();
});

const newAccount = async () => {
  await forgetRequests();
  return world.signUp(`keyed${(counter += 1)}`);
};
const run = (name, body) =>
  world.succeeds(`${ADMIN}${name}`, { ...world.asAdmin(), body });
const basic = (password) =>
  `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
/** The header for a request. The credential is a password, or a function that
 * signs the request. */
const authorizationBy = async (credential, { nsid, body, query }) =>
  typeof credential === "string"
    ? basic(credential)
    : credential({ command: commandOf(nsid), input: body ?? query ?? {} });
/** What a request answers, without its headers. */
const ask = async (credential, { nsid, ...options }) => {
  const { status, body } = await world.call(nsid, {
    ...options,
    authorization: await authorizationBy(credential, { nsid, ...options }),
  });
  return { status, body };
};
/** A key that the shared password creates, for all methods when no preset is
 * named. */
const newKey = async ({ hostId = HERE, preset = "full" } = {}) => {
  const { key, secret } = await run("createAdminKey", {
    hostId,
    label: "a tool",
    preset,
    expiresAt: Date.now() + DAY,
  });
  return { ...key, secret };
};
/** What a tool has of the key that `create` makes for its `did:key`. */
const grantBy = async (create) => {
  const delegate = await newDelegate();
  const created = await create({ audienceDid: delegate.did });
  const { authorize } = await openGrant(delegate, created);
  return { ...created.keys[0], secret: authorize };
};
/** The same key as `newKey` makes, for a `did:key`. */
const newGrant = () =>
  grantBy((audience) =>
    run("createAdminKey", {
      hostId: HERE,
      label: "a tool that signs",
      preset: "full",
      expiresAt: Date.now() + DAY,
      ...audience,
    }),
  );
/** The headers of a new browser session of `did`. */
const signedInAs = async (did) => {
  const session = await admins.createSession({
    did,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
  return {
    cookie: `entryway_admin_session=${session.id}`,
    "x-admin-csrf": session.csrf,
  };
};
const createAs = async (did, audience = {}) =>
  world.succeeds(`${ADMIN}createAdminKey`, {
    headers: await signedInAs(did),
    body: {
      hostId: HERE,
      label: "a tool",
      preset: "full",
      expiresAt: Date.now() + DAY,
      ...audience,
    },
  });
/** A key made in the browser session of `did`. */
const newKeyOf = async (did) => {
  const { key, secret } = await createAs(did);
  return { ...key, secret };
};
const newGrantOf = (did) => grantBy((audience) => createAs(did, audience));
/** An operator of `HERE`, alone in a group. */
const newOperator = async () => {
  const did = `did:plc:operator${(counter += 1)}`;
  const { id: group } = await groups.create(
    { name: did, description: null },
    null,
  );
  await groups.addMember(group, did, null);
  await groups.grantHost(group, HERE, null);
  return { did, group };
};

const subject = (did) => ({ $type: "com.atproto.admin.defs#repoRef", did });
const RECORD = "com.atproto.repo.strongRef";
const BLOB = "com.atproto.admin.defs#repoBlobRef";
const CID = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const BLOB_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const uriOf = (did) => `at://${did}/app.bsky.feed.post/3jzfcijpj2z2a`;
const recordOf = (did) => ({ $type: RECORD, uri: uriOf(did), cid: CID });
const blobOf = (did) => ({ $type: BLOB, did, cid: BLOB_CID });
/** Gives the account a record and a blob on its PDS. */
const publish = ({ did }, takedown) => {
  world.stock.accounts.get(did).content = {
    [uriOf(did)]: { cid: CID, takedown },
    [BLOB_CID]: { takedown },
  };
};
const contentTakedown = (did, name) =>
  world.stock.accounts.get(did).content[name].takedown;
const accountRow = async (did) =>
  (
    await world.db.read("accounts", {
      where: eq(world.db.tables.accounts.did, did),
    })
  )[0];
/** A name that an account can take, one for each DID. */
const nextHandle = (did) => `next${did.slice(-10)}.example.test`;
const invitesDisabled = async (did) =>
  Boolean(await world.db.get("entryway:invites-disabled", did));
const codesOf = async (did) =>
  (await world.db.list("entryway:invites"))
    .map(({ value }) => value)
    .filter(({ forAccount }) => forAccount === did);

/** Every method that takes a key and names one account, as a request about an
 * account. `isDone` tells whether the request took effect. `by` are the presets
 * besides `full` that allow it. `prepare` makes a new account fit for it.
 * `unknown` is what the shared password is told of an account that does not
 * exist, if not `AccountNotFound`. The other methods have tests of their own. */
const requests = {
  "status read": {
    about: (did) => ({
      nsid: "com.atproto.admin.getSubjectStatus",
      query: { did },
    }),
    by: ["read", "moderation"],
  },
  takedown: {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: subject(did), takedown: { applied: true, ref: "c-1" } },
    }),
    by: ["moderation"],
    record: "admin-takedown",
    isDone: async ({ did }) =>
      (await accountRow(did)).takedown_ref === "c-1" &&
      world.stock.accounts.get(did).takedown.applied,
  },
  "record takedown": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: {
        subject: recordOf(did),
        takedown: { applied: true, ref: "c-2" },
      },
    }),
    by: ["moderation"],
    record: "admin-content-takedown",
    unknown: "NotFound",
    prepare: publish,
    isDone: ({ did }) => contentTakedown(did, uriOf(did))?.ref === "c-2",
  },
  "blob takedown": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: blobOf(did), takedown: { applied: true, ref: "c-3" } },
    }),
    by: ["moderation"],
    record: "admin-content-takedown",
    unknown: "NotFound",
    prepare: publish,
    isDone: ({ did }) => contentTakedown(did, BLOB_CID)?.ref === "c-3",
  },
  "record restored": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: recordOf(did), takedown: { applied: false } },
    }),
    by: ["moderation"],
    record: "admin-content-takedown",
    unknown: "NotFound",
    prepare: (account) => publish(account, { applied: true, ref: "c-4" }),
    isDone: ({ did }) => contentTakedown(did, uriOf(did)).applied === false,
  },
  "record status": {
    about: (did) => ({
      nsid: "com.atproto.admin.getSubjectStatus",
      query: { uri: uriOf(did) },
    }),
    by: ["read", "moderation"],
    unknown: "NotFound",
    prepare: publish,
  },
  "blob status": {
    about: (did) => ({
      nsid: "com.atproto.admin.getSubjectStatus",
      query: { did, blob: BLOB_CID },
    }),
    by: ["read", "moderation"],
    unknown: "NotFound",
    prepare: publish,
  },
  deactivation: {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: subject(did), deactivated: { applied: true } },
    }),
    by: ["moderation"],
    record: "admin-deactivate",
    isDone: async ({ did }) =>
      (await accountRow(did)).status === "deactivated" &&
      !world.stock.accounts.get(did).active,
  },
  "email change": {
    about: (account) => ({
      nsid: "com.atproto.admin.updateAccountEmail",
      body: { account, email: "changed.by.key@example.com" },
    }),
    by: ["account-write"],
    record: "admin-email-change",
    isDone: async ({ did }) =>
      (await accountRow(did)).email === "changed.by.key@example.com",
  },
  "password set": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateAccountPassword",
      body: { did, password: "a password that a key set" },
    }),
    by: ["account-write"],
    record: "admin-password-set",
    isDone: async ({ did }) =>
      (
        await world.call("com.atproto.server.createSession", {
          body: { identifier: did, password: "a password that a key set" },
        })
      ).status === 200,
  },
  mail: {
    about: (recipientDid) => ({
      nsid: "com.atproto.admin.sendEmail",
      body: { recipientDid, senderDid: FLEET, content: "A notice by key" },
    }),
    by: ["account-write"],
    record: "admin-mail",
    isDone: async ({ email }) =>
      world.mails.some(
        ({ recipient, text }) =>
          recipient === email && text.includes("A notice by key"),
      ),
  },
  deletion: {
    about: (did) => ({
      nsid: "com.atproto.admin.deleteAccount",
      body: { did },
    }),
    by: ["account-write"],
    record: "admin-delete",
    isDone: async ({ did }) =>
      (await accountRow(did)).status === "deleted" &&
      !world.stock.accounts.has(did),
  },
  "invite code": {
    about: (forAccount) => ({
      nsid: "com.atproto.server.createInviteCode",
      body: { useCount: 1, forAccount },
    }),
    by: ["invite"],
    isDone: async ({ did }) =>
      (await codesOf(did)).map(({ hostId }) => hostId).join() === HERE,
  },
  "invite codes": {
    about: (did) => ({
      nsid: "com.atproto.server.createInviteCodes",
      body: { codeCount: 2, useCount: 1, forAccounts: ["admin", did] },
    }),
    by: ["invite"],
    isDone: async ({ did }) =>
      (await codesOf(did)).map(({ hostId }) => hostId).join() ===
      [HERE, HERE].join(),
  },
  "invites disabled": {
    about: (account) => ({
      nsid: "com.atproto.admin.disableAccountInvites",
      body: { account, note: "a note" },
    }),
    by: ["invite"],
    record: "admin-invites-disabled",
    isDone: ({ did }) => invitesDisabled(did),
  },
  "invites enabled": {
    about: (account) => ({
      nsid: "com.atproto.admin.enableAccountInvites",
      body: { account },
    }),
    by: ["invite"],
    record: "admin-invites-enabled",
    prepare: ({ did }) =>
      world.succeeds("com.atproto.admin.disableAccountInvites", {
        ...world.asAdmin(),
        body: { account: did },
      }),
    isDone: async ({ did }) => !(await invitesDisabled(did)),
  },
  "account details": {
    about: (did) => ({
      nsid: "com.atproto.admin.getAccountInfo",
      query: { did },
    }),
    by: ["read"],
    unknown: "NotFound",
  },
  "handle change": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateAccountHandle",
      body: { did, handle: nextHandle(did) },
    }),
    by: ["account-write"],
    record: "admin-handle-change",
    isDone: async ({ did }) =>
      (await accountRow(did)).handle === nextHandle(did) &&
      world.stock.accounts.get(did).handle === nextHandle(did) &&
      world.directory.get(did).at(-1).alsoKnownAs[0] ===
        `at://${nextHandle(did)}`,
  },
  "session revocation": {
    about: (did) => ({ nsid: `${ADMIN}revokeAccountSessions`, body: { did } }),
    by: ["account-write"],
    record: "admin-sessions-revoked",
    isDone: async ({ accessJwt }) =>
      (
        await world.call("com.atproto.server.getSession", {
          authorization: bearer(accessJwt),
        })
      ).status !== 200,
  },
};
/** A new account that the request can change. */
const accountFor = async ({ prepare }) => {
  const account = await newAccount();
  await prepare?.(account);
  return account;
};
const changes = Object.entries(requests).filter(([, { isDone }]) => isDone);
/** Two accounts cannot have the address that the email change sets. */
const releaseAddress = async (did) => {
  if ((await accountRow(did)).email === "changed.by.key@example.com")
    await run("updateAccountEmail", {
      did,
      email: `released${(counter += 1)}@example.com`,
    });
};

test("a key does each thing to an account of its PDS, and the record names the key", async (t) => {
  const operator = await newOperator();
  for (const [creator, key] of [
    [null, await newKey()],
    [operator.did, await newKeyOf(operator.did)],
    [null, await newGrant()],
    [operator.did, await newGrantOf(operator.did)],
  ])
    for (const [name, request] of Object.entries(requests))
      await t.test(
        `${name}, ${key.label} of ${creator ?? "the password"}`,
        async () => {
          const { about, isDone, record } = request;
          const account = await accountFor(request);
          const recorded = async () =>
            (await auditOf(account.did)).map(
              ({ type, actorDid, actorRole, keyId }) => ({
                type,
                actorDid,
                actorRole,
                keyId,
              }),
            );
          const prepared = await recorded();
          const answer = await ask(key.secret, about(account.did));
          assert.equal(answer.status, 200, JSON.stringify(answer.body));
          if (isDone) assert.ok(await isDone(account));
          const by = {
            actorDid: creator,
            actorRole: "delegated-key",
            keyId: key.id,
          };
          assert.deepEqual(await recorded(), [
            ...prepared,
            ...(record ? [{ type: record, ...by }] : []),
          ]);
          if (name === "invite code") {
            const [code] = await codesOf(account.did);
            assert.deepEqual(
              [code.createdByDid, code.createdByRole, code.createdByKeyId],
              [creator, by.actorRole, key.id],
            );
            const { codes } = await world.succeeds(`${ADMIN}listInviteCodes`, {
              ...world.asAdmin(),
              query: { hostId: HERE },
            });
            const listed = codes.find(
              ({ forAccount }) => forAccount === account.did,
            );
            assert.equal(listed.createdByKeyId, key.id);
          }
          if (name === "email change") await releaseAddress(account.did);
        },
      );
});

test("an account elsewhere and an unknown one get one refusal from a key, and nothing changes", async (t) => {
  const [key, grant] = [await newKey(), await newGrant()];
  for (const [name, request] of Object.entries(requests))
    await t.test(name, async (sub) => {
      const { about, unknown: missing = "AccountNotFound" } = request;
      const { did, handle } = await accountFor(request);
      await place(did, ELSEWHERE);
      const calls = watchPds(sub);
      const before = await everything();
      for (const named of [did, UNKNOWN])
        for (const { secret } of [key, grant])
          assert.deepEqual(await ask(secret, about(named)), NOT_YOURS, named);
      if (name === "email change")
        for (const named of [handle, "nobody.example.test"])
          assert.deepEqual(
            await ask(key.secret, about(named)),
            NOT_YOURS,
            named,
          );
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
      // The shared password still learns that the account does not exist.
      const unknown = await ask(world.config.adminPassword, about(UNKNOWN));
      assert.equal(unknown.body.error, missing);
      assert.deepEqual(await everything(), before);
    });
});

/** Valid values for what the repository reads need besides the account. */
const OTHER_PARAMETERS = {
  space: `at:space/${FLEET}/com.example.space/main`,
  cid: CID,
  cids: [CID],
  collection: "app.bsky.feed.post",
  rkey: "3jzfcijpj2z2a",
};
/** Each input that names `account` in one field that is a DID in the lexicon,
 * with the name of the field. */
function inputsNaming(account, shape) {
  if (shape.byType)
    return Object.entries(shape.byType).flatMap(([$type, inner]) =>
      inputsNaming(account, inner).map(({ field, input }) => ({
        field,
        input: { $type, ...input },
      })),
    );
  const others = Object.fromEntries(
    Object.entries(OTHER_PARAMETERS).filter(([name]) => name in shape),
  );
  return Object.entries(shape).flatMap(([name, inner]) => {
    const found =
      typeof inner === "object"
        ? inputsNaming(account, inner)
        : inner === "did"
          ? [{ field: name, input: account }]
          : inner === "dids"
            ? [{ field: name, input: [account] }]
            : [];
    return found.map(({ field, input }) => ({
      field,
      input: { ...others, [name]: input },
    }));
  });
}

test("no method takes a handle where its lexicon has a DID, whoever asks", async (t) => {
  const { handle } = await newAccount();
  const lexiconShape = await loadInputShapes();
  const callers = {
    "a key with a secret": (await newKey()).secret,
    "a grant": (await newGrant()).secret,
    "the shared password": world.config.adminPassword,
  };
  const calls = watchPds(t);
  const before = await everything();
  let refused = 0;
  for (const [nsid] of GATEWAY_METHODS)
    for (const { field, input } of inputsNaming(handle, lexiconShape(nsid))) {
      const isQuery = /\.(get|list|search)[A-Z]/.test(nsid);
      // One value of a list in a query is signed as a text.
      const inQuery = Object.fromEntries(
        Object.entries(input).map(([name, value]) => [name, String(value)]),
      );
      const request = isQuery
        ? { nsid, query: inQuery }
        : { nsid, body: input };
      for (const [name, credential] of Object.entries(callers)) {
        const { status, body } = await ask(credential, request);
        const about = `${nsid} ${JSON.stringify(input)} by ${name}`;
        assert.deepEqual([status, body.error], [400, "InvalidRequest"], about);
        assert.match(body.message, new RegExp(`\\b${field}\\b`, "i"), about);
        refused += 1;
      }
    }
  assert.ok(refused > 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(await everything(), before);

  // An empty value in a query is none, as at the stock PDS.
  const { did } = await newAccount();
  publish({ did });
  const { status } = await ask(callers["the shared password"], {
    nsid: "com.atproto.admin.getSubjectStatus",
    query: { uri: uriOf(did), did: "" },
  });
  assert.equal(status, 200);
});

test("a handle names an account where the lexicon allows it, but not with a grant", async () => {
  const { did, handle } = await newAccount();
  const [{ secret }, grant] = [await newKey(), await newGrant()];
  const { about } = requests["email change"];
  const before = await everything();
  assert.deepEqual(await ask(grant.secret, about(handle)), NOT_THAT_REQUEST);
  assert.deepEqual(
    await ask(grant.secret, {
      nsid: "com.atproto.admin.disableInviteCodes",
      body: { accounts: [did, handle] },
    }),
    NOT_THAT_REQUEST,
  );
  assert.deepEqual(await everything(), before);
  for (const credential of [secret, world.config.adminPassword]) {
    assert.equal((await ask(credential, about(handle))).status, 200);
    assert.ok(await requests["email change"].isDone({ did }));
    await releaseAddress(did);
  }
});

test("an operator who becomes a fleet administrator during the request makes and ends no key", async (t) => {
  const { did: audienceDid } = await newDelegate();
  const { id: here } = await newKey();
  const { id: elsewhere } = await newKey({ hostId: ELSEWHERE });
  const key = {
    hostId: HERE,
    label: "a tool",
    preset: "read",
    expiresAt: Date.now() + DAY,
  };
  const NO_PDS = {
    error: "Forbidden",
    message: "That PDS is not one you administer",
  };
  for (const [name, method, body] of [
    ["a key", "createAdminKey", key],
    ["a grant", "createAdminKey", { ...key, audienceDid }],
    ["the end of a key", "revokeAdminKey", { keyId: here }],
    ["the end of a key elsewhere", "revokeAdminKey", { keyId: elsewhere }],
  ])
    await t.test(name, async () => {
      const stored = async () =>
        (await world.db.read("delegated_admin_keys")).sort((a, b) =>
          a.id < b.id ? -1 : 1,
        );
      const before = await stored();
      let refusals = 0;
      for (let position = 1; ; position += 1) {
        const { did } = await newOperator();
        const headers = await signedInAs(did);
        const answer = await interrupted(
          position,
          () => admins.addAdmin(did, FLEET),
          () => world.call(`${ADMIN}${method}`, { headers, body }),
        );
        if (answer === undefined) break;
        // Before the session was read, the promotion has ended it.
        if (answer.status !== 401) {
          assert.deepEqual([answer.status, answer.body], [403, NO_PDS]);
          refusals += 1;
        }
        assert.deepEqual(await stored(), before);
      }
      assert.ok(refusals > 0);
    });
});

test("a code by a key for no account is bound to the key's PDS, and one by the password to none", async () => {
  const { secret } = await newKey({ preset: "invite" });
  const create = async (password) => {
    const { status, body } = await ask(password, {
      nsid: "com.atproto.server.createInviteCode",
      body: { useCount: 1 },
    });
    assert.equal(status, 200);
    return world.db.get("entryway:invites", body.code);
  };
  assert.equal((await create(secret)).hostId, HERE);
  assert.equal((await create(world.config.adminPassword)).hostId, null);
});

test("a key is refused for each method that its capabilities do not cover", async (t) => {
  for (const preset of ["read", "account-write", "moderation", "invite"])
    await t.test(preset, async () => {
      const { secret } = await newKey({ preset });
      const allowed = [];
      for (const [name, request] of Object.entries(requests)) {
        const { about, by } = request;
        const account = await accountFor(request);
        const before = await everything();
        const answer = await ask(secret, about(account.did));
        if (by.includes(preset)) {
          assert.equal(answer.status, 200, name);
          allowed.push(name);
          if (name === "email change") await releaseAddress(account.did);
          const { did } = await accountFor(request);
          await place(did, ELSEWHERE);
          const untouched = await everything();
          assert.deepEqual(await ask(secret, about(did)), NOT_YOURS, name);
          assert.deepEqual(await everything(), untouched, name);
          continue;
        }
        assert.deepEqual(answer, NOT_ALLOWED, name);
        // The same for an account that the key could not reach either.
        assert.deepEqual(await ask(secret, about(UNKNOWN)), NOT_ALLOWED, name);
        assert.deepEqual(await everything(), before, name);
      }
      assert.ok(allowed.length > 0);
    });
});

/** Each way in which a key ends, or an account leaves its PDS. `prepare`
 * answers with a new key and what takes its right away. */
const losses = {
  "a revoked key": async () => {
    const key = await newKey();
    return { key, lose: () => run("revokeAdminKey", { keyId: key.id }) };
  },
  "a revoked key of a did:key": async () => {
    const key = await newGrant();
    return { key, lose: () => run("revokeAdminKey", { keyId: key.id }) };
  },
  "an expired key": async () => {
    const key = await newKey();
    const table = world.db.tables.delegated_admin_keys;
    return {
      key,
      lose: () =>
        world.db.update(
          "delegated_admin_keys",
          { expires_at: 1 },
          eq(table.id, key.id),
        ),
    };
  },
  "a revoked grant": async () => {
    const { did, group } = await newOperator();
    return {
      key: await newKeyOf(did),
      lose: () => groups.revokeHost(group, HERE, null),
    };
  },
  "a removed member": async () => {
    const { did, group } = await newOperator();
    return {
      key: await newKeyOf(did),
      lose: () => groups.removeMember(group, did, null),
    };
  },
  "a deleted group": async () => {
    const { did, group } = await newOperator();
    return { key: await newKeyOf(did), lose: () => groups.remove(group, null) };
  },
  "a deleted group, for a key of a did:key": async () => {
    const { did, group } = await newOperator();
    return {
      key: await newGrantOf(did),
      lose: () => groups.remove(group, null),
    };
  },
  "a removed fleet administrator": async () => {
    const did = `did:plc:formeradmin${(counter += 1)}`;
    await admins.addAdmin(did, null);
    return {
      key: await newKeyOf(did),
      lose: () => admins.removeAdmin(did, null),
    };
  },
  "a fleet administrator who is only an operator now": async () => {
    const { did } = await newOperator();
    await admins.addAdmin(did, null);
    return {
      key: await newKeyOf(did),
      lose: () => admins.removeAdmin(did, null),
    };
  },
  "an account that moves to another PDS": async (did) => ({
    key: await newKey(),
    lose: () => place(did, ELSEWHERE),
    restore: () => place(did, HERE),
    refusal: NOT_YOURS,
  }),
};
const admitted = [
  "deactivation",
  "email change",
  "password set",
  "deletion",
  "handle change",
  "session revocation",
];
/** Tries a change by a key once for each moment of the request at which `lose`
 * can take its authorization away, up to the one at which the change is made.
 * Until then each try is refused and changes nothing. */
async function assertStoppedUntilMade(t, name, request, prepare) {
  const { about, isDone, record } = request;
  const account = await accountFor(request);
  const { did } = account;
  const calls = watchPds(t);
  const before = await everything();
  // What is stored to admit a change is not the change yet.
  const isMade = async () =>
    record
      ? (await auditOf(did)).some(({ type }) => type === record)
      : isDone(account);
  let refusals = 0;
  let answer;
  for (let position = 1; ; position += 1) {
    const { key, lose, restore, refusal = REFUSED } = await prepare(did);
    let made = false;
    answer = await interrupted(
      position,
      async () => {
        made = await isMade();
        if (!made) await lose();
      },
      () => ask(key.secret, about(did)),
    );
    if (answer === undefined || made) {
      await keys.revoke(key.id, SHARED_PASSWORD_ACTOR);
      break;
    }
    assert.deepEqual(answer, refusal, `before transaction ${position}`);
    assert.deepEqual(await ask(key.secret, about(did)), refusal);
    await restore?.();
    await keys.revoke(key.id, SHARED_PASSWORD_ACTOR);
    assert.deepEqual(calls, []);
    assert.deepEqual(await everything(), before);
    refusals += 1;
  }
  // Before the use of the key was written, before the change, and for a
  // change that is admitted first, before and after its admission.
  const moments = admitted.includes(name) ? 4 : 2;
  assert.ok(refusals >= moments, `${refusals} refusals`);
  // The last request, which nothing interrupted in time, made the change.
  assert.ok(await isDone(account));
  if (name === "email change") await releaseAddress(did);
}
for (const [loss, prepare] of Object.entries(losses))
  test(`${loss} stops a key at its next request, and during one before the change is made`, async (t) => {
    for (const [name, request] of changes)
      await t.test(name, (sub) =>
        assertStoppedUntilMade(sub, name, request, prepare),
      );
  });

/** What an account with a role in the console cannot have done to it by a key. */
const isProtected = ([name]) =>
  ["email change", "password set", "deletion"].includes(name);
/** The keys that could do it, whoever made them. */
const makers = {
  "the password": () => newKey(),
  "the password, for a did:key": () => newGrant(),
  "a fleet administrator": () => newKeyOf(FLEET),
  "an operator": async () => newKeyOf((await newOperator()).did),
};
/** The roles that an account can have. */
const roles = {
  "a fleet administrator": (did) => admins.addAdmin(did, FLEET),
  "an operator of another PDS": async (did) => {
    const name = `of ${did}`;
    const { id } = await groups.create({ name, description: null }, null);
    await groups.addMember(id, did, null);
    await groups.grantHost(id, ELSEWHERE, null);
  },
  "a member of a group without a PDS": async (did) => {
    const name = `without a PDS: ${did}`;
    const { id } = await groups.create({ name, description: null }, null);
    await groups.addMember(id, did, null);
  },
};

test("no key sets the password or the address of an account with a role in the console, or deletes it", async (t) => {
  const operations = async () =>
    (await world.db.read("authority_operations")).length;
  for (const [maker, make] of Object.entries(makers))
    for (const [who, giveRole] of Object.entries(roles)) {
      const { secret } = await make();
      for (const [name, request] of changes.filter(isProtected))
        await t.test(`${name} of ${who}, key of ${maker}`, async (sub) => {
          const { did, handle } = await accountFor(request);
          await giveRole(did);
          const calls = watchPds(sub);
          const [before, admittedBefore] = [
            await everything(),
            await operations(),
          ];
          // Only this one takes a handle, and not with a grant.
          const takesHandle =
            name === "email change" && maker !== "the password, for a did:key";
          for (const named of takesHandle ? [did, handle] : [did])
            assert.deepEqual(
              await ask(secret, request.about(named)),
              HAS_ROLE,
              named,
            );
          assert.deepEqual(calls, []);
          assert.deepEqual(await everything(), before);
          assert.equal(await operations(), admittedBefore);
        });
    }
});

test("a key makes every other change to an account with a role in the console", async (t) => {
  const { secret } = await newKey();
  for (const [name, request] of changes.filter((one) => !isProtected(one)))
    await t.test(name, async () => {
      const account = await accountFor(request);
      await roles["a fleet administrator"](account.did);
      const answer = await ask(secret, request.about(account.did));
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.ok(await request.isDone(account));
    });
});

test("an account elsewhere with a role in the console answers a key as an unknown one", async (t) => {
  const { secret } = await newKey();
  for (const [name, request] of changes.filter(isProtected))
    for (const [who, giveRole] of Object.entries(roles))
      await t.test(`${name} of ${who}`, async () => {
        const { did } = await accountFor(request);
        await giveRole(did);
        await place(did, ELSEWHERE);
        for (const named of [did, UNKNOWN])
          assert.deepEqual(await ask(secret, request.about(named)), NOT_YOURS);
      });
});

test("a role that the account gets during the request of a key stops each protected change", async (t) => {
  for (const [name, request] of changes.filter(isProtected))
    await t.test(name, (sub) =>
      assertStoppedUntilMade(sub, name, request, async (did) => ({
        key: await newKey(),
        lose: () => admins.addAdmin(did, FLEET),
        restore: () => admins.removeAdmin(did, null),
        refusal: HAS_ROLE,
      })),
    );
});

test("a key whose maker becomes a fleet administrator during the request makes no protected change to an account with a role", async (t) => {
  for (const [name, request] of changes.filter(isProtected))
    await t.test(name, async (sub) => {
      const { did } = await accountFor(request);
      await admins.addAdmin(did, FLEET);
      const calls = watchPds(sub);
      const before = await everything();
      let refusals = 0;
      for (let position = 1; ; position += 1) {
        const maker = await newOperator();
        const { secret } = await newKeyOf(maker.did);
        const answer = await interrupted(
          position,
          () => admins.addAdmin(maker.did, FLEET),
          () => ask(secret, request.about(did)),
        );
        if (answer === undefined) break;
        assert.deepEqual(answer, HAS_ROLE, `before transaction ${position}`);
        assert.deepEqual(await ask(secret, request.about(did)), HAS_ROLE);
        refusals += 1;
      }
      assert.ok(refusals > 0);
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
    });
});

test("whoever holds a key cannot sign in as an administrator on its PDS", async () => {
  const { did, email } = await newAccount();
  await admins.addAdmin(did, FLEET);
  const { secret } = await newKey();
  const { status } = await ask(secret, requests["password set"].about(did));
  assert.equal(status, 403);
  // Neither of the ways in to the account is the one of the key.
  assert.equal(await requests["password set"].isDone({ did }), false);
  const changed = await ask(secret, requests["email change"].about(did));
  assert.equal(changed.status, 403);
  assert.equal((await accountRow(did)).email, email);
  assert.deepEqual(await auditOf(did), []);
});

test("a refused key gets the answer of a wrong password, whatever is wrong with it", async () => {
  await forgetRequests();
  const { did } = await newAccount();
  const { about } = requests["status read"];
  const key = await newKey();
  assert.equal((await ask(key.secret, about(did))).status, 200);
  const other = newAdminKey();
  const wrongSecret = key.secret.replace(/[^.]+$/, other.secret);
  await run("revokeAdminKey", { keyId: key.id });
  for (const password of [
    key.secret,
    wrongSecret,
    other.key,
    key.id,
    `${key.secret}x`,
    "wrong",
    world.hosts[0].adminPassword,
  ])
    assert.deepEqual(await ask(password, about(did)), REFUSED);
  // The user name is part of the credential.
  const unnamed = await newKey();
  for (const user of ["", "root"]) {
    const credentials = `${user}:${unnamed.secret}`;
    const { status } = await world.call("com.atproto.admin.getSubjectStatus", {
      query: { did },
      authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
    });
    assert.equal(status, 401, user);
  }
});

test("the whole command of a method opens that method only", async () => {
  const { secret } = await run("createAdminKey", {
    hostId: HERE,
    label: "a mailer",
    capabilities: ["/atproto/admin/account/write/send-email"],
    expiresAt: Date.now() + DAY,
  });
  const { did } = await newAccount();
  assert.equal((await ask(secret, requests.mail.about(did))).status, 200);
  for (const name of ["password set", "email change", "deletion"])
    assert.deepEqual(
      await ask(secret, requests[name].about(did)),
      NOT_ALLOWED,
      name,
    );
});

test("many refused keys from one address are not looked up any more, and other requests are not counted", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  await forgetRequests();
  const { about } = requests["status read"];
  const { secret } = await newKey();
  const { read } = world.db;
  let lookups = 0;
  world.db.read = (table, ...rest) => {
    if (table === "delegated_admin_keys") lookups += 1;
    return read.call(world.db, table, ...rest);
  };
  t.after(() => {
    world.db.read = read;
  });
  const status = async (password, request = about(did)) =>
    (await ask(password, request)).status;
  // Neither what a key may do nor what it may not counts as a refused key.
  for (let turn = 0; turn < 31; turn += 1) {
    assert.equal(await status(secret), 200);
    assert.equal(await status(secret, about(UNKNOWN)), 403);
  }
  for (let turn = 0; turn < 60; turn += 1)
    assert.equal(await status(newAdminKey().key), 401);
  lookups = 0;
  const limited = await world.call("com.atproto.admin.getSubjectStatus", {
    query: { did },
    authorization: basic(secret),
  });
  const wait = Number(limited.headers["retry-after"]);
  assert.ok(wait > 0 && wait <= 15 * 60, limited.headers["retry-after"]);
  // One count for all the methods, and one answer for good keys and bad ones.
  for (const { about: ofMethod } of Object.values(requests))
    for (const password of [newAdminKey().key, secret])
      assert.deepEqual(await ask(password, ofMethod(did)), {
        status: 429,
        body: {
          error: "RateLimitExceeded",
          message: "Too many refused admin keys; try again later",
        },
      });
  assert.equal(lookups, 0);
  assert.equal(await status(world.config.adminPassword), 200);
  assert.equal(await status("wrong"), 401);
});

test("many requests at once with a good key are not refused, also when their clients give up", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  const { about } = requests["status read"];
  const { secret } = await newKey();
  const { read } = world.db;
  t.after(() => {
    world.db.read = read;
  });
  /** Starts 80 requests, holds each where its key is looked up until all are
   * open, and runs `meanwhile` before they go on. */
  const openAll = async (start, meanwhile) => {
    const waiting = [];
    let isHeld = true;
    world.db.read = async (table, ...rest) => {
      if (isHeld && table === "delegated_admin_keys")
        await new Promise((resolve) => waiting.push(resolve));
      return read.call(world.db, table, ...rest);
    };
    const started = Array.from({ length: 80 }, start);
    // One that is refused before the lookup is answered without being held.
    let answered = 0;
    const count = () => (answered += 1);
    for (const request of started) request.then(count, count);
    while (waiting.length + answered < started.length)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await meanwhile?.(started);
    isHeld = false;
    for (const proceed of waiting) proceed();
    return Promise.allSettled(started);
  };
  const status = async () => (await ask(secret, about(did))).status;

  const answers = await openAll(status);
  assert.deepEqual(new Set(answers.map(({ value }) => value)), new Set([200]));

  const client = new AbortController();
  const { nsid, query } = about(did);
  const abandoned = await openAll(
    () =>
      world.request(`/xrpc/${nsid}?${new URLSearchParams(query)}`, {
        headers: { authorization: basic(secret) },
        signal: client.signal,
      }),
    (started) => {
      client.abort();
      return Promise.allSettled(started);
    },
  );
  assert.ok(abandoned.every((request) => request.status === "rejected"));
  assert.equal(await status(), 200);

  // The refused ones count, although all of them were open at once.
  const refused = await openAll(
    async () => (await ask(newAdminKey().key, about(did))).status,
  );
  assert.deepEqual(new Set(refused.map(({ value }) => value)), new Set([401]));
  assert.equal(await status(), 429);
});

test("600 requests a minute are taken for one PDS from all of its keys together, and no other caller is counted", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  const holders = [await newKey(), await newKeyOf(FLEET), await newGrant()];
  const elsewhere = await newKey({ hostId: ELSEWHERE });
  const foreign = await newAccount();
  await place(foreign.did, ELSEWHERE);
  const { about } = requests["status read"];
  for (let sent = 0; sent < 600; sent += 50)
    for (const { status } of await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        ask(holders[index % 3].secret, about(did)),
      ),
    ))
      assert.equal(status, 200);

  const calls = watchPds(t);
  const before = await everything();
  const { transact } = world.db;
  t.after(() => {
    world.db.transact = transact;
  });
  let transactions = 0;
  world.db.transact = (...args) => {
    transactions += 1;
    return transact.apply(world.db, args);
  };
  for (const { secret } of holders)
    for (const { nsid, query, body } of [
      about(did),
      requests.takedown.about(did),
      requests["session revocation"].about(did),
      { nsid: "com.atproto.sync.getRepo", query: { did } },
    ]) {
      const refused = await world.call(nsid, {
        query,
        body,
        authorization: await authorizationBy(secret, { nsid, query, body }),
      });
      assert.deepEqual(
        [refused.status, refused.body],
        [
          429,
          {
            error: "RateLimitExceeded",
            message:
              "Too many requests with delegated credentials for this PDS; try again later",
          },
        ],
        nsid,
      );
      const wait = Number(refused.headers["retry-after"]);
      assert.ok(wait > 0 && wait <= 60, `${wait} seconds`);
    }
  assert.equal(transactions, 0);
  world.db.transact = transact;
  assert.deepEqual(calls, []);
  assert.deepEqual(await everything(), before);
  for (const [password, named] of [
    [elsewhere.secret, foreign.did],
    [world.config.adminPassword, did],
  ])
    assert.equal((await ask(password, about(named))).status, 200);
});

test("an address that goes on above the limit of a PDS is stopped before its key is looked up", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  const { about } = requests["status read"];
  const { secret } = await newKey();
  const { secret: grant } = await newGrant();
  const elsewhere = await newKey({ hostId: ELSEWHERE });
  const send = (count, credential) =>
    Promise.all(
      Array.from({ length: count }, () => ask(credential, about(did))),
    );
  for (let sent = 0; sent < 600; sent += 50) await send(50, secret);
  const overLimit = [...(await send(30, secret)), ...(await send(30, grant))];
  for (const { status, body } of overLimit) {
    assert.equal(status, 429);
    assert.match(body.message, /^Too many requests with delegated/);
  }
  const { read } = world.db;
  t.after(() => {
    world.db.read = read;
  });
  let lookups = 0;
  world.db.read = (table, ...rest) => {
    if (table === "delegated_admin_keys") lookups += 1;
    return read.call(world.db, table, ...rest);
  };
  for (const credential of [secret, grant, elsewhere.secret])
    assert.deepEqual(await ask(credential, about(did)), {
      status: 429,
      body: {
        error: "RateLimitExceeded",
        message: "Too many refused admin keys; try again later",
      },
    });
  assert.equal(lookups, 0);
});

test("20 requests with the keys of one PDS wait for it at the same time, and each that ends makes room", async (t) => {
  await forgetRequests();
  const account = await newAccount();
  const { did } = account;
  publish(account);
  const foreign = await newAccount();
  publish(foreign);
  await place(foreign.did, ELSEWHERE);
  const holders = [await newKey(), await newKeyOf(FLEET), await newGrant()];
  const [one] = holders;
  const elsewhere = await newKey({ hostId: ELSEWHERE });
  const { nsid, query } = requests["blob status"].about(did);
  const url = `/xrpc/${nsid}?${new URLSearchParams(query)}`;
  const { answer } = world.stock;
  t.after(() => {
    world.stock.answer = answer;
  });
  /** Opens 20 requests that wait for the PDS, that of the first client before
   * the others. Each function in `waiting` lets the PDS answer one. */
  const fill = async () => {
    const waiting = [];
    const untilWaiting = async (count) => {
      for (let turn = 0; waiting.length < count && turn < 1_000; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    world.stock.answer = (request) =>
      request.query.get("did") === did && request.query.get("blob")
        ? new Promise((resolve) => {
            waiting.push((failure) => resolve(failure ?? answer(request)));
          })
        : answer(request);
    const clients = [];
    const started = Array.from({ length: 20 }, async (_, index) => {
      const client = new AbortController();
      clients.push(client);
      if (index) await untilWaiting(1);
      return world.request(url, {
        headers: {
          authorization: await authorizationBy(holders[index % 3].secret, {
            nsid,
            query,
          }),
        },
        signal: client.signal,
      });
    });
    const settled = Promise.allSettled(started);
    await untilWaiting(20);
    t.after(() => {
      for (const finish of waiting) finish();
    });
    assert.equal(waiting.length, 20);
    return { waiting, clients, settled };
  };

  const { waiting, clients, settled } = await fill();
  const before = await everything();
  for (const name of [
    "blob status",
    "record takedown",
    "account details",
    "takedown",
    "deactivation",
    "handle change",
    "deletion",
  ]) {
    const { nsid: method, ...rest } = requests[name].about(did);
    for (const { secret } of holders) {
      const refused = await world.call(method, {
        ...rest,
        authorization: await authorizationBy(secret, { nsid: method, ...rest }),
      });
      assert.deepEqual(
        [refused.status, refused.body.error],
        [429, "RateLimitExceeded"],
        name,
      );
      assert.ok(Number(refused.headers["retry-after"]) > 0, name);
    }
  }
  assert.equal(waiting.length, 20);
  assert.deepEqual(await everything(), before);
  // What does not call the PDS goes on, and so do other callers.
  for (const [password, name, named] of [
    [one.secret, "status read", did],
    [one.secret, "session revocation", did],
    [elsewhere.secret, "account details", foreign.did],
    [world.config.adminPassword, "record status", did],
  ])
    assert.equal(
      (await ask(password, requests[name].about(named))).status,
      200,
      name,
    );

  // A client that gives up keeps its place until the PDS has answered.
  clients[0].abort();
  const isFull = async () =>
    (await ask(one.secret, requests["record status"].about(did))).status ===
    429;
  assert.ok(await isFull());
  waiting[0]();
  for (let turn = 0; (await isFull()) && turn < 200; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await isFull(), false);
  // The others end well or with a failure of the PDS.
  for (const [index, finish] of waiting.slice(1).entries())
    finish(
      index % 2 ? { status: 503, body: { error: "UpstreamFailure" } } : null,
    );
  const statuses = (await settled).map(({ value }) => value?.status);
  assert.deepEqual(
    [undefined, 200, 503].map(
      (status) => statuses.filter((one) => one === status).length,
    ),
    [1, 10, 9],
  );
  // All twenty places are free again.
  const again = await fill();
  for (const finish of again.waiting) finish();
  for (const { value } of await again.settled) assert.equal(value.status, 200);
});

test("the use of a key shows in the list", async () => {
  const { did } = await newAccount();
  const key = await newKey();
  assert.equal(key.lastUsedAt, null);
  await ask(key.secret, requests["status read"].about(did));
  const [listed] = (await keys.listForHost(HERE)).filter(
    ({ id }) => id === key.id,
  );
  assert.ok(listed.lastUsedAt >= key.createdAt);
});

test("a move that takes the account elsewhere keeps its takedown from a key, and refuses one of a blob from anyone", async () => {
  const account = await newAccount();
  const { did } = account;
  publish(account);
  const transferId = randomUUID();
  // It stops before anything is written: the PDSes here share their accounts.
  await world.refused(`${ADMIN}moveAccount`, {
    ...world.asAdmin(),
    body: { did, targetHostId: ELSEWHERE, transferId },
  });
  const { secret } = await newKey();
  const { about } = requests.takedown;
  const before = await everything();
  const refused = await ask(secret, about(did));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "MigrationPending");
  const ofContent = (subject, applied) => ({
    nsid: UPDATE,
    body: { subject, takedown: { applied } },
  });
  for (const password of [secret, world.config.adminPassword]) {
    const { status, body } = await ask(password, ofContent(blobOf(did), true));
    assert.deepEqual([status, body.error], [409, "MigrationPending"]);
  }
  assert.deepEqual(await everything(), before);
  // What lets a move go on that met such a blob, and what no move minds.
  for (const allowed of [
    ofContent(blobOf(did), false),
    ofContent(recordOf(did), true),
  ])
    assert.equal((await ask(secret, allowed)).status, 200);
  await run("cancelAccountMove", { did, transferId });
  assert.equal((await ask(secret, about(did))).status, 200);
  assert.equal((await ask(secret, ofContent(blobOf(did), true))).status, 200);
});

const UPDATE = "com.atproto.admin.updateSubjectStatus";
const STATUS = "com.atproto.admin.getSubjectStatus";
/** The whole requests that a PDS gets from now on. */
const requestsToPds = (t) => {
  const { answer } = world.stock;
  const seen = [];
  world.stock.answer = (request) => {
    seen.push(request);
    return answer(request);
  };
  t.after(() => {
    world.stock.answer = answer;
  });
  return seen;
};

for (const [kind, contentOf, query, name] of [
  ["record", recordOf, (did) => ({ uri: uriOf(did) }), uriOf],
  ["blob", blobOf, (did) => ({ did, blob: BLOB_CID }), () => BLOB_CID],
])
  test(`a ${kind} is taken down and restored on the PDS of its account, with the password of that PDS`, async (t) => {
    const account = await newAccount();
    const { did } = account;
    publish(account);
    const before = await accountRow(did);
    const seen = requestsToPds(t);
    const key = await newKey({ preset: "moderation" });
    const content = contentOf(did);
    const { $type: _type, did: _did, ...named } = content;
    const status = async () =>
      await ask(key.secret, { nsid: STATUS, query: query(did) });
    for (const [password, by] of [
      [
        key.secret,
        { actorDid: null, actorRole: "delegated-key", keyId: key.id },
      ],
      [
        world.config.adminPassword,
        { actorDid: null, actorRole: "fleet-admin" },
      ],
    ])
      for (const takedown of [
        { applied: true, ref: "case-7" },
        { applied: false },
      ]) {
        seen.length = 0;
        const recorded = await auditOf(did);
        assert.deepEqual(
          await ask(password, {
            nsid: UPDATE,
            body: { subject: content, takedown },
          }),
          { status: 200, body: { subject: content, takedown } },
        );
        // One write and the read that confirms it, and nothing of the caller's.
        assert.deepEqual(
          seen.map(({ host, method, body, headers }) => ({
            host,
            method,
            body,
            authorization: headers.authorization,
          })),
          [
            { method: UPDATE, body: { subject: content, takedown } },
            { method: STATUS, body: undefined },
          ].map((sent) => ({
            host: HERE,
            ...sent,
            authorization: basic(world.hosts[0].adminPassword),
          })),
        );
        assert.deepEqual(contentTakedown(did, name(did)), takedown);
        assert.deepEqual(await status(), {
          status: 200,
          body: { subject: content, takedown },
        });
        const added = (await auditOf(did)).filter(
          (event) =>
            !recorded.some(
              (old) => JSON.stringify(old) === JSON.stringify(event),
            ),
        );
        assert.deepEqual(added, [
          {
            type: "admin-content-takedown",
            did,
            ...by,
            subjectType: kind,
            ...named,
            applied: takedown.applied,
            ref: takedown.ref ?? null,
          },
        ]);
      }
    // The account itself is as it was.
    assert.deepEqual(await accountRow(did), before);
    assert.equal(world.stock.accounts.get(did).takedown, undefined);
  });

test("a content takedown that the PDS does not confirm is refused, and its record stays", async (t) => {
  const { secret } = await newKey({ preset: "moderation" });
  const request = (did, takedown = { applied: true, ref: "r" }) => ({
    nsid: UPDATE,
    body: { subject: recordOf(did), takedown },
  });
  const cases = {
    "it still says the old state": [
      (did) => ({
        body: { subject: recordOf(did), takedown: { applied: false } },
      }),
      503,
      "UpstreamUnavailable",
    ],
    "it answers about another record": [
      (did) => ({
        body: {
          subject: { ...recordOf(did), uri: uriOf(UNKNOWN) },
          takedown: { applied: true, ref: "r" },
        },
      }),
      502,
      "AccountUnavailable",
    ],
    "it is down": [
      () => ({ status: 503, body: { error: "NotFound", message: "own text" } }),
      503,
      "UpstreamUnavailable",
    ],
    "it limits how often it is asked": [
      () => ({
        status: 429,
        body: { error: "RateLimitExceeded", message: "own text" },
      }),
      503,
      "UpstreamUnavailable",
    ],
    "it refuses with words of its own": [
      () => ({
        status: 400,
        body: { error: "PdsTakedownPending", message: "own text" },
      }),
      502,
      "AccountUnavailable",
    ],
    "it does not have the record": [
      () => ({
        status: 400,
        body: { error: "NotFound", message: "own text" },
      }),
      400,
      "NotFound",
    ],
  };
  for (const [name, [answerOf, status, error]] of Object.entries(cases))
    await t.test(name, async () => {
      const account = await newAccount();
      const { did } = account;
      publish(account);
      world.stock.failNext(STATUS, answerOf(did));
      const answer = await ask(secret, request(did));
      assert.deepEqual([answer.status, answer.body.error], [status, error]);
      assert.doesNotMatch(JSON.stringify(answer.body), /own text/);
      assert.deepEqual(
        (await auditOf(did)).map(({ type, applied }) => [type, applied]),
        [["admin-content-takedown", true]],
      );
      // The request is safe to repeat.
      assert.equal((await ask(secret, request(did))).status, 200);
    });
});

test("a reference that was set on the PDS is shortened to what Entryway accepts", async () => {
  const account = await newAccount();
  const { did } = account;
  publish(account);
  const { secret } = await newKey({ preset: "moderation" });
  world.stock.failNext(STATUS, {
    body: {
      subject: blobOf(did),
      takedown: { applied: true, ref: "r".repeat(100_000) },
    },
  });
  const { status, body } = await ask(secret, {
    nsid: STATUS,
    query: { did, blob: BLOB_CID },
  });
  assert.equal(status, 200);
  assert.deepEqual(body.takedown, { applied: true, ref: "r".repeat(256) });
});

test("content that is not named exactly, or that cannot be taken down, reaches no PDS", async (t) => {
  const account = await newAccount();
  const { did, handle } = account;
  publish(account);
  const { secret } = await newKey();
  const calls = watchPds(t);
  const before = await everything();
  const takedown = { applied: true };
  const space = `at:space/${did}/com.example.space/main/${did}/app.bsky.feed.post/3jzfcijpj2z2a`;
  const record = recordOf(did);
  const blob = blobOf(did);
  const refused = [
    { subject: { ...record, uri: `at://${handle}/app.bsky.feed.post/one` } },
    { subject: { ...record, uri: `at://${did}` } },
    { subject: { ...record, uri: `at://${did}/app.bsky.feed.post` } },
    { subject: { ...record, uri: `${uriOf(did)}/` } },
    { subject: { ...record, uri: `${uriOf(did)}?a=b` } },
    { subject: { ...record, uri: `${uriOf(did)}#/a` } },
    { subject: { ...record, uri: [uriOf(did)] } },
    { subject: { ...record, cid: "bafy" } },
    { subject: { ...record, cid: undefined } },
    { subject: { ...blob, cid: "bafy" } },
    { subject: { ...blob, did: handle } },
    { subject: { ...blob, did: undefined } },
    { subject: { ...record, $type: "com.example.other" } },
    { subject: null },
    { subject: record, takedown: undefined },
    { subject: record, takedown: { applied: "yes" } },
    { subject: record, takedown: { applied: true, ref: "" } },
    { subject: record, deactivated: { applied: true } },
    { subject: blob, takedown: undefined, deactivated: { applied: true } },
  ];
  for (const password of [secret, world.config.adminPassword]) {
    for (const body of refused) {
      const answer = await ask(password, {
        nsid: UPDATE,
        body: { takedown, ...body },
      });
      const about = JSON.stringify(body);
      assert.deepEqual(
        [answer.status, answer.body.error],
        [400, "InvalidRequest"],
        about,
      );
    }
    assert.deepEqual(
      await ask(password, {
        nsid: UPDATE,
        body: { subject: { ...record, uri: space }, takedown },
      }),
      {
        status: 400,
        body: {
          error: "InvalidRequest",
          message: "Space records cannot be taken down",
        },
      },
    );
    for (const query of [
      { uri: `at://${handle}/app.bsky.feed.post/one` },
      { uri: `at://${did}` },
      { blob: BLOB_CID },
      { did, blob: "bafy" },
      [
        ["uri", uriOf(did)],
        ["uri", uriOf(UNKNOWN)],
      ],
      [
        ["blob", BLOB_CID],
        ["did", did],
        ["did", UNKNOWN],
      ],
    ]) {
      const answer = await ask(password, { nsid: STATUS, query });
      const about = JSON.stringify(query);
      assert.deepEqual(
        [answer.status, answer.body.error],
        [400, "InvalidRequest"],
        about,
      );
    }
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await everything(), before);
});

test("the status of a record in a Space is read from its author's PDS", async () => {
  const { did } = await newAccount();
  const { secret } = await newKey({ preset: "read" });
  const uri = `at:space/${UNKNOWN}/com.example.space/main/${did}/app.bsky.feed.post/3jzfcijpj2z2a`;
  const foreign = `at:space/${did}/com.example.space/main/${UNKNOWN}/app.bsky.feed.post/3jzfcijpj2z2a`;
  world.stock.accounts.get(did).content = { [uri]: { cid: CID } };
  world.stock.failNext(STATUS, {
    body: {
      subject: { $type: RECORD, uri, cid: CID },
      takedown: { applied: false },
    },
  });
  assert.deepEqual(await ask(secret, { nsid: STATUS, query: { uri } }), {
    status: 200,
    body: {
      subject: { $type: RECORD, uri, cid: CID },
      takedown: { applied: false },
    },
  });
  assert.deepEqual(
    await ask(secret, { nsid: STATUS, query: { uri: foreign } }),
    NOT_YOURS,
  );
});

test("the content of an account that is gone or not set up is not found, and a key is told so for its own PDS only", async (t) => {
  const key = await newKey();
  const NOT_FOUND = {
    status: 400,
    body: { error: "NotFound", message: "Subject not found" },
  };
  for (const status of ["deleted", "departed", "provisioning"])
    await t.test(status, async (sub) => {
      const account = await newAccount();
      const { did } = account;
      publish(account);
      await world.db.update(
        "accounts",
        { status },
        eq(world.db.tables.accounts.did, did),
      );
      const calls = watchPds(sub);
      const before = await everything();
      for (const name of [
        "record takedown",
        "blob takedown",
        "record restored",
        "record status",
        "blob status",
      ]) {
        const request = requests[name].about(did);
        assert.deepEqual(await ask(key.secret, request), NOT_FOUND, name);
        assert.deepEqual(
          await ask(world.config.adminPassword, request),
          NOT_FOUND,
          name,
        );
      }
      await place(did, ELSEWHERE);
      for (const name of ["record takedown", "blob status"])
        assert.deepEqual(
          await ask(key.secret, requests[name].about(did)),
          NOT_YOURS,
          name,
        );
      await place(did, HERE);
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
    });
});

const asked = (password, nsid, query) => ask(password, { nsid, query });
const INFO = "com.atproto.admin.getAccountInfo";
const INFOS = "com.atproto.admin.getAccountInfos";
const SEARCH = "com.atproto.admin.searchAccounts";
const succeeds = async (password, nsid, query) => {
  const { status, body } = await asked(password, nsid, query);
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
const confirmEmail = (did, emailVerified) => {
  const table = world.db.tables.accounts;
  return world.db.transact(async () => {
    const { data } = await accountRow(did);
    await world.db.update(
      "accounts",
      { data: JSON.stringify({ ...JSON.parse(data), emailVerified }) },
      eq(table.did, did),
    );
  });
};
/** Creates a code with the shared password. */
const newCode = async (body) =>
  (await run("createInviteCodes", { useCount: 5, ...body })).codes[0].codes[0];
const useCode = async (code, usedBy) => {
  const invite = await world.db.get("entryway:invites", code);
  await world.db.set("entryway:invites", code, {
    ...invite,
    uses: [...invite.uses, { usedBy, usedAt: new Date().toISOString() }],
  });
};

test("the details of an account come from who owns each: the address and codes from Entryway, the times from the PDS", async () => {
  const { did, email, handle } = await newAccount();
  const own = await newCode({ forAccounts: [did], hostId: HERE });
  const invitation = await newCode({ hostId: HERE });
  await useCode(invitation, did);
  const { secret } = await newKey({ preset: "read" });
  const indexedAt = "2026-01-01T00:00:00.000Z";
  const { invites, invitedBy, ...info } = await succeeds(secret, INFO, { did });
  assert.deepEqual(info, {
    did,
    handle,
    email,
    emailConfirmed: true,
    emailConfirmedAt: indexedAt,
    indexedAt,
    invitesDisabled: false,
  });
  assert.deepEqual(
    invites.map(({ code }) => code),
    [own],
  );
  assert.equal(invitedBy.code, invitation);
  assert.deepEqual(Object.keys(invites[0]).sort(), [
    "available",
    "code",
    "createdAt",
    "createdBy",
    "disabled",
    "forAccount",
    "uses",
  ]);

  // The PDS has a time of its own, which counts for the same address only.
  const stored = world.stock.accounts.get(did);
  const emailConfirmedAt = "2025-05-05T00:00:00.000Z";
  Object.assign(stored, { email: email.toUpperCase(), emailConfirmedAt });
  const imported = await succeeds(secret, INFO, { did });
  assert.equal(imported.emailConfirmedAt, emailConfirmedAt);
  assert.equal(imported.email, email);
  stored.email = "former@example.com";
  const changed = await succeeds(secret, INFO, { did });
  assert.deepEqual(
    [changed.email, changed.emailConfirmedAt],
    [email, indexedAt],
  );

  await confirmEmail(did, false);
  stored.email = email;
  stored.active = false;
  const unconfirmed = await succeeds(secret, INFO, { did });
  assert.equal(unconfirmed.emailConfirmed, false);
  assert.ok(!Object.hasOwn(unconfirmed, "emailConfirmedAt"));
  assert.equal(unconfirmed.deactivatedAt, "2026-01-02T00:00:00.000Z");
});

test("a key is told only of the codes of its PDS, and the password of every one", async () => {
  const { did } = await newAccount();
  const { did: sibling } = await newAccount();
  const own = await newCode({ forAccounts: [did], hostId: HERE });
  // Both still admit accounts elsewhere, and name one that is there.
  const unbound = await newCode({ forAccounts: [did] });
  const invitation = await newCode({});
  for (const code of [unbound, invitation]) await useCode(code, sibling);
  await useCode(invitation, did);
  await place(sibling, ELSEWHERE);

  const { secret } = await newKey({ preset: "read" });
  const seen = await succeeds(secret, INFO, { did });
  assert.deepEqual(
    seen.invites.map(({ code }) => code),
    [own],
  );
  assert.ok(!Object.hasOwn(seen, "invitedBy"));
  for (const hidden of [sibling, unbound, invitation])
    assert.ok(!JSON.stringify(seen).includes(hidden));
  const whole = await succeeds(world.config.adminPassword, INFO, { did });
  assert.deepEqual(
    whole.invites.map(({ code }) => code).sort(),
    [own, unbound].sort(),
  );
  assert.equal(whole.invitedBy.code, invitation);
});

test("an account that is not public, or that its PDS does not have, has no details", async () => {
  const { secret } = await newKey({ preset: "read" });
  const missing = {
    status: 400,
    body: { error: "NotFound", message: "Account not found" },
  };
  const table = world.db.tables.accounts;
  for (const status of ["provisioning", "departed", "deleted", "active"]) {
    const { did } = await newAccount();
    await world.db.update("accounts", { status }, eq(table.did, did));
    if (status === "active") world.stock.accounts.delete(did);
    for (const password of [secret, world.config.adminPassword]) {
      assert.deepEqual(await asked(password, INFO, { did }), missing, status);
      assert.deepEqual(
        await succeeds(password, INFOS, [["dids", did]]),
        { infos: [] },
        status,
      );
    }
  }
  for (const did of ["", "not a did", "alice.example.test"])
    assert.equal(
      (await asked(secret, INFO, { did })).body.error,
      "InvalidRequest",
    );
});

test("many accounts at once: the password reads every PDS, and a key gets those of its own without a word on the others", async (t) => {
  const here = [await newAccount(), await newAccount()];
  const elsewhere = await newAccount();
  await place(elsewhere.did, ELSEWHERE);
  const dids = [...here, elsewhere].map(({ did }) => did);
  const query = [...dids, dids[0], UNKNOWN].map((did) => ["dids", did]);
  const didsIn = ({ infos }) => infos.map(({ did }) => did).sort();
  const calls = watchPds(t);
  const { secret } = await newKey({ preset: "read" });
  const own = await succeeds(secret, INFOS, query);
  assert.deepEqual(didsIn(own), dids.slice(0, 2).sort());
  assert.deepEqual(Object.keys(own), ["infos"]);
  assert.deepEqual(calls, [INFOS]);
  assert.deepEqual(
    didsIn(await succeeds(world.config.adminPassword, INFOS, query)),
    dids.toSorted(),
  );
  assert.deepEqual(calls, [INFOS, INFOS, INFOS]);

  const many = (count) =>
    Array.from({ length: count }, (_, index) => [
      "dids",
      `did:plc:many${String(index).padStart(20, "a")}`,
    ]);
  assert.deepEqual(
    await succeeds(secret, INFOS, [["dids", dids[0]], ...many(99)]),
    { infos: [own.infos.find(({ did }) => did === dids[0])] },
  );
  for (const refused of [many(101), [], [["dids", "not a did"]]]) {
    const { status, body } = await asked(secret, INFOS, refused);
    assert.deepEqual([status, body.error], [400, "InvalidRequest"]);
  }
});

test("a key searches the accounts of its PDS only, page by page", async () => {
  const { secret } = await newKey({ preset: "read" });
  const found = [];
  for (let index = 0; index < 5; index += 1) found.push(await newAccount());
  const elsewhere = await newAccount();
  await place(elsewhere.did, ELSEWHERE);
  const didsIn = ({ accounts }) => accounts.map(({ did }) => did);
  const search = (query, password = secret) =>
    succeeds(password, SEARCH, query);

  assert.deepEqual(didsIn(await search({ email: found[0].email })), [
    found[0].did,
  ]);
  assert.deepEqual(await search({ email: elsewhere.email }), { accounts: [] });
  assert.deepEqual(
    didsIn(
      await search({ email: elsewhere.email }, world.config.adminPassword),
    ),
    [elsewhere.did],
  );
  // The start of an address can look like a whole one.
  const start = found[2].email.replace(/\.com$/, ".co");
  assert.notEqual(start, found[2].email);
  assert.deepEqual(didsIn(await search({ email: start })), [found[2].did]);
  const localPart = elsewhere.email.split("@")[0];
  assert.deepEqual(await search({ email: localPart }), { accounts: [] });
  assert.ok(
    didsIn(await search({ email: found[4].email.split("@")[0] })).includes(
      found[4].did,
    ),
  );

  // Two that stay out of the answer, one of them at the end of a page.
  await world.db.update(
    "accounts",
    { status: "departed" },
    eq(world.db.tables.accounts.did, found[3].did),
  );
  world.stock.accounts.delete(found[1].did);
  const newestFirst = [found[4], found[2], found[0]].map(({ did }) => did);
  const readAll = async (password) => {
    const seen = [];
    let cursor;
    do {
      const page = await search(
        { email: "keyed", limit: "2", ...(cursor ? { cursor } : {}) },
        password,
      );
      seen.push(...didsIn(page));
      ({ cursor } = page);
      if (cursor)
        assert.match(cursor, password === secret ? /^did:plc:/ : /^\d+$/);
    } while (cursor);
    assert.equal(new Set(seen).size, seen.length);
    return seen;
  };
  const own = await readAll(secret);
  assert.deepEqual(own.slice(0, 3), newestFirst);
  assert.ok(!own.includes(elsewhere.did));
  assert.ok(
    (await readAll(world.config.adminPassword)).includes(elsewhere.did),
  );

  for (const [query, message] of [
    [{ email: "" }, /email address/],
    [{ email: "a b" }, /email address/],
    [{ limit: "101" }, /limit/],
    [{ cursor: "1" }, /cursor/],
    // It would tell that the account is there.
    [{ cursor: elsewhere.did }, /list changed/],
    [{ cursor: UNKNOWN }, /list changed/],
  ]) {
    const { status, body } = await asked(secret, SEARCH, query);
    assert.deepEqual([status, body.error], [400, "InvalidRequest"]);
    assert.match(body.message, message);
  }
});

test("details are whole or none: a PDS that fails is named by no text of its own", async (t) => {
  const { did } = await newAccount();
  const { secret } = await newKey({ preset: "read" });
  const reads = [
    [INFO, { did }],
    [INFOS, [["dids", did]]],
    [SEARCH, { limit: "1" }],
  ];
  const marker = "private text of the PDS";
  const { answer } = world.stock;
  t.after(() => {
    world.stock.answer = answer;
  });
  const failures = {
    "an outage": [
      async () => ({ status: 503, body: { error: marker, message: marker } }),
      { status: 503, error: "UpstreamUnavailable" },
    ],
    "no connection": [
      async () => {
        throw new Error(marker);
      },
      { status: 503, error: "UpstreamUnavailable" },
    ],
    "a refusal": [
      async () => ({ status: 401, body: { error: marker, message: marker } }),
      { status: 502, error: "AccountUnavailable" },
    ],
    "an answer without a time": [
      async () => ({ body: { infos: [{ did, handle: marker }] } }),
      { status: 502, error: "AccountUnavailable" },
    ],
  };
  for (const [name, [reply, expected]] of Object.entries(failures)) {
    world.stock.answer = reply;
    for (const [nsid, query] of reads) {
      const { status, body } = await asked(secret, nsid, query);
      assert.deepEqual({ status, error: body.error }, expected, name);
      assert.ok(!JSON.stringify(body).includes(marker), name);
    }
  }
  // One PDS of two: no answer that looks complete.
  world.stock.answer = answer;
  const other = await newAccount();
  await place(other.did, ELSEWHERE);
  world.stock.answer = async (request) =>
    request.host === ELSEWHERE
      ? { status: 503, body: { error: marker } }
      : answer(request);
  const partial = await asked(world.config.adminPassword, INFOS, [
    ["dids", did],
    ["dids", other.did],
  ]);
  assert.equal(partial.status, 503);
});

test("the methods that name no single account take only a key that covers them", async (t) => {
  const { did, email } = await newAccount();
  /** Each method as a request, with the presets that allow it and what its
   * answer must hold. */
  const methods = {
    getAccountInfos: {
      request: () => ({ nsid: INFOS, query: [["dids", did]] }),
      by: ["full", "read"],
      isDone: ({ infos }) => infos[0].did === did,
    },
    searchAccounts: {
      request: () => ({ nsid: SEARCH, query: { email } }),
      by: ["full", "read"],
      isDone: ({ accounts }) => accounts[0].did === did,
    },
    getInviteCodes: {
      request: () => ({
        nsid: "com.atproto.admin.getInviteCodes",
        query: { limit: "500" },
      }),
      by: ["full", "invite"],
      isDone: ({ codes }, own) => codes.some(({ code }) => code === own),
    },
    disableInviteCodes: {
      request: (code) => ({
        nsid: "com.atproto.admin.disableInviteCodes",
        body: { codes: [code] },
      }),
      by: ["full", "invite"],
      isDone: async (_answer, code) =>
        (await world.db.get("entryway:invites", code)).disabled,
    },
  };
  for (const preset of [
    "full",
    "read",
    "account-write",
    "moderation",
    "invite",
  ])
    await t.test(preset, async () => {
      const { id, secret } = await newKey({ preset });
      for (const [name, { request, by, isDone }] of Object.entries(methods)) {
        const code = await newCode({ hostId: HERE });
        const before = await everything();
        const answer = await ask(secret, request(code));
        if (by.includes(preset)) {
          assert.equal(answer.status, 200, name);
          assert.ok(await isDone(answer.body, code), name);
          continue;
        }
        assert.deepEqual(answer, NOT_ALLOWED, name);
        assert.deepEqual(await everything(), before, name);
      }
      await keys.revoke(id, SHARED_PASSWORD_ACTOR);
    });
});

test("a key that is revoked before the codes are disabled leaves them usable", async () => {
  const code = await newCode({ hostId: HERE });
  const stored = () => world.db.get("entryway:invites", code);
  const before = await stored();
  assert.equal(before.disabled, false);
  let refusals = 0;
  for (let position = 1; ; position += 1) {
    const { id, secret } = await newKey({ preset: "invite" });
    const revoke = () => keys.revoke(id, SHARED_PASSWORD_ACTOR);
    const answer = await interrupted(position, revoke, () =>
      ask(secret, {
        nsid: "com.atproto.admin.disableInviteCodes",
        body: { codes: [code] },
      }),
    );
    if (answer === undefined) {
      await revoke();
      break;
    }
    assert.deepEqual(answer, REFUSED, `before transaction ${position}`);
    assert.deepEqual(await stored(), before);
    refusals += 1;
  }
  // Before the use of the key was written, and before the change.
  assert.equal(refusals, 2);
  // The last request, which nothing interrupted, made the change.
  assert.equal((await stored()).disabled, true);
});

const setInvites = (password, name, account, note) =>
  ask(password, {
    nsid: `com.atproto.admin.${name}AccountInvites`,
    body: { account, note },
  });

test("each change of whether an account gets codes is recorded with its note, and a repeat that changes nothing is not", async (t) => {
  const key = await newKey({ preset: "invite" });
  for (const [who, password, by] of [
    [
      "a key",
      key.secret,
      { actorDid: null, actorRole: "delegated-key", keyId: key.id },
    ],
    [
      "the password",
      world.config.adminPassword,
      { actorDid: null, actorRole: "fleet-admin" },
    ],
  ])
    await t.test(who, async () => {
      const { did } = await newAccount();
      const noted = async () =>
        (await world.db.get("entryway:invites-disabled", did))?.note;
      const change = async (name, note) =>
        assert.deepEqual(await setInvites(password, name, did, note), {
          status: 200,
          body: {},
        });
      const recordOf = (type, note) => ({ type, did, ...by, note });
      await change("enable", "nothing to enable");
      assert.deepEqual(await auditOf(did), []);

      const disabled = recordOf("admin-invites-disabled", "Sold its codes");
      await change("disable", "Sold its codes");
      await change("disable", "Sold its codes");
      await change("disable");
      assert.deepEqual(await auditOf(did), [disabled]);
      assert.equal(await noted(), "Sold its codes");

      const enabled = recordOf("admin-invites-enabled", "Settled");
      await change("enable", "Settled");
      await change("enable", "Settled");
      assert.deepEqual(await auditOf(did), [disabled, enabled]);
      assert.equal(await noted(), undefined);

      // Another note is a change.
      await change("disable");
      await change("disable", "Sold them again");
      assert.equal(await noted(), "Sold them again");
      const notes = (await auditOf(did))
        .filter(({ type }) => type === "admin-invites-disabled")
        .map(({ note }) => String(note));
      assert.deepEqual(notes.sort(), [
        "Sold its codes",
        "Sold them again",
        "null",
      ]);
    });
});

test("the invites of an account that is gone can be enabled, which removes the entry, but not disabled", async (t) => {
  const { secret } = await newKey({ preset: "invite" });
  const table = world.db.tables.accounts;
  for (const status of ["deleted", "departed"])
    for (const [who, password] of [
      ["a key", secret],
      ["the password", world.config.adminPassword],
    ])
      await t.test(`${status}, ${who}`, async () => {
        const { did } = await newAccount();
        const change = (name, by = password) => setInvites(by, name, did);
        assert.equal((await change("disable")).status, 200);
        await world.db.update("accounts", { status }, eq(table.did, did));
        const before = await everything();
        const refused = await change("disable");
        assert.deepEqual(
          [refused.status, refused.body.error],
          [404, "AccountNotFound"],
        );
        await place(did, ELSEWHERE);
        for (const name of ["disable", "enable"])
          assert.deepEqual(await change(name, secret), NOT_YOURS);
        await place(did, HERE);
        assert.deepEqual(await everything(), before);

        assert.deepEqual(await change("enable"), { status: 200, body: {} });
        assert.equal(await invitesDisabled(did), false);
        assert.deepEqual(
          (await auditOf(did)).map(({ type }) => type),
          ["admin-invites-disabled", "admin-invites-enabled"],
        );
      });
});

test("a key that ends the sessions of an account keeps its passwords, and opens no other method of the console", async () => {
  const { did, ...session } = await newAccount();
  const app = await world.succeeds("com.atproto.server.createAppPassword", {
    authorization: bearer(session.accessJwt),
    body: { name: "an app" },
  });
  const signIn = (password) =>
    world.call("com.atproto.server.createSession", {
      body: { identifier: did, password },
    });
  const byApp = (await signIn(app.password)).body;
  const { secret } = await newKey({ preset: "account-write" });
  const answer = await ask(secret, requests["session revocation"].about(did));
  assert.deepEqual(answer, { status: 200, body: {} });
  for (const { refreshJwt } of [session, byApp])
    assert.notEqual(
      (
        await world.call("com.atproto.server.refreshSession", {
          method: "POST",
          authorization: bearer(refreshJwt),
        })
      ).status,
      200,
    );
  for (const password of [userPassword, app.password])
    assert.equal((await signIn(password)).status, 200);

  for (const [name, body] of [
    ["setAccountTakedown", { did, applied: true }],
    ["createAdminKey", { hostId: HERE }],
    ["createInviteCodes", { useCount: 1, hostId: HERE }],
  ])
    assert.equal(
      (await ask(secret, { nsid: `${ADMIN}${name}`, body })).status,
      401,
      name,
    );
  const listed = await ask(secret, { nsid: `${ADMIN}listAccounts` });
  assert.equal(listed.status, 401);

  // A console session in the browser decides, whatever else the request holds.
  const browser = await admins.createSession({
    did: FLEET,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
  const { status, body } = await world.call(`${ADMIN}revokeAccountSessions`, {
    headers: { cookie: `entryway_admin_session=${browser.id}` },
    authorization: basic(secret),
    body: { did },
  });
  assert.deepEqual([status, body.error], [403, "InvalidCsrf"]);
});

test("a handle that a key gives obeys the owner's rules, and a taken-down account keeps its own", async (t) => {
  const { did, handle } = await newAccount();
  const { handle: taken } = await newAccount();
  const { secret } = await newKey({ preset: "account-write" });
  const nsid = "com.atproto.admin.updateAccountHandle";
  const change = (password, next) =>
    ask(password, { nsid, body: { did, handle: next } });
  const calls = watchPds(t);
  const before = await everything();
  const operations = world.directory.get(did).length;
  for (const password of [secret, world.config.adminPassword])
    for (const [next, status, error] of [
      ["admin.example.test", 409, "HandleNotAvailable"],
      [taken, 409, "HandleNotAvailable"],
      ["ab.example.test", 400, "InvalidHandle"],
      ["two.labels.example.test", 400, "InvalidHandle"],
      ["name.local", 400, "InvalidHandle"],
      [7, 400, "InvalidHandle"],
    ]) {
      const answer = await change(password, next);
      assert.deepEqual([answer.status, answer.body.error], [status, error]);
    }
  assert.deepEqual(calls, []);
  assert.deepEqual(await everything(), before);

  // A domain that does not name the account, as the owner is told.
  const refused = await change(secret, "not-proven.own-domain.test");
  assert.deepEqual(
    [refused.status, refused.body.error],
    [400, "InvalidRequest"],
  );
  assert.match(refused.body.message, /_atproto\.not-proven/);

  await run("setAccountTakedown", { did, applied: true });
  for (const password of [secret, world.config.adminPassword]) {
    const answer = await change(password, nextHandle(did));
    assert.deepEqual(
      [answer.status, answer.body.error],
      [409, "AccountUnavailable"],
    );
  }
  assert.equal((await accountRow(did)).handle, handle);
  assert.equal(world.directory.get(did).length, operations);
  assert.deepEqual(
    (await auditOf(did)).map(({ type }) => type),
    ["admin-takedown"],
  );
});

test("a PDS that refuses an own domain chooses neither the name nor the text of the answer", async () => {
  const { secret } = await newKey({ preset: "account-write" });
  const marker = "private text of the PDS";
  for (const password of [secret, world.config.adminPassword]) {
    const { did, handle } = await newAccount();
    const domain = `${handle.split(".")[0]}.own-domain.test`;
    world.domains.records.set(domain, did);
    const operations = world.directory.get(did).length;
    for (const [status, error] of [
      [400, "InvalidRequest"],
      [409, "AccountUnavailable"],
    ])
      // The second is a name that Entryway gives advice for.
      for (const chosen of [marker, "OperationRecoveryRequired"]) {
        world.stock.failNext("com.atproto.admin.updateAccountHandle", {
          status,
          body: { error: chosen, message: marker },
        });
        assert.deepEqual(
          await ask(password, {
            nsid: "com.atproto.admin.updateAccountHandle",
            body: { did, handle: domain },
          }),
          {
            status,
            body: {
              error,
              message:
                "The data server refused this handle. Nothing was changed.",
            },
          },
        );
      }
    assert.equal((await accountRow(did)).handle, handle);
    assert.equal(world.directory.get(did).length, operations);
    assert.deepEqual(await auditOf(did), []);
  }
});

test("a handle change that the PDS does not confirm is told as saved, and the repeat finishes it", async () => {
  const { did, handle: previousHandle } = await newAccount();
  const { id: keyId, secret } = await newKey({ preset: "account-write" });
  const { about, isDone } = requests["handle change"];
  // The text of a refused PDS password must not read as a refused key.
  world.stock.failNext("com.atproto.admin.updateAccountHandle", {
    status: 401,
    body: { error: "AuthRequired", message: "private text of the PDS" },
  });
  const unfinished = await ask(secret, about(did));
  assert.equal(unfinished.status, 409);
  assert.equal(unfinished.body.error, "OperationRecoveryRequired");
  assert.match(unfinished.body.message, /^The change is saved/);
  assert.equal((await accountRow(did)).handle, nextHandle(did));

  const { attempts } = await world.succeeds(`${ADMIN}getAccount`, {
    ...world.asAdmin(),
    query: { did },
  });
  const [attempt] = attempts;
  await run("authorizeAccountRecovery", {
    did,
    resource: attempt.resource,
    operationId: attempt.operationId,
    externalAttemptId: attempt.externalAttemptId,
    executionAttemptId: attempt.executionAttemptId,
    target: attempt.target,
    dispatcherIsolationReference: "test/isolated",
    upstreamDrainReference: "test/drained",
    action: "retry-if-safe",
  });
  assert.equal((await ask(secret, about(did))).status, 200);
  assert.ok(await isDone({ did }));
  assert.deepEqual(
    (await auditOf(did)).filter(({ type }) => type === "admin-handle-change"),
    [
      {
        type: "admin-handle-change",
        did,
        actorDid: null,
        actorRole: "delegated-key",
        keyId,
        operationId: attempt.operationId,
        previousHandle,
        handle: nextHandle(did),
      },
    ],
  );
});
