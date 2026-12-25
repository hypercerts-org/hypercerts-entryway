import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  asSession,
  bearer,
  createProtocolWorld,
  otpIn,
  password,
  tokenIn,
} from "../support/protocol-world.mjs";

// What each account method does to the account, and who may call it. The
// lexicon conformance of the same methods is `protocol-lexicons.test.mjs`.

let world;
before(async () => {
  world = await createProtocolWorld();
});
after(async () => {
  await world?.close();
});

const repoRef = (did) => ({ $type: "com.atproto.admin.defs#repoRef", did });

/** Runs a request that must send no mail, then lets the mail worker run, and
 * returns what the request returned. */
async function sendsNoMail(attempt) {
  const sent = world.mails.length;
  const result = await attempt();
  await world.mail.retryPending();
  assert.equal(world.mails.length, sent, "a mail was sent");
  return result;
}

/** The mails sent after `sent` messages had been sent, once the worker ran. */
async function mailsSince(sent) {
  await world.mail.retryPending();
  return world.mails.slice(sent);
}

test("signing out ends that session only", async () => {
  const { succeeds, refused, signUp, signIn, call } = world;
  const account = await signUp("signout");
  const first = await signIn(account);
  const second = await signIn(account);
  const signOut = (authorization) =>
    refused("com.atproto.server.deleteSession", {
      method: "POST",
      authorization,
    });

  // Only the refresh token ends a session.
  assert.deepEqual(await signOut(bearer(first.accessJwt)), {
    status: 400,
    error: "InvalidToken",
  });
  assert.deepEqual(await signOut(undefined), {
    status: 400,
    error: "InvalidToken",
  });
  await succeeds("com.atproto.server.getSession", asSession(first));

  await succeeds("com.atproto.server.deleteSession", {
    method: "POST",
    authorization: bearer(first.refreshJwt),
  });
  assert.deepEqual(
    await refused("com.atproto.server.refreshSession", {
      method: "POST",
      authorization: bearer(first.refreshJwt),
    }),
    { status: 400, error: "ExpiredToken" },
  );
  assert.equal(
    (await call("com.atproto.server.getSession", asSession(first))).status,
    401,
  );
  await succeeds("com.atproto.server.getSession", asSession(second));
});

test("a confirmation code confirms the address", async () => {
  const { succeeds, signUp, signIn, mailAfter, asAdmin } = world;
  const account = await signUp("confirm");
  const email = "confirm-moved@example.com";
  await succeeds("com.atproto.admin.updateAccountEmail", {
    ...asAdmin(),
    body: { account: account.did, email },
  });
  await succeeds("com.atproto.admin.updateAccountPassword", {
    ...asAdmin(),
    body: { did: account.did, password },
  });
  const moved = { ...account, email };
  const main = await signIn(moved);
  assert.equal(
    (await succeeds("com.atproto.server.getSession", asSession(main)))
      .emailConfirmed,
    false,
  );

  // Stock allows an app password to confirm the address.
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(main),
    body: { name: "confirmer" },
  });
  const app = await succeeds("com.atproto.server.createSession", {
    body: { identifier: email, password: appPassword.password },
  });
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailConfirmation", {
    method: "POST",
    ...asSession(app),
  });
  const token = tokenIn(await mailAfter(since, email));
  await succeeds("com.atproto.server.confirmEmail", {
    ...asSession(app),
    body: { email, token },
  });
  assert.equal(
    (await succeeds("com.atproto.server.getSession", asSession(app)))
      .emailConfirmed,
    true,
  );
});

test("an email second factor is refused either way before anything is used", async () => {
  const { succeeds, refused, signUp, mailAfter } = world;
  const account = await signUp("factor");
  const session = asSession(account);
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailUpdate", {
    method: "POST",
    ...session,
  });
  const token = tokenIn(await mailAfter(since, account.email));

  for (const emailAuthFactor of [false, true]) {
    assert.deepEqual(
      await sendsNoMail(() =>
        refused("com.atproto.server.updateEmail", {
          ...session,
          body: { email: "factor-new@example.com", emailAuthFactor, token },
        }),
      ),
      { status: 400, error: "InvalidRequest" },
    );
  }
  // The token was not used up: the same token still changes the email.
  await succeeds("com.atproto.server.updateEmail", {
    ...session,
    body: { email: "factor-new@example.com", token },
  });
});

