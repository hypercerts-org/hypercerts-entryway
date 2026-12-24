import assert from "node:assert/strict";
import test from "node:test";
import { createRandomHandleProvisioner } from "../../../dist/src/features/account-registration/auto-provision.mjs";
import { createSignupForm } from "../../../dist/src/features/account-registration/page.mjs";
import { handlePickerScript } from "../../../dist/src/features/account-registration/handle-picker-script.mjs";
import { renderSignup } from "../../../dist/ssr/account-registration.js";

const email = "owner@example.test";
const identity = { userId: "user-1", email, emailVerified: true };
const config = { handleDomains: ["entryway.example.test"] };
const LABEL = /^[a-z][a-z0-9]{11,15}$/;
const taken = () =>
  Object.assign(new Error("taken"), { error: "HandleNotAvailable" });

function accountsFixture({
  rows = [],
  pending = null,
  selected = "pds-a",
  create,
  validate,
  dispatched = false,
  handleDomains = config.handleDomains,
} = {}) {
  const created = [];
  return {
    created,
    accounts: {
      handleDomains: async () => handleDomains,
      storage: {
        async listByEmail() {
          return rows;
        },
        async hasPendingExternalMigration() {
          return false;
        },
      },
      async pendingRegistration() {
        return pending;
      },
      async selectRegistrationPds() {
        return selected;
      },
      async validateHandle(handle) {
        await validate?.(handle);
      },
      async get() {
        return null;
      },
      ownership: {
        async pendingExternal() {
          return dispatched ? { state: "dispatched" } : null;
        },
      },
      async create(input) {
        created.push(input);
        if (create) return await create(input, created.length);
        return { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", status: "active" };
      },
    },
  };
}

// The flow records the way the database keeps them: every read is a copy.
function flowStore(reservation, invite) {
  const stored = new Map();
  return {
    stored,
    db: {
      async get(namespace) {
        return namespace === "entryway:invites" ? invite : reservation;
      },
      async has() {
        return false;
      },
      async transact(operation) {
        return await operation();
      },
    },
    flows: {
      async readFlow(id) {
        return { ...stored.get(id) };
      },
      async save(flow) {
        stored.set(flow.id, { ...flow });
      },
    },
  };
}

const browser = { deviceId: "device", csrf: "csrf" };

function provisioner(options = {}, overrides = {}) {
  const { created, accounts } = accountsFixture({
    handleDomains: overrides.config?.handleDomains,
    ...options,
  });
  const store = flowStore(
    overrides.reservedInvite ? { code: overrides.reservedInvite } : undefined,
    overrides.invite,
  );
  const run = createRandomHandleProvisioner({
    db: store.db,
    flows: store.flows,
    config: overrides.config ?? config,
    accounts,
    defaultHandleMode: async () => overrides.adminMode,
  });
  // Every request loads the flow afresh, so each call gets a copy of what is
  // stored (the flow as first seen, until an attempt stores a handle on it).
  const provision = ({ flow, identity }) => {
    if (!store.stored.has(flow.id)) store.stored.set(flow.id, { ...flow });
    return run({ flow: { ...flow }, browser, identity });
  };
  return { created, provision, store, accounts };
}

const randomFlow = (extra = {}) => ({
  id: "flow",
  authEmail: email,
  handleMode: "random",
  ...extra,
});

test("a random-mode signup that needs no input creates the account with a generated handle", async () => {
  const { created, provision } = provisioner();

  const result = await provision({ flow: randomFlow(), identity });

  assert.equal(result.row.status, "active");
  assert.equal(created.length, 1);
  const [input] = created;
  assert.match(input.handle, /^[a-z][a-z0-9]{11,15}\.entryway\.example\.test$/);
  assert.deepEqual(
    { ...input, handle: undefined },
    {
      email,
      handle: undefined,
      pdsId: "pds-a",
      pdsSelection: "implicit",
      inviteCode: undefined,
      registrationIdentity: {
        kind: "better-auth",
        userId: "user-1",
        email,
        emailVerified: true,
      },
    },
  );
});

test("an invite already reserved for the email is carried into the creation, on its host", async () => {
  const createdWith = async (invite) => {
    const { created, provision } = provisioner(
      {},
      { reservedInvite: "invite-1", invite },
    );
    await provision({ flow: randomFlow(), identity });
    return [created[0].inviteCode, created[0].pdsId];
  };
  assert.deepEqual(await createdWith({ hostId: null }), ["invite-1", "pds-a"]);
  assert.deepEqual(await createdWith({ hostId: "pds-b" }), [
    "invite-1",
    "pds-b",
  ]);
  // A disabled one is left out: the user presented no code, and none is needed.
  for (const invite of [{ hostId: "pds-b", disabled: true }, undefined])
    assert.deepEqual(await createdWith(invite), [undefined, "pds-a"]);
});

test("the form offers a code left by a failed sign-up, and lets the user replace only one for a single PDS", async () => {
  const field = async ({ pending = null, invite }) => {
    const { accounts } = accountsFixture({ pending });
    const store = flowStore({ code: "invite-1" }, invite);
    store.stored.set("flow", randomFlow());
    const page = await createSignupForm({
      db: store.db,
      flows: store.flows,
      config: { ...config, inviteCodeRequired: true },
      accounts,
    })(randomFlow({ handleMode: "picker" }), { csrf: "csrf" });
    const [input] = /<input[^>]*id="inviteCode"[^>]*>/.exec(page.body);
    return [/value="([^"]*)"/.exec(input)?.[1] ?? "", /readonly/.test(input)];
  };
  for (const invite of [{}, { hostId: null }])
    assert.deepEqual(await field({ invite }), ["invite-1", true]);
  assert.deepEqual(await field({ invite: { hostId: "pds-b" } }), [
    "invite-1",
    false,
  ]);
  assert.deepEqual(await field({ invite: { disabled: true } }), ["", false]);
  assert.deepEqual(await field({}), ["", false]);
  // A saved setup is tied to its code.
  assert.deepEqual(
    await field({
      pending: { handle: "a.entryway.example.test" },
      invite: { disabled: true },
    }),
    ["invite-1", true],
  );
});