test("a password reset changes every credential", async () => {
  const { succeeds, refused, signUp, signIn, mailAfter, call } = world;
  const account = await signUp("reset");
  const earlier = await signIn(account);
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(earlier),
    body: { name: "thief" },
  });
  const reset = (body) => ({ body });
  // Both credentials work before the reset.
  const appSession = async () =>
    call("com.atproto.server.createSession", {
      body: { identifier: account.email, password: appPassword.password },
    });
  assert.equal((await appSession()).status, 200);
  await succeeds("com.atproto.server.getSession", asSession(earlier));

  assert.deepEqual(
    await sendsNoMail(() =>
      refused(
        "com.atproto.server.requestPasswordReset",
        reset({ email: "not an email" }),
      ),
    ),
    { status: 400, error: "InvalidEmail" },
  );
  // An address with no account answers as one with an account does.
  const since = world.mails.length;
  const known = await call(
    "com.atproto.server.requestPasswordReset",
    reset({ email: account.email }),
  );
  const token = tokenIn(await mailAfter(since, account.email));
  const unknown = await sendsNoMail(() =>
    call(
      "com.atproto.server.requestPasswordReset",
      reset({ email: "nobody-resets@example.com" }),
    ),
  );
  assert.equal(known.status, 200);
  assert.deepEqual([unknown.status, unknown.body], [200, known.body]);

  const newPassword = `${password} reset`;
  // A short password does not use up the code.
  assert.deepEqual(
    await refused("com.atproto.server.resetPassword", {
      body: { token, password: "short" },
    }),
    { status: 400, error: "InvalidPassword" },
  );
  await succeeds("com.atproto.server.resetPassword", {
    body: { token, password: newPassword },
  });

  assert.equal(
    (
      await call("com.atproto.server.createSession", {
        body: { identifier: account.email, password },
      })
    ).status,
    401,
  );
  assert.deepEqual(
    await refused("com.atproto.server.refreshSession", {
      method: "POST",
      authorization: bearer(earlier.refreshJwt),
    }),
    { status: 400, error: "ExpiredToken" },
  );
  assert.equal((await appSession()).status, 401);
  await signIn(account, newPassword);
  assert.deepEqual(
    await refused("com.atproto.server.resetPassword", {
      body: { token, password: `${newPassword} again` },
    }),
    { status: 400, error: "InvalidToken" },
  );
});

test("deletion needs this account's own code and password", async () => {
  const { succeeds, refused, signUp, mailAfter, call } = world;
  const account = await signUp("deleter");
  const other = await signUp("deleted-by-mistake");
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(other),
  });
  const otherToken = tokenIn(await mailAfter(since, other.email));
  const own = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(account),
  });
  const token = tokenIn(await mailAfter(own, account.email));
  const operations = world.directory.get(account.did).length;

  assert.deepEqual(
    await refused("com.atproto.server.deleteAccount", {
      body: { did: account.did, password, token: otherToken },
    }),
    { status: 400, error: "InvalidToken" },
  );
  assert.deepEqual(
    await refused("com.atproto.server.deleteAccount", {
      body: { did: account.did, password: "not the password", token },
    }),
    { status: 403, error: "InvalidPassword" },
  );
  assert.ok(world.stock.accounts.has(account.did));
  assert.ok(world.stock.accounts.has(other.did));

  await succeeds("com.atproto.server.deleteAccount", {
    body: { did: account.did, password, token },
  });
  assert.equal(world.stock.accounts.has(account.did), false);
  assert.ok(world.stock.accounts.has(other.did));
  assert.equal(
    (
      await call("com.atproto.server.createSession", {
        body: { identifier: account.email, password },
      })
    ).status,
    403,
  );
  assert.equal(
    (await call("com.atproto.server.getSession", asSession(account))).status,
    401,
  );
  assert.deepEqual(
    await refused("com.atproto.identity.resolveHandle", {
      query: { handle: account.handle },
    }),
    { status: 400, error: "HandleNotFound" },
  );
  assert.equal(
    world.directory.get(account.did).length,
    operations,
    "deleting the account changed its DID",
  );
});

test("reactivation reaches the PDS", async () => {
  const { succeeds, refused, signUp, signIn } = world;
  const account = await signUp("dormant");
  const main = await signIn(account);
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(main),
    body: { name: "dormant-app" },
  });
  const row = () => world.stock.accounts.get(account.did);
  assert.equal(row().active, true);
  await succeeds("com.atproto.server.deactivateAccount", {
    ...asSession(main),
    body: {},
  });
  assert.equal(row().active, false);

  const again = await signIn(account);
  const status = async (session) => {
    const { activated } = await succeeds(
      "com.atproto.temp.checkSignupQueue",
      asSession(session),
    );
    return activated;
  };
  assert.equal(
    (await succeeds("com.atproto.server.getSession", asSession(again))).active,
    false,
  );
  assert.equal(await status(again), false);

  const app = await succeeds("com.atproto.server.createSession", {
    body: { identifier: account.email, password: appPassword.password },
  });
  assert.deepEqual(
    await refused("com.atproto.server.activateAccount", {
      method: "POST",
      ...asSession(app),
    }),
    { status: 403, error: "InsufficientScope" },
  );
  assert.equal(row().active, false);

  await succeeds("com.atproto.server.activateAccount", {
    method: "POST",
    ...asSession(again),
  });
  assert.equal(row().active, true);
  assert.equal(
    (await succeeds("com.atproto.server.getSession", asSession(again))).active,
    true,
  );
  assert.equal(await status(again), true);
});

test("operator mail reaches the named account only", async () => {
  const { succeeds, refused, signUp, asAdmin, serviceToken } = world;
  const recipient = await signUp("recipient");
  const bystander = await signUp("bystander");
  const nsid = "com.atproto.admin.sendEmail";
  const body = {
    recipientDid: recipient.did,
    senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    subject: "A message from the operator",
    content: "Your report was received",
  };
  const refusal = (options) =>
    sendsNoMail(() => refused(nsid, { body, ...options }));

  assert.deepEqual(
    await refusal({
      authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}`,
    }),
    { status: 401, error: "AuthRequired" },
  );
  assert.deepEqual(await refusal(asSession(recipient)), {
    status: 403,
    error: "Forbidden",
  });
  assert.deepEqual(
    await refusal({
      authorization: bearer(await serviceToken(bystander.did, nsid)),
    }),
    { status: 403, error: "Forbidden" },
  );
  assert.deepEqual(
    await sendsNoMail(() =>
      refused(nsid, {
        ...asAdmin(),
        body: { ...body, recipientDid: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz" },
      }),
    ),
    { status: 404, error: "AccountNotFound" },
  );

  const deliver = async () => {
    const sent = world.mails.length;
    await succeeds(nsid, { ...asAdmin(), body });
    const [message, ...rest] = await mailsSince(sent);
    assert.deepEqual(rest, []);
    assert.equal(message.recipient, recipient.email);
    assert.equal(message.subject, body.subject);
    assert.equal(message.text, body.content);
  };
  await deliver();
  // An operator can still reach an account that has been taken down.
  await succeeds("com.atproto.admin.updateSubjectStatus", {
    ...asAdmin(),
    body: {
      subject: repoRef(recipient.did),
      takedown: { applied: true, ref: "case-7" },
    },
  });
  await deliver();
  // So does the PDS, as it does for a taken-down account on the stock PDS.
  const sent = world.mails.length;
  await succeeds(nsid, {
    authorization: bearer(await serviceToken(recipient.did, nsid)),
    body,
  });
  const forwarded = await mailsSince(sent);
  assert.deepEqual(
    forwarded.map((message) => message.recipient),
    [recipient.email],
  );
  // A user credential gains nothing from the takedown exemption, not even
  // the limited session a taken-down user may open.
  const limited = await succeeds("com.atproto.server.createSession", {
    body: {
      identifier: recipient.email,
      password,
      allowTakendown: true,
    },
  });
  assert.deepEqual(await refusal(asSession(limited)), {
    status: 401,
    error: "InvalidToken",
  });
});

test("operator mail of the longest content is accepted when its JSON escapes every character", async () => {
  const { did } = await world.signUp("operator-longest");
  // As a client writes it that keeps its JSON to ASCII.
  const post = (nsid, body) =>
    world.request(`/xrpc/${nsid}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...world.asAdmin() },
      body: JSON.stringify(body).replaceAll("語", String.raw`\u8a9e`),
    });
  const answer = async (nsid, body) => {
    const { status, text } = await post(nsid, body);
    return [status, JSON.parse(text).error];
  };
  const stock = "com.atproto.admin.sendEmail";
  const own = "org.hypercerts.entryway.admin.sendAccountEmail";
  const mailTo = (nsid, length) => ({
    ...(nsid === stock ? { recipientDid: did, senderDid: did } : { did }),
    subject: "語".repeat(256),
    content: "語".repeat(length),
  });
  for (const nsid of [stock, own]) {
    const sent = world.mails.length;
    assert.deepEqual(await answer(nsid, mailTo(nsid, 16_000)), [
      200,
      undefined,
    ]);
    assert.equal(world.mails.length, sent + 1);
    assert.equal(world.mails[sent].text, "語".repeat(16_000));
    assert.deepEqual(await answer(nsid, mailTo(nsid, 16_001)), [
      400,
      "InvalidRequest",
    ]);
    assert.deepEqual(await answer(nsid, mailTo(nsid, 20_000)), [
      413,
      "PayloadTooLarge",
    ]);
  }
  // Other methods keep the common limit.
  assert.deepEqual(
    await answer("org.hypercerts.entryway.admin.updateAccountPassword", {
      did,
      password: "語".repeat(12_000),
    }),
    [413, "PayloadTooLarge"],
  );
});