test("the Admin default decides a flow with no stored mode, and a stored mode beats it", async () => {
  const standalone = provisioner({}, { adminMode: "random" });
  assert.ok(
    await standalone.provision({
      flow: randomFlow({ handleMode: undefined }),
      identity,
    }),
  );
  const overridden = provisioner({}, { adminMode: "picker" });
  assert.ok(await overridden.provision({ flow: randomFlow(), identity }));
  for (const [handleMode, adminMode] of [
    ["picker", "random"],
    ["picker-with-random", "random"],
    [undefined, "picker"],
    [undefined, undefined],
  ]) {
    const { created, provision } = provisioner({}, { adminMode });
    assert.equal(
      await provision({ flow: randomFlow({ handleMode }), identity }),
      null,
      `${handleMode} ${adminMode}`,
    );
    assert.deepEqual(created, []);
  }
});

test("a signup that needs the user is left to the form", async () => {
  const cases = [
    [
      "a required invite code",
      {},
      { config: { ...config, inviteCodeRequired: true } },
      {},
    ],
    ["no eligible server", { selected: null }, {}, {}],
    [
      "an existing account for the email",
      { rows: [{ status: "departed" }] },
      {},
      {},
    ],
    [
      "a saved unfinished setup",
      { pending: { handle: "x.entryway.example.test" } },
      {},
      {},
    ],
    [
      "a requested DID",
      {},
      {},
      { accountHint: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" },
    ],
    [
      "a requested handle",
      {},
      {},
      { parameters: { login_hint: "bob.entryway.example.test" } },
    ],
    [
      "no hosted domain",
      {},
      { config: { handleDomains: ["x.test"], publicHandles: ["a.x.test"] } },
      {},
    ],
    ["an unverified flow", {}, {}, { authEmail: undefined }],
  ];
  for (const [name, options, overrides, flowExtra] of cases) {
    const { created, provision } = provisioner(options, overrides);
    assert.equal(
      await provision({ flow: randomFlow(flowExtra), identity }),
      null,
      name,
    );
    assert.deepEqual(created, [], name);
  }
});

test("a handle claimed between check and creation is retried with a new handle, a bounded number of times", async () => {
  const flaky = provisioner({
    create(_input, call) {
      if (call < 3) throw taken();
      return { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", status: "active" };
    },
  });
  const result = await flaky.provision({ flow: randomFlow(), identity });
  assert.ok(result.row);
  assert.equal(flaky.created.length, 3);
  assert.equal(new Set(flaky.created.map(({ handle }) => handle)).size, 3);

  const hopeless = provisioner({
    create() {
      throw Object.assign(taken(), { status: 409 });
    },
  });
  const failed = await hopeless.provision({ flow: randomFlow(), identity });
  assert.equal(hopeless.created.length, 3);
  assert.deepEqual(failed, { error: "taken", status: 409, unassigned: false });
});

test("generating a free handle gives up with a retryable failure", async () => {
  const { created, provision } = provisioner({
    validate() {
      throw taken();
    },
  });
  const failed = await provision({ flow: randomFlow(), identity });
  assert.deepEqual(created, []);
  assert.equal(failed.status, 503);
  assert.equal(failed.unassigned, true);
  assert.match(failed.error, /Could not find a free handle/);
});

test("the handle tried automatically is the one the form shows and a reopened link creates", async () => {
  const { created, accounts, store, provision } = provisioner({
    create(_input, call) {
      if (call === 1)
        throw Object.assign(new Error("Data server unavailable"), {
          status: 502,
        });
      return { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", status: "active" };
    },
  });

  // Verification: the automatic creation fails.
  const failed = await provision({ flow: randomFlow(), identity });
  assert.equal(failed.status, 502);
  const [tried] = created;

  // The form it falls back to shows that same handle.
  const form = createSignupForm({
    db: store.db,
    flows: store.flows,
    config,
    accounts,
  });
  const page = await form(randomFlow(), { csrf: "csrf" });
  assert.match(handleInput(page.body), new RegExp(`value="${tried.handle}"`));

  // Reopening the link creates the account under it.
  const resumed = await provision({ flow: randomFlow(), identity });
  assert.ok(resumed.row);
  assert.equal(created.length, 2);
  assert.equal(created[1].handle, tried.handle);
});

test("a taken handle is replaced and the replacement is the one stored", async () => {
  const { created, store, provision } = provisioner({
    create(_input, call) {
      if (call === 1) throw taken();
      return { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", status: "active" };
    },
  });

  await provision({ flow: randomFlow(), identity });

  assert.equal(created.length, 2);
  assert.notEqual(created[0].handle, created[1].handle);
  assert.equal(store.stored.get("flow").assignedHandle, created[1].handle);
});

test("a misconfigured handle domain is passed on, not shown", async () => {
  const { provision } = provisioner(
    {},
    {
      config: { handleDomains: ["not a domain"] },
    },
  );
  await assert.rejects(provision({ flow: randomFlow(), identity }), {
    code: "InvalidHandleDomain",
  });
});

test("any other creation failure stops at once and is reported for the form", async () => {
  const outage = provisioner({
    create() {
      throw Object.assign(new Error("Data server unavailable"), {
        status: 502,
      });
    },
  });
  assert.deepEqual(await outage.provision({ flow: randomFlow(), identity }), {
    error: "Data server unavailable",
    status: 502,
    unassigned: false,
  });
  assert.equal(outage.created.length, 1);

  const uncertain = provisioner({
    dispatched: true,
    create() {
      throw new Error("socket closed");
    },
  });
  const result = await uncertain.provision({ flow: randomFlow(), identity });
  assert.match(result.error, /waiting for operator recovery/);
  assert.equal(result.status, 503);

  // An error with no status has no message written for users.
  const unexpected = provisioner({
    create() {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
    },
  });
  const generic = await unexpected.provision({ flow: randomFlow(), identity });
  assert.deepEqual(generic, {
    error: "Account setup could not be completed. Try again.",
    status: 503,
    unassigned: false,
  });
});

function signupFixture({ adminMode, overrides = {}, ...options } = {}) {
  const { accounts } = accountsFixture({
    handleDomains: overrides.config?.handleDomains,
    ...options,
  });
  const { stored, db, flows } = flowStore();
  const form = createSignupForm({
    db,
    flows,
    config: overrides.config ?? config,
    accounts,
    defaultHandleMode: async () => adminMode,
  });
  // Each render starts from the flow as it was first stored, the way every
  // request loads it from the database.
  const render = (flow, extra) => {
    if (!stored.has("flow-1"))
      stored.set("flow-1", { id: "flow-1", authEmail: email, ...flow });
    return form(
      { id: "flow-1", authEmail: email, ...flow },
      { csrf: "csrf" },
      extra,
    );
  };
  render.stored = stored;
  return render;
}

// The form markup without the script element, whose text names the same ids.
// The page appends that element after the form.
const markup = ({ body, policy }) => {
  const script = handlePickerScript(policy.scriptNonce);
  assert.ok(body.endsWith(script));
  return body.slice(0, -script.length);
};
const handleInput = (html) => /<input[^>]*id="handle"[^>]*>/.exec(html)?.[0];

test("picker mode offers no random handle, and checks availability while typing", async () => {
  const { body, policy } = await signupFixture()({ handleMode: "picker" });

  assert.doesNotMatch(
    markup({ body, policy }),
    /random-handle|generate-handle/,
  );
  assert.match(
    handleInput(body),
    /data-check-url="\/auth\/check-handle\?flow=flow-1(?:&amp;|&)domain=entryway\.example\.test"/,
  );
  // The status is announced politely and is the field's only description:
  // the suffix is explained in "Learn more", not under the field.
  assert.match(
    body,
    /<p id="handle-status"[^>]*role="status"[^>]*aria-live="polite">/,
  );
  assert.match(handleInput(body), /aria-describedby="handle-status"/);
  assert.doesNotMatch(markup({ body, policy }), /id="handle-help"/);
  // The nonce is base64, so compare it as text, not as a pattern.
  assert.ok(body.includes(`<script nonce="${policy.scriptNonce}">`));
  assert.equal(policy.connectSelf, true);
});

// Strip Svelte's comment markers without a regex so element order is checked
// plainly.
function withoutComments(html) {
  let result = "";
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf("<!--", index);
    if (start === -1) return result + html.slice(index);
    result += html.slice(index, start);
    const end = html.indexOf("-->", start + 4);
    if (end === -1) return result;
    index = end + 3;
  }
  return result;
}

test("the handle page is the ePDS screen: title, text, suffix in the field, Create", async () => {
  const { title, body, policy } = await signupFixture()({
    handleMode: "picker",
  });
  // Without Svelte's fragment markers, so the elements read in order.
  const html = withoutComments(markup({ body, policy }));

  assert.equal(title, "Choose your handle");
  assert.equal(policy.screen, "handle");
  assert.equal(policy.connectSelf, true);
  assert.match(
    html,
    /<p class="subtitle">Your handle is your public username\. People can use it to find you across apps on the AT Protocol network\.<\/p>/,
  );
  // The suffix sits in the field with the input, before the status.
  assert.match(
    html,
    /<div class="handle-row">\s*<input[^>]*id="handle"[^>]*>\s*<span id="handle-suffix" class="handle-suffix">\.entryway\.example\.test<\/span>\s*<input[^>]*name="handleDomain"[^>]*value="entryway\.example\.test"[^>]*>\s*<\/div>/,
  );
  assert.match(
    html,
    /<button type="submit" id="signup-submit" class="btn-primary" data-busy-label="Creating…">Create<\/button>/,
  );
  // "Learn more" is last in the card and explains the dot.
  assert.match(
    html,
    /popovertarget="learn-handles"[\s\S]*A name containing a dot is used as your full handle, as typed\./,
  );
  assert.ok(html.trimEnd().endsWith("</div>"), "Learn more is last");
  assert.doesNotMatch(html, /Your email is verified/);
});

test("every state that is not a choice keeps the account page and its own text", async () => {
  const cases = [
    [
      "saved setup",
      { pending: { handle: "saved.example.test" } },
      {},
      /Your account setup is unfinished\. Retry the saved handle\./,
      />Retry account setup</,
    ],
    [
      "assigned handle",
      {},
      { handleMode: "random" },
      /A handle was picked for you\./,
      />Create account</,
    ],
    [
      "no free handle",
      {
        validate: () => {
          throw taken();
        },
      },
      { handleMode: "random" },
      /We could not pick a handle for you just now\./,
      />Try again</,
    ],
    [
      "operator recovery",
      { dispatched: true },
      { handleMode: "picker" },
      /waiting for operator recovery/,
      />Waiting for operator recovery</,
    ],
    [
      "requested handle",
      {},
      { parameters: { login_hint: "bob.entryway.example.test" } },
      /Your email is verified\. Choose your handle\./,
      />Create account</,
    ],
  ];
  for (const [name, options, flow, intro, button] of cases) {
    const page = await signupFixture(options)(flow);
    assert.equal(page.title, "Create your account", name);
    assert.equal(page.policy?.screen, undefined, name);
    assert.match(page.body, intro, name);
    assert.match(page.body, button, name);
    assert.doesNotMatch(page.body, /Your handle is your public username/, name);
    // The "Learn more" text about handles is there all the same.
    assert.match(page.body, /A handle is the name other people see/, name);
  }
  const saved = await signupFixture(cases[0][1])(cases[0][2]);
  assert.equal(saved.policy?.scriptNonce, undefined);
  assert.match(saved.body, /data-busy-label="Retrying…">Retry account setup</);
});

test("without a suffix the hint under the field stays and Learn more has no dot text", async () => {
  const page = await signupFixture({
    overrides: { config: { handleDomains: [] } },
  })({ handleMode: "picker" });

  assert.doesNotMatch(page.body, /id="handle-suffix"/);
  assert.match(
    page.body,
    /<small id="handle-help" class="handle-hint">Use a name ending in \.entryway\.test\.<\/small>/,
  );
  assert.match(
    handleInput(page.body),
    /aria-describedby="handle-help handle-status"/,
  );
  assert.doesNotMatch(page.body, /containing a dot/);
});

test("picker-with-random mode adds a generate button that works without the script", async () => {
  for (const flow of [{ handleMode: "picker-with-random" }, {}]) {
    const { body } = await signupFixture()(flow);
    const button = /<button[^>]*id="random-handle"[^>]*>/.exec(body)?.[0];
    assert.ok(button, "the generate button is rendered");
    assert.match(button, /form="generate-handle-form"/);
    assert.match(button, /type="submit"/);
    // The fallback form is separate from the signup form, so Enter in the
    // handle field still creates the account.
    assert.match(
      body,
      /<form id="generate-handle-form" method="post" action="\/auth\/generate-handle">/,
    );
    const signupForm =
      /<form method="post" action="\/auth\/account"[\s\S]*?<\/form>/.exec(
        body,
      )[0];
    assert.match(signupForm, /id="random-handle"/);
    assert.doesNotMatch(signupForm, /name="generate"/);
  }
});

test("random mode shows a generated, read-only handle with no picker script", async () => {
  const page = await signupFixture()({ handleMode: "random" });

  const input = handleInput(page.body);
  assert.match(input, /readonly/);
  assert.match(
    input,
    new RegExp(
      `value="${LABEL.source.slice(1, -1)}\\.entryway\\.example\\.test"`,
    ),
  );
  assert.doesNotMatch(page.body, /random-handle|handle-status|<script/);
  assert.match(page.body, /A handle was picked for you/);
  assert.deepEqual(page.policy, {});
});

test("random mode keeps the handle it assigned across renders", async () => {
  const render = signupFixture();
  const first = await render({ handleMode: "random" });
  const handle = /value="([a-z0-9.]+)"/.exec(handleInput(first.body))[1];
  assert.equal(render.stored.get("flow-1").assignedHandle, handle);

  // A refresh, or the form coming back after an invite or server error.
  for (let i = 0; i < 3; i += 1) {
    const again = await render({ handleMode: "random" });
    assert.match(handleInput(again.body), new RegExp(`value="${handle}"`));
  }
});

test("random mode that finds no free handle offers a retry, never a field to type in", async () => {
  let free = false;
  const render = signupFixture({
    validate() {
      if (!free) throw taken();
    },
  });

  const page = await render({ handleMode: "random" });

  assert.equal(handleInput(page.body), undefined);
  assert.doesNotMatch(page.body, /name="handle"/);
  assert.doesNotMatch(page.body, /<script/);
  assert.match(page.body, /We could not pick a handle for you just now/);
  assert.match(page.body, />\s*Try again\s*</);
  assert.equal(render.stored.get("flow-1").assignedHandle, undefined);

  // The retry picks one and the form shows it.
  free = true;
  const retried = await render({ handleMode: "random" });
  assert.match(handleInput(retried.body), /readonly/);
  assert.match(
    handleInput(retried.body),
    /value="[a-z][a-z0-9]{11,15}\.entryway\.example\.test"/,
  );
});

test("a page reporting no free handle shows no handle, even when the flow stores one", async () => {
  const stored = "takenlabel123.entryway.example.test";
  for (const render of [signupFixture(), signupFixture()]) {
    const page = await render(
      { handleMode: "random", assignedHandle: stored },
      { error: "Could not find a free handle. Try again.", unassigned: true },
    );

    assert.equal(handleInput(page.body), undefined);
    assert.doesNotMatch(page.body, /takenlabel123/);
    assert.doesNotMatch(page.body, /name="handle"/);
    assert.match(page.body, />\s*Try again\s*</);
    assert.match(page.body, /Could not find a free handle/);
  }
});

test("a failure other than finding no free handle is not turned into a picker", async () => {
  const outage = signupFixture({
    validate() {
      throw new Error("database offline");
    },
  });
  await assert.rejects(outage({ handleMode: "random" }), {
    message: "database offline",
  });
  const misconfigured = signupFixture({
    overrides: { config: { handleDomains: ["not a domain"] } },
  });
  await assert.rejects(misconfigured({ handleMode: "random" }), {
    code: "InvalidHandleDomain",
  });
});

test("a requested handle or fixed public handles keep the form a plain picker", async () => {
  const hinted = await signupFixture()({
    handleMode: "random",
    parameters: { login_hint: "bob.entryway.example.test" },
  });
  assert.match(handleInput(hinted.body), /value="bob.entryway.example.test"/);
  assert.match(handleInput(hinted.body), /readonly/);
  assert.doesNotMatch(hinted.body, /random-handle|<script/);

  const fixed = await signupFixture({
    overrides: {
      config: { handleDomains: ["x.test"], publicHandles: ["a.x.test"] },
    },
  })({ handleMode: "picker-with-random" });
  assert.doesNotMatch(fixed.body, /random-handle|<script/);
});

test("the Admin default applies to a flow that stores no mode", async () => {
  const random = await signupFixture({ adminMode: "random" })({});
  assert.match(handleInput(random.body), /readonly/);
  const picker = await signupFixture({ adminMode: "picker" })({});
  assert.doesNotMatch(markup(picker), /random-handle/);
});

test("public test handles are listed under the field of the handle page", async () => {
  const page = await signupFixture({
    overrides: {
      config: {
        handleDomains: ["x.test"],
        publicHandles: ["a.x.test", "b.x.test"],
      },
    },
  })({ handleMode: "picker" });

  assert.equal(page.title, "Choose your handle");
  assert.equal(page.policy?.screen, "handle");
  assert.match(
    page.body,
    /<small id="handle-help" class="handle-hint">Available public test handles: a\.x\.test, b\.x\.test\.<\/small>/,
  );
  assert.match(
    withoutComments(page.body),
    /<datalist id="public-handles">\s*<option value="a\.x\.test"><\/option>\s*<option value="b\.x\.test"><\/option>\s*<\/datalist>/,
  );
  assert.match(page.body, /data-busy-label="Creating…">Create</);
});

test("an optional or required invite code is asked for above Create", async () => {
  for (const [settings, label, required] of [
    [{ invites: "anyone" }, "\\s*\\(optional\\)", false],
    [{ inviteCodeRequired: true }, "", true],
  ]) {
    const page = await signupFixture({
      overrides: { config: { ...config, ...settings } },
    })({ handleMode: "picker" });
    const field = /<label for="inviteCode">[\s\S]*?<input[^>]*>/.exec(
      page.body,
    )?.[0];
    assert.ok(field, "the invite field is rendered");
    const plain = withoutComments(field);
    assert.match(plain, new RegExp(`Invite code\\s*${label}</label>`));
    assert.match(plain, /<input[^>]*id="inviteCode" name="inviteCode"/);
    assert.equal(/ required/.test(field), required);
    assert.ok(
      page.body.indexOf('id="inviteCode"') <
        page.body.indexOf('id="signup-submit"'),
    );
  }
});

test("the field points only at the descriptions that exist", () => {
  const render = (handle, extra = {}) =>
    handleInput(renderSignup({ flow: "f", csrf: "c", handle, ...extra }).body);
  const bare = {
    value: "",
    placeholder: "alice",
    readonly: false,
    suffix: "",
    hint: "",
    suggestions: null,
  };

  // Nothing to describe: no empty attribute.
  assert.doesNotMatch(render(bare), /aria-describedby/);
  const hinted = { ...bare, hint: "Use a name." };
  assert.match(render(hinted), /aria-describedby="handle-help"/);
  assert.match(
    render(bare, { checkHandleUrl: "/c" }),
    /aria-describedby="handle-status"/,
  );
  assert.match(
    render(hinted, { checkHandleUrl: "/c" }),
    /aria-describedby="handle-help handle-status"/,
  );
});

test("the form offers no data server choice", async () => {
  const page = await signupFixture()(
    { handleMode: "picker-with-random" },
    { handle: "abcdefghijkl" },
  );
  assert.match(handleInput(page.body), /value="abcdefghijkl"/);
  assert.doesNotMatch(handleInput(page.body), /readonly/);
  assert.doesNotMatch(page.body, /pdsId|No data server is currently/);

  const unavailable = await signupFixture({ selected: null })({});
  assert.match(unavailable.body, /No data server is currently available/);
  assert.match(unavailable.body, /<button[^>]*type="submit"[^>]*disabled/);
});

test("random mode shows the stored full handle, whatever the domains are now", async () => {
  const stored = "storedlabel123.retired.example.test";
  const page = await signupFixture()({
    handleMode: "random",
    assignedHandle: stored,
  });

  assert.match(handleInput(page.body), new RegExp(`value="${stored}"`));
  assert.doesNotMatch(page.body, /id="handle-suffix"/);
});

test("each rendering names the domain it displays, whatever an earlier one showed", async () => {
  const hiddenDomain = (page) =>
    /<input[^>]*name="handleDomain"[^>]*value="([^"]*)"/.exec(page.body)?.[1] ??
    /<input[^>]*value="([^"]*)"[^>]*name="handleDomain"/.exec(page.body)?.[1];
  const first = await signupFixture({
    overrides: { config: { handleDomains: [".first.example.test"] } },
  })({ handleMode: "picker" });
  const second = await signupFixture({
    overrides: { config: { handleDomains: [".second.example.test"] } },
  })({ handleMode: "picker" });

  assert.match(
    first.body,
    /<span id="handle-suffix" class="handle-suffix">\.first\.example\.test</,
  );
  assert.equal(hiddenDomain(first), "first.example.test");
  assert.equal(hiddenDomain(second), "second.example.test");
  assert.match(
    first.body,
    /check-handle\?flow=flow-1&amp;domain=first\.example\.test|domain=first\.example\.test/,
  );
});