test("operator mail keeps HTML as the HTML part and plain text as it was written", async () => {
  const { succeeds, refused, signUp, asAdmin } = world;
  const recipient = await signUp("operator-html");
  const nsid = "com.atproto.admin.sendEmail";
  const base = {
    recipientDid: recipient.did,
    senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    subject: "A message from the operator",
  };
  const deliver = async (content) => {
    const sent = world.mails.length;
    await succeeds(nsid, { ...asAdmin(), body: { ...base, content } });
    const [message, ...rest] = await mailsSince(sent);
    assert.deepEqual(rest, []);
    return message;
  };

  const html =
    "<p>Hello &amp; welcome</p><p>See <a href='https://example.test/a?b=1&amp;c=2'>the report</a>.</p>" +
    "<style>p{color:red}</style><ul><li>one</li><li>two</li></ul>";
  const rich = await deliver(html);
  assert.equal(rich.html, html);
  assert.equal(
    rich.text,
    "Hello & welcome\n\nSee the report (https://example.test/a?b=1&c=2).\n\n- one\n- two",
  );

  const plain = "Dear user,\n\nyour balance is < 5 & falling.\n  Thanks";
  const typed = await deliver(plain);
  assert.equal(typed.text, plain);
  assert.equal(typed.html, "");

  // Content cannot reach a header, and a subject that tries is refused.
  const hostile = await deliver("<p>Hi</p>\r\nBcc: evil@example.test");
  assert.equal(hostile.subject, base.subject);
  assert.equal(hostile.recipient, recipient.email);
  assert.deepEqual(
    await sendsNoMail(() =>
      refused(nsid, {
        ...asAdmin(),
        body: {
          ...base,
          subject: "Hi\r\nBcc: evil@example.test",
          content: html,
        },
      }),
    ),
    { status: 400, error: "InvalidRequest" },
  );
  // Markup with nothing to read is refused rather than sent blank.
  assert.deepEqual(
    await sendsNoMail(() =>
      refused(nsid, { ...asAdmin(), body: { ...base, content: "<p> </p>" } }),
    ),
    { status: 400, error: "InvalidRequest" },
  );
});

test("each route the PDS forwards to refuses what the stock PDS refuses", async () => {
  const { succeeds, refused, signUp, signIn, serviceToken, call } = world;
  const account = await signUp("routes");
  const stranger = await signUp("route-stranger");
  const main = await signIn(account);
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(main),
    body: { name: "routes-app" },
  });
  const appSession = await succeeds("com.atproto.server.createSession", {
    body: { identifier: account.email, password: appPassword.password },
  });

  // A client or PDS that trusts the description must be able to sign in with it.
  const { did: audience, inviteCodeRequired } = await succeeds(
    "com.atproto.server.describeServer",
  );
  assert.equal(inviteCodeRequired, false);

  const newEmail = "routes-new@example.com";
  const sent = (recipient) => ({ recipient });
  const rows = [
    {
      nsid: "com.atproto.server.requestEmailConfirmation",
      goes: sent(account.email),
    },
    {
      nsid: "com.atproto.server.requestAccountDelete",
      goes: sent(account.email),
      app: { status: 403, error: "InsufficientScope" },
    },
    {
      nsid: "com.atproto.identity.requestPlcOperationSignature",
      goes: sent(account.email),
      app: { status: 403, error: "InsufficientScope" },
    },
    {
      nsid: "com.atproto.admin.sendEmail",
      body: {
        recipientDid: account.did,
        senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        content: "Your report was received",
      },
      goes: sent(account.email),
      app: { status: 403, error: "Forbidden" },
    },
    {
      nsid: "com.atproto.server.updateEmail",
      goes: sent(newEmail),
      app: { status: 403, error: "InsufficientScope" },
    },
  ];
  const seconds = (offset) => Math.floor(Date.now() / 1000) + offset;
  const strangerKey = world.stock.accounts.get(stranger.did).keypair;

  for (const row of rows) {
    const { nsid } = row;
    let body = row.body;
    if (nsid.endsWith("updateEmail")) {
      const since = world.mails.length;
      await succeeds("com.atproto.server.requestEmailUpdate", {
        method: "POST",
        ...asSession(main),
      });
      body = {
        email: newEmail,
        token: tokenIn(await world.mailAfter(since, account.email)),
      };
    }
    const attempt = (authorization) =>
      sendsNoMail(() =>
        refused(nsid, {
          method: "POST",
          ...(authorization ? { authorization } : {}),
          ...(body ? { body } : {}),
        }),
      );
    const signed = async (overrides) =>
      bearer(
        await serviceToken(account.did, nsid, {
          aud: audience,
          ...overrides,
        }),
      );

    for (const [what, overrides] of [
      ["another method", { lxm: "com.atproto.server.getSession" }],
      ["the PDS as audience", { aud: world.hosts[0].did }],
      ["a lapsed token", { iat: seconds(-120), exp: seconds(-60) }],
      ["another account's key", { keypair: strangerKey }],
    ])
      assert.deepEqual(
        await attempt(await signed(overrides)),
        { status: 401, error: "InvalidToken" },
        `${nsid} with ${what}`,
      );
    assert.deepEqual(
      await attempt(undefined),
      { status: 401, error: "AuthRequired" },
      `${nsid} without a credential`,
    );
    // The stock PDS lets an app password confirm the address (test 2).
    if (row.app)
      assert.deepEqual(
        await attempt(bearer(appSession.accessJwt)),
        row.app,
        `${nsid} with an app password`,
      );

    const good = await signed({});
    const since = world.mails.length;
    const answer = await call(nsid, {
      method: "POST",
      authorization: good,
      ...(body ? { body } : {}),
    });
    assert.equal(answer.status, 200, `${nsid}: ${answer.body?.error}`);
    const mails = await mailsSince(since);
    assert.deepEqual(
      mails.map(({ recipient }) => recipient),
      [row.goes.recipient],
      `${nsid}: mail after the good token`,
    );
    assert.deepEqual(
      await attempt(good),
      { status: 401, error: "InvalidToken" },
      `${nsid} with the same token again`,
    );
  }

  for (const [nsid, method] of [
    ["com.atproto.server.activateAccount", "POST"],
    ["com.atproto.temp.checkSignupQueue", "GET"],
  ])
    assert.deepEqual(await refused(nsid, { method }), {
      status: 401,
      error: "AuthRequired",
    });
});

test("app password refusals keep the stock names", async () => {
  const { succeeds, refused, signUp, signIn } = world;
  const main = await signIn(await signUp("app-names"));
  const create = (name) =>
    refused("com.atproto.server.createAppPassword", {
      ...asSession(main),
      body: { name },
    });

  await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(main),
    body: { name: "app-0" },
  });
  assert.deepEqual(await create("app-0"), {
    status: 400,
    error: "AppPasswordAlreadyExists",
  });

  for (let index = 1; index < 50; index += 1)
    await succeeds("com.atproto.server.createAppPassword", {
      ...asSession(main),
      body: { name: `app-${index}` },
    });
  assert.deepEqual(await create("app-over-the-limit"), {
    status: 400,
    error: "AppPasswordLimit",
  });
});

test("a second-factor token at sign-in is refused by name", async () => {
  const { refused, signUp } = world;
  const account = await signUp("factor-name");
  assert.deepEqual(
    await refused("com.atproto.server.createSession", {
      body: {
        identifier: account.email,
        password,
        authFactorToken: "123456",
      },
    }),
    { status: 400, error: "AuthFactorTokenUnsupported" },
  );
});

test("a PDS refusal of a PLC operation reaches the caller with its name", async () => {
  const { refused, signUp, signIn, stock } = world;
  const main = await signIn(await signUp("kem-name"));
  stock.failNext("com.atproto.identity.submitPlcOperation", {
    status: 400,
    body: { error: "IncorrectKemKey", message: "Incorrect KEM key" },
  });
  assert.deepEqual(
    await refused("com.atproto.identity.submitPlcOperation", {
      ...asSession(main),
      body: { operation: {} },
    }),
    { status: 400, error: "IncorrectKemKey" },
  );
});

test("a handle on a domain this service does not host is UnsupportedDomain", async () => {
  const { refused, succeeds, mailAfter } = world;
  const email = "unhosted@example.com";
  const since = world.mails.length;
  await succeeds("org.hypercerts.entryway.signup.requestCode", {
    body: { email },
  });
  assert.deepEqual(
    await refused("com.atproto.server.createAccount", {
      body: {
        email,
        handle: "unhosted.elsewhere.test",
        password,
        verificationCode: otpIn(await mailAfter(since, email)),
      },
    }),
    { status: 400, error: "UnsupportedDomain" },
  );
});

test("request body failures use stock names and never echo the body", async () => {
  const { request } = world;
  const post = (body, contentType = "application/json") =>
    request("/xrpc/com.atproto.server.createSession", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    });
  const answer = async (response) => ({
    status: response.status,
    error: JSON.parse(response.text).error,
  });

  const marker = "secret-marker-7f3a";
  const malformed = await post(`{"identifier": "${marker}", oops`);
  assert.deepEqual(await answer(malformed), {
    status: 400,
    error: "InvalidRequest",
  });
  assert.ok(!malformed.text.includes(marker), malformed.text);

  assert.deepEqual(
    await answer(await post(JSON.stringify({ pad: "x".repeat(70_000) }))),
    { status: 413, error: "PayloadTooLarge" },
  );
  assert.deepEqual(
    await answer(await post("{}", "application/json; charset=iso-8859-1")),
    { status: 415, error: "UnsupportedMediaType" },
  );
});

test("Entryway origin refuses Spaces and memberspace XRPC before body parsing", async () => {
  const { request } = world;
  const expectedMessage =
    "Spaces endpoints are not served by Entryway; send requests to the account's PDS origin.";
  const expected = {
    status: 501,
    body: { error: "MethodNotImplemented", message: expectedMessage },
  };
  const check = async (path, options) => {
    const response = await request(path, options);
    assert.deepEqual(
      { status: response.status, body: JSON.parse(response.text) },
      expected,
      path,
    );
    return response;
  };

  await check("/xrpc/com.atproto.space.listSpaces?limit=1");
  await check("/xrpc/com.atproto.space.listSpaces?limit=1", {
    method: "GET",
    headers: {
      "content-type": "application/json",
      "content-length": "9",
    },
    body: "{not-json",
  });
  await check(
    "/xrpc/com.atproto.memberspace.listMembers?space=at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/test",
  );
  await check("/xrpc/com.atproto.space.createSpace", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });

  const marker = "spaces-body-secret-9c4e";
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.join(" "));
  let malformed;
  try {
    malformed = await check("/xrpc/com.atproto.space.createSpace", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"secret":"${marker}", oops`,
    });
  } finally {
    console.error = originalError;
  }
  assert.ok(!malformed.text.includes(marker));
  const failure = logs
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .find((entry) => entry?.event === "request.failed");
  assert.equal(failure?.status, 501);
  assert.equal(failure?.code, "MethodNotImplemented");
  assert.match(failure?.operationId ?? "", /^[0-9a-f-]{36}$/i);
  assert.ok(!logs.join("\n").includes(marker));

  await check("/xrpc/com.atproto.space.createSpace", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pad: "x".repeat(70_000) }),
  });
  await check("/xrpc/com.atproto.space.createSpace", {
    method: "POST",
    headers: { "content-type": "application/vnd.dasl.star" },
    body: Buffer.from([0x00, 0x01, 0x02, 0x03]),
  });
  await check("/xrpc/com.atproto.memberspace.putMembers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not-json",
  });
  await check("/xrpc/com.atproto.space.getRepo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not-json",
  });
  assert.equal((await request("/xrpc/com.atproto.space.getRepo")).status, 401);

  for (const unknown of [
    "/xrpc/com.atproto.spaceish.foo",
    "/xrpc/com.atproto.unknown.method",
  ]) {
    const response = await request(unknown);
    assert.deepEqual(
      { status: response.status, body: JSON.parse(response.text) },
      { status: 404, body: { error: "NotFound", message: "Unknown endpoint" } },
      unknown,
    );
  }
});
